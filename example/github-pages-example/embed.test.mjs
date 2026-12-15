import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { chromium } from 'playwright';

async function openEmbed(t) {
    const server = createServer((req, res) => {
        if (req.url === '/') {
            res.setHeader('Content-Type', 'text/html');
            res.end(`<script>onmessage = e => { if (e.data.type === 'ready') window.ready = true }</script>
                <iframe src="http://127.0.0.1:${server.address().port}/texlyre-busytex/embed.html"></iframe>`);
            return;
        }
        const file = new URL(req.url, 'http://localhost').pathname.replace(/^\/texlyre-busytex\//, '');
        const type = { html: 'text/html', js: 'text/javascript', wasm: 'application/wasm' }[file.split('.').pop()];
        res.setHeader('Content-Type', type ?? 'application/octet-stream');
        createReadStream(new URL('./dist/' + file, import.meta.url))
            .on('error', () => res.writeHead(404).end()).pipe(res);
    }).listen(0, '127.0.0.1');
    t.after(() => server.close());
    await once(server, 'listening');

    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.on('pageerror', console.error);
    page.on('requestfailed', request => console.error(request.url(), request.failure()));
    await page.goto(`http://localhost:${server.address().port}/`);
    await page.waitForFunction(() => window.ready);

    const compile = (id, input, cancelAt) => page.evaluate(({ id, input, cancelAt }) => new Promise(resolve => {
        const phases = new Set();
        const downloads = [];
        const send = message => frames[0].postMessage(message, '*');
        window.onmessage = async ({ data }) => {
            if (data.id !== id) return;
            if (data.type === 'progress') {
                phases.add(data.phase);
                if (data.phase === 'download') downloads.push(data.percent);
                if (data.phase === cancelAt) send({ type: 'cancel', id });
                return;
            }
            const { pdf, synctex, ...result } = data;
            if (pdf) window.figure = pdf;
            const sync = synctex && new Blob([synctex]).stream().pipeThrough(new DecompressionStream('gzip'));
            resolve({
                ...result, phases: [...phases], downloads,
                header: pdf && new TextDecoder().decode(pdf.slice(0, 5)),
                sync: sync && await new Response(sync).text()
            });
        };
        const additionalFiles = id === 'nested' ? [
            { path: 'assets/figure.pdf', content: window.figure },
            { path: 'assets/figure.tex', content: '\\includegraphics[width=1in]{assets/figure.pdf}' }
        ] : [];
        send({ type: 'compile', id, input, additionalFiles });
    }), { id, input, cancelAt });

    return { compile, frame: page.frames()[1] };
}

const doc = body => String.raw`\documentclass{article}\usepackage{graphicx}\begin{document}${body}\end{document}`;

test('compile, reuse and cancel in a cross-origin iframe', { timeout: 120_000 }, async t => {
    const { compile } = await openEmbed(t);
    const first = await compile('first', doc('Hello'));
    assert.equal(first.success, true, first.error || first.log);
    assert.deepEqual(first.phases, ['init', 'download', 'compile']);
    assert.equal(first.header, '%PDF-');
    assert.match(first.sync, /^SyncTeX Version:/);

    const nested = await compile('nested', doc('One\\newpage\\input{assets/figure.tex}'));
    assert.equal(nested.exitCode, 0, nested.error || nested.log);
    assert.deepEqual(nested.phases, ['compile']);
    assert.match(nested.sync, /assets\/figure\.tex/);
    assert.match(nested.log, /Output written on main.pdf \(2 pages/);

    const error = await compile('error', doc('\\undefinedpapilotcmd'));
    assert.equal(error.success, false);
    assert.match(error.log, /Undefined control sequence/);
    for (const phase of ['compile', 'init']) {
        const cancelled = await compile(phase, doc('Cancel'), phase);
        assert.equal(cancelled.cancelled, true);
        assert.equal(cancelled.exitCode, -1);
        assert.equal(cancelled.log, '');
    }
    const recovered = await compile('recovered', doc('Recovered'));
    assert.equal(recovered.header, '%PDF-', recovered.error || recovered.log);
});

for (const [method, name] of [
    ['getItem', 'SecurityError'],
    ['setItem', 'QuotaExceededError'],
    ['deleteDatabase', 'SecurityError']
]) {
    test(`compile when ${method} throws ${name}`, { timeout: 60_000 }, async t => {
        const { compile, frame } = await openEmbed(t);
        await frame.evaluate(({ method, name }) => {
            const prototype = method === 'deleteDatabase' ? IDBFactory.prototype : Storage.prototype;
            prototype[method] = () => { throw new DOMException('Storage unavailable', name); };
        }, { method, name });
        const result = await compile(method, doc('No cache'));
        assert.equal(result.header, '%PDF-', result.error || result.log);
    });
}

for (const event of ['error', 'messageerror']) {
    test(`clamp progress and reject a worker ${event} promptly`, { timeout: 60_000 }, async t => {
        const { compile, frame } = await openEmbed(t);
        await frame.evaluate(event => {
            const postMessage = Worker.prototype.postMessage;
            Worker.prototype.postMessage = function (message) {
                if (!message.main_tex_path) return postMessage.call(this, message);
                Worker.prototype.postMessage = postMessage;
                for (const loaded of [50, 124]) {
                    this.dispatchEvent(new MessageEvent('message', { data: { print: `Downloading data... (${loaded}/100)` } }));
                }
                this.dispatchEvent(event === 'error' ? new ErrorEvent(event) : new MessageEvent(event));
                // The error must settle the compile before a late reply can win.
                this.dispatchEvent(new MessageEvent('message', { data: { exception: 'Late reply' } }));
            };
        }, event);
        const result = await compile(event, doc('Crash'));
        assert.equal(result.success, false);
        assert.match(result.error, /worker/i);
        assert.deepEqual(result.downloads.slice(-2), [50, 100]);
        assert.ok(result.downloads.every(percent => percent >= 0 && percent <= 100));
        const recovered = await compile('retry', doc('Recovered'));
        assert.equal(recovered.header, '%PDF-', recovered.error || recovered.log);
    });
}

test('warmup shares initialization with a compile sent mid-download', { timeout: 60_000 }, async t => {
    const { frame, compile } = await openEmbed(t);
    await frame.page().evaluate(() => {
        document.querySelector('iframe').contentWindow.postMessage({ type: 'warmup' }, '*');
    });
    const result = await compile('joined', doc('Joined warmup'));
    assert.equal(result.header, '%PDF-', result.error || result.log);
    const second = await compile('after-warmup', doc('After warmup'));
    assert.equal(second.header, '%PDF-', second.error || second.log);
    assert.deepEqual(second.phases, ['compile']);
});
