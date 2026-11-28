// @ts-check
/**
 * @file The "Image to text" tool's worker: runs Tesseract (src/vendor/tesseract/, served from
 * /assets/vendor/tesseract-<version>/) on pixels the page sends, and answers with words, boxes and confidences.
 * A classic worker, created only by ocr-engine.mjs. It loads the engine and the models with importScripts from that
 * one folder (a Trusted Types policy allows nothing else), never through the network API: the page and this worker
 * are served with `connect-src 'none'`. Compiling the engine needs `'wasm-unsafe-eval'`, which this file's own
 * response carries (dist/_headers); milestone 0 showed that a worker follows its own response's policy
 * (docs/research/tool-image-to-text.md). Nothing is stored: models live in the engine's memory until the worker ends.
 */

/** Must match the first line of src/vendor/tesseract/VERSION and TESSERACT_VERSION in ocr-engine.mjs (a test checks). */
const TESSERACT_VERSION = '6.1.2';

/**
 * The models, cut into parts by scripts/update-tesseract.mjs (which rewrites this block).
 * @type {Record<string, { file: string, parts: number, bytes: number }>}
 */
const MODELS = {
  // MODELS start (written by scripts/update-tesseract.mjs)
  kat: { file: 'kat-557abb6f', parts: 5, bytes: 2524769 },
  eng: { file: 'eng-7d4322bd', parts: 8, bytes: 4113088 },
  // MODELS end
};

/**
 * Characters a second reading may contain: Latin capitals and digits (a number's second reading, ocr-find.mjs, and a
 * selection read as such), or numbers only (digits and the signs written between them).
 */
const REREAD_CHARS = { latin: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', digits: '0123456789.,/-+:()' };

/**
 * The part of the worker scope and of the engine used here. The DOM library types `self` as a window.
 * @typedef {{ postMessage: (message: unknown) => void, importScripts: (...urls: unknown[]) => void, fetch: unknown,
 *   location: { href: string }, lockwellOcrPart?: (name: string, index: number, base64: string) => void,
 *   TesseractCore?: (options: Record<string, unknown>) => Promise<Engine>,
 *   trustedTypes?: { createPolicy: (name: string, rules: { createScriptURL: (url: string) => string }) => { createScriptURL: (url: string) => unknown } },
 *   onmessage: ((event: { data: Request }) => void) | null }} Scope
 * @typedef {{ Init: (path: string, langs: string, oem: number) => number, SetImage: (pointer: number, width: number, height: number, bytesPerPixel: number, bytesPerLine: number) => void,
 *   SetPageSegMode: (mode: number) => void, SetVariable: (name: string, value: string) => boolean, Recognize: (monitor: null) => number,
 *   GetTSVText: (page: number) => string, GetUTF8Text: () => string, MeanTextConf: () => number, Clear: () => void, End: () => void }} Api
 * @typedef {{ FS: { writeFile: (path: string, data: Uint8Array) => void }, TessBaseAPI: new () => Api, HEAPU8: Uint8Array,
 *   _malloc: (size: number) => number, _free: (pointer: number) => void, OEM_LSTM_ONLY: number, PSM_AUTO: number, PSM_SINGLE_LINE: number,
 *   PSM_SINGLE_BLOCK: number }} Engine
 * @typedef {'auto' | 'line' | 'block'} Segmentation  The whole page, one line, or one block of lines.
 * @typedef {'sauvola'} Threshold  Leptonica's local (Sauvola) binarisation instead of the engine's default global one:
 *   a second look at a picture read poorly, often under uneven light (research log §12).
 * @typedef {{ type: 'read', id: number, langs: string, psm?: Segmentation, threshold?: Threshold, width: number, height: number, grey: Uint8Array }
 *   | { type: 'reread', id: number, chars?: keyof typeof REREAD_CHARS, psm?: Segmentation, width: number, height: number, grey: Uint8Array }} Request
 */

const scope = /** @type {Scope} */ (/** @type {unknown} */ (self));
const VENDOR = new URL(`../vendor/tesseract-${TESSERACT_VERSION}/`, scope.location.href).href;

// `require-trusted-types-for 'script'` makes importScripts a protected sink: only scripts of the vendored folder pass.
const policy = scope.trustedTypes?.createPolicy('lockwell-ocr-scripts', {
  createScriptURL: (url) => {
    if (!url.startsWith(VENDOR) || !/^(?:models\/)?[\w.-]+\.js$/.test(url.slice(VENDOR.length))) throw new TypeError(`Refused script ${url}`);
    return url;
  },
});
/** @param {string} url */
const load = (url) => scope.importScripts(policy ? policy.createScriptURL(url) : url);

// The engine's wasm is embedded in its script as a data: URL, which it first tries to fetch and, when that fails,
// decodes itself. Under `connect-src 'none'` the fetch is blocked and logged as a violation (milestone 0, Brave), so
// the worker has no fetch at all: the engine goes straight to its own decoder, and nothing here can reach the network
// API even if the policy were missing.
scope.fetch = () => Promise.reject(new TypeError('This worker makes no requests.'));

/** A wasm module with one SIMD instruction: valid only where the browser runs SIMD. */
const SIMD_PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]);

