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

interface WarmupRequest {
    type: 'warmup';
    engineMode?: EngineMode;
    preload?: CollectionId[];
}

type Request = CompileRequest | WarmupRequest | { type: 'cancel'; id?: string };

let runner: BusyTexRunner | undefined;
let initializing: { key: string; promise: Promise<void> } | undefined;
let lastDownloadPercent = -1;
let active: CompileRequest | undefined;

function progress(phase: 'init' | 'download' | 'compile' | 'ready', message: string, percent?: number) {
    window.parent.postMessage({ type: 'progress', id: active?.id ?? 'warmup', phase, message, percent }, '*');
}

function fail(id: string, details: { error: string } | { cancelled: true }) {
    window.parent.postMessage({ type: 'result', id, success: false, log: '', exitCode: -1, ...details }, '*');
}

function reset() {
    runner?.terminate();
    runner = undefined;
    initializing = undefined;
    lastDownloadPercent = -1;
}

function buffer(bytes: Uint8Array): ArrayBuffer {
    if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
        return bytes.buffer;
    }
    return bytes.slice().buffer;
}

async function ensureRunner(engineMode: EngineMode, preload: CollectionId[]) {
    const preloadDataPackages = resolvePreload(busytexBasePath, preload);
    const key = `${engineMode}:${preloadDataPackages.join()}`;
    const config = runner?.getConfig();
    if (config && (config.engineMode !== engineMode ||
        config.preloadDataPackages.join() !== preloadDataPackages.join())) {
        reset();
    }
    if (initializing?.key === key) {
        if (lastDownloadPercent >= 0) progress('download', 'Downloading TeX packages', lastDownloadPercent);
        else progress('init', 'Initializing BusyTeX');
        await initializing.promise;
        return;
    }
    if (runner) return;

    progress('init', 'Initializing BusyTeX');
    lastDownloadPercent = -1;
    const next = new BusyTexRunner({
        busytexBasePath,
        engineMode,
        preloadDataPackages,
        onDownloadProgress: ({ percent }) => {
            if (percent === lastDownloadPercent) return;
            lastDownloadPercent = percent;
            progress('download', 'Downloading TeX packages', percent);
        }
    });
    runner = next;
    const promise = next.initialize().then(
        () => {
            if (initializing?.promise === promise) initializing = undefined;
            if (!active) progress('ready', 'Ready');
        },
        error => {
            if (runner === next) reset();
            if (!active) progress('ready', '');
            throw error;
        }
    );
    initializing = { key, promise };
    await promise;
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
        await ensureRunner(engineMode, preload);
        if (active !== request || !runner) return;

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
    if (data?.type === 'warmup' && !active && !runner && !initializing) {
        void ensureRunner(data.engineMode ?? 'pdftex', data.preload ?? ['recommended']).catch(() => {});
    } else if (data?.type === 'compile') {
        void compile(data);
    } else if (data?.type === 'cancel' && active && (data.id === undefined || data.id === active.id)) {
        fail(active.id, { cancelled: true });
        active = undefined;
        reset();
    }
});

window.parent.postMessage({ type: 'ready' }, '*');
