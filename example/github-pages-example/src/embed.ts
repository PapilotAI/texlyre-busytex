// Papilot's iframe bridge for TeXlyre BusyTeX by Fares Abawi (AGPL-3.0-or-later).
import { BusyTexRunner, LuaLatex, PdfLatex, XeLatex, type EngineMode } from '../../../src';
import { resolvePreload, type CollectionId } from './collections';

const engines = { pdflatex: PdfLatex, xelatex: XeLatex, lualatex: LuaLatex };
const busytexBasePath = new URL('core/busytex', location.href).pathname;

interface CompileRequest {
    type: 'compile';
    id: string;
    input: string;
    engine?: keyof typeof engines;
    engineMode?: EngineMode;
    preload?: CollectionId[];
    additionalFiles?: { path: string; content: string | ArrayBuffer }[];
    bibtex?: boolean;
    biber?: boolean;
    rerun?: boolean;
}

type Request = CompileRequest | { type: 'cancel'; id?: string };

let runner: BusyTexRunner | undefined;
let active: CompileRequest | undefined;

function progress(phase: 'init' | 'download' | 'compile', message: string, percent?: number) {
    if (active) window.parent.postMessage({ type: 'progress', id: active.id, phase, message, percent }, '*');
}

function fail(id: string, details: { error: string } | { cancelled: true }) {
    window.parent.postMessage({ type: 'result', id, success: false, log: '', exitCode: -1, ...details }, '*');
}

function reset() {
    runner?.terminate();
    runner = undefined;
}

function buffer(bytes: Uint8Array): ArrayBuffer {
    if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
        return bytes.buffer;
    }
    return bytes.slice().buffer;
}

async function compile(request: CompileRequest) {
    const { id, input, engine = 'pdflatex', engineMode = 'pdftex', preload = ['recommended'],
        additionalFiles, bibtex, biber, rerun } = request;
    if (active) {
        fail(id, { error: 'A compilation is already in progress.' });
        return;
    }

    active = request;
    try {
        const preloadDataPackages = resolvePreload(busytexBasePath, preload);
        const config = runner?.getConfig();
        if (config && (config.engineMode !== engineMode ||
            config.preloadDataPackages.join() !== preloadDataPackages.join())) {
            reset();
        }
        if (!runner) {
            progress('init', 'Initializing BusyTeX');
            let lastPercent = -1;
            runner = new BusyTexRunner({
                busytexBasePath,
                engineMode,
                preloadDataPackages,
                onDownloadProgress: ({ percent }) => {
                    if (percent === lastPercent) return;
                    lastPercent = percent;
                    progress('download', 'Downloading TeX packages', percent);
                }
            });
            await runner.initialize();
            if (active !== request) return;
        }

        progress('compile', `Running ${engine}`);
        const tool = new engines[engine](runner);
        const { success, pdf, synctex, log, exitCode } = await tool.compile({
            input, bibtex, biber, rerun,
            additionalFiles: additionalFiles?.map(({ path, content }) => ({
                path, content: typeof content === 'string' ? content : new Uint8Array(content)
            }))
        });
        if (active !== request) return;
        const result = {
            type: 'result', id, success, log, exitCode,
            pdf: pdf ? buffer(pdf) : undefined,
            synctex: synctex ? buffer(synctex) : undefined
        };
        const transfer = [result.pdf, result.synctex].filter((b): b is ArrayBuffer => !!b);
        window.parent.postMessage(result, '*', transfer);
    } catch (error) {
        if (active !== request) return; // Cancellation already sent its result.
        reset();
        fail(id, { error: error instanceof Error ? error.message : String(error) });
    } finally {
        if (active === request) active = undefined;
    }
}

window.addEventListener('message', ({ source, data }: MessageEvent<Request>) => {
    if (source !== window.parent) return;
    if (data?.type === 'compile') {
        void compile(data);
    } else if (data?.type === 'cancel' && active && (data.id === undefined || data.id === active.id)) {
        fail(active.id, { cancelled: true });
        active = undefined;
        reset();
    }
});

window.parent.postMessage({ type: 'ready' }, '*');
