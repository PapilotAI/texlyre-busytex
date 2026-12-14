import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { chromium } from 'playwright';

test('compile, reuse and cancel in a cross-origin iframe', { timeout: 120_000 }, async t => {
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
        const send = message => frames[0].postMessage(message, '*');
        window.onmessage = async ({ data }) => {
            if (data.id !== id) return;
            if (data.type === 'progress') {
                phases.add(data.phase);
                if (data.phase === cancelAt) send({ type: 'cancel', id });
                return;
            }
            const { pdf, synctex, ...result } = data;
            if (pdf) window.figure = pdf;
            const sync = synctex && new Blob([synctex]).stream().pipeThrough(new DecompressionStream('gzip'));
            resolve({
                ...result, phases: [...phases],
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

    const doc = body => String.raw`\documentclass{article}\usepackage{graphicx}\begin{document}${body}\end{document}`;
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