/** @type {Engine | null} */
let engine = null;
/** @type {{ api: Api, langs: string } | null} */
let main = null;
/** Engines for second readings, one per character set. @type {Partial<Record<keyof typeof REREAD_CHARS, Api>>} */
const limited = {};
/** Models already in the engine's memory. */
const loaded = new Set();
/** The request being answered, for the engine's progress callback; 0 while a second reading runs (no progress). */
let current = 0;
/** @type {Map<string, string[]>} */
const parts = new Map();

scope.lockwellOcrPart = (name, index, base64) => {
  const list = parts.get(name) ?? [];
  list[index] = base64;
  parts.set(name, list);
};

/** @param {number} id @param {'engine' | 'model' | 'reading'} stage @param {number} done @param {number} total */
const progress = (id, stage, done, total) => scope.postMessage({ type: 'progress', id, stage, done, total });

/** @param {number} id */
async function startEngine(id) {
  if (engine) return engine;
  progress(id, 'engine', 0, 1);
  load(`${VENDOR}tesseract-core-${WebAssembly.validate(SIMD_PROBE) ? 'simd-' : ''}lstm.wasm.js`);
  const factory = scope.TesseractCore;
  if (!factory) throw new Error('The engine script ran but defined no TesseractCore.');
  engine = await factory({
    // The engine prints notes ("Estimating resolution as …"); the page has no use for them.
    print: () => {},
    printErr: () => {},
    TesseractProgress: (/** @type {number} */ percent) => {
      if (current) progress(current, 'reading', Math.max(0, Math.min(100, percent)), 100);
    },
  });
  progress(id, 'engine', 1, 1);
  return engine;
}

/** @param {number} id @param {Engine} tess @param {string[]} langs */
function loadModels(id, tess, langs) {
  const missing = langs.filter((lang) => !loaded.has(lang));
  const total = missing.reduce((sum, lang) => sum + MODELS[lang].parts, 0);
  let done = 0;
  for (const lang of missing) {
    const { file, parts: count, bytes } = MODELS[lang];
    const data = new Uint8Array(bytes);
    let at = 0;
    for (let index = 0; index < count; index += 1) {
      progress(id, 'model', done, total);
      load(`${VENDOR}models/${file}.${index}.js`);
      const text = atob(parts.get(file)?.[index] ?? '');
      for (let i = 0; i < text.length; i += 1) data[at + i] = text.charCodeAt(i);
      at += text.length;
      done += 1;
    }
    parts.delete(file);
    if (at !== bytes) throw new Error(`The ${lang} model arrived with ${at} of ${bytes} bytes.`);
    tess.FS.writeFile(`/${lang}.traineddata`, data);
    loaded.add(lang);
  }
  progress(id, 'model', total, total);
}

/** @param {Engine} tess @param {Segmentation | undefined} psm @param {Segmentation} fallback */
function segmentation(tess, psm, fallback) {
  const wanted = psm ?? fallback;
  if (wanted === 'auto') return tess.PSM_AUTO;
  if (wanted === 'line') return tess.PSM_SINGLE_LINE;
  if (wanted === 'block') return tess.PSM_SINGLE_BLOCK;
  throw new RangeError(`No segmentation "${String(wanted)}".`);
}

/** @param {Engine} tess @param {Api} api @param {{ width: number, height: number, grey: Uint8Array }} picture */
function setPicture(tess, api, { width, height, grey }) {
  if (grey.length !== width * height) throw new RangeError(`Expected ${width * height} grey pixels, got ${grey.length}.`);
  const pointer = tess._malloc(grey.length);
  tess.HEAPU8.set(grey, pointer);
  api.SetImage(pointer, width, height, 1, width);
  return pointer;
}

/** @param {Extract<Request, { type: 'read' }>} request */
async function read(request) {
  const tess = await startEngine(request.id);
  const langs = request.langs.split('+').filter((lang) => lang in MODELS);
  if (!langs.length) throw new Error(`No model for "${request.langs}".`);
  loadModels(request.id, tess, langs);
  const wanted = langs.join('+');
  if (main?.langs !== wanted) {
    main?.api.End();
    const api = new tess.TessBaseAPI();
    if (api.Init('/', wanted, tess.OEM_LSTM_ONLY) !== 0) throw new Error(`The engine could not start with ${wanted}.`);
    main = { api, langs: wanted };
  }
  const { api } = main;
  const psm = segmentation(tess, request.psm, 'auto');
  if (request.threshold !== undefined && request.threshold !== 'sauvola') throw new RangeError(`No threshold "${String(request.threshold)}".`);
  const pointer = setPicture(tess, api, request);
  try {
    api.SetPageSegMode(psm);
    // 2 is Sauvola, 0 the default (Otsu); set for this reading only.
    if (request.threshold) api.SetVariable('thresholding_method', '2');
    progress(request.id, 'reading', 0, 100);
    api.Recognize(null);
    return { type: 'read', id: request.id, tsv: api.GetTSVText(0), confidence: api.MeanTextConf() };
  } finally {
    if (request.threshold) api.SetVariable('thresholding_method', '0');
    api.Clear();
    tess._free(pointer);
  }
}

/**
 * A line or block read again with the English model and a limited set of characters: Latin capitals and digits (the
 * cure for 0/O and 1/I in numbers) or numbers only. @param {Extract<Request, { type: 'reread' }>} request
 */
async function reread(request) {
  const chars = request.chars ?? 'latin';
  if (!Object.hasOwn(REREAD_CHARS, chars)) throw new RangeError(`No character set "${String(chars)}".`);
  const tess = await startEngine(request.id);
  const psm = segmentation(tess, request.psm, 'line');
  loadModels(request.id, tess, ['eng']);
  let api = limited[chars];
  if (!api) {
    api = new tess.TessBaseAPI();
    if (api.Init('/', 'eng', tess.OEM_LSTM_ONLY) !== 0) throw new Error('The engine could not start with eng.');
    api.SetVariable('tessedit_char_whitelist', REREAD_CHARS[chars]);
    limited[chars] = api;
  }
  const pointer = setPicture(tess, api, request);
  // A second reading is short: its progress would only send the page's bar back to the start (review R16).
  current = 0;
  try {
    api.SetPageSegMode(psm);
    api.Recognize(null);
    return { type: 'reread', id: request.id, text: api.GetUTF8Text().trim(), tsv: api.GetTSVText(0), confidence: api.MeanTextConf() };
  } finally {
    api.Clear();
    tess._free(pointer);
  }
}

// One request at a time, in order: the page waits for each answer before it asks again.
let queue = Promise.resolve();
scope.onmessage = ({ data }) => {
  queue = queue.then(async () => {
    current = data.id;
    try {
      scope.postMessage(data.type === 'reread' ? await reread(data) : await read(data));
    } catch (error) {
      scope.postMessage({ type: 'error', id: data.id, detail: error instanceof Error ? error.message : String(error) });
    }
  });
};
