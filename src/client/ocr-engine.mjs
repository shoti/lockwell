// @ts-check
/**
 * @file The "Image to text" tool's link to its worker (ocr-worker.js), which runs the vendored Tesseract. The ONLY
 * module that starts that worker; nothing else on the site refers to it, and only the worker loads the engine. It is
 * created through a Trusted Types policy that allows only its one URL, started on the first read (not on page
 * load), kept between pictures, ended by Cancel, by an error or after a few idle minutes, and started afresh when
 * needed. Pictures go to it as grey pixels and are moved, not copied.
 */

/** Must match the first line of src/vendor/tesseract/VERSION and the worker's own constant (a test checks). */
export const TESSERACT_VERSION = '6.1.2';

/** How long an idle worker is kept before its memory is given back. */
export const IDLE_MS = 3 * 60 * 1000;

/** What was done, for tests that count operations. */
export const COUNTS = { started: 0, ended: 0, reads: 0, rereads: 0 };

/** The worker's address: next to this module, with this module's ?v= so a new build never meets an old worker. */
export const workerUrl = (/** @type {string} */ base = import.meta.url) => new URL(`./ocr-worker.js${new URL(base).search}`, base).href;

/**
 * Why a read did not finish: the browser cannot run the engine, the engine failed (or ran out of memory), the
 * visitor cancelled, or another request was still running (a fault of the page, not of the device's memory).
 */
export class OcrError extends Error {
  /** @param {'unsupported' | 'engine' | 'cancelled' | 'busy'} reason @param {string} detail */
  constructor(reason, detail) {
    super(`Image to text: ${reason}: ${detail}`);
    this.reason = reason;
  }
}

/** @typedef {{ width: number, height: number, grey: Uint8Array }} GreyPicture */
/** @typedef {'engine' | 'model' | 'reading'} Stage */
/** @typedef {(stage: Stage, done: number, total: number) => void} OnProgress */
/** @typedef {'auto' | 'line' | 'block'} Segmentation  The whole page, one line, or one block of lines. */
/** @typedef {'latin' | 'digits'} Chars  Latin capitals and digits, or numbers only. */
/** @typedef {{ type: 'progress', id: number, stage: Stage, done: number, total: number }
 *   | { type: 'read', id: number, tsv: string, confidence: number }
 *   | { type: 'reread', id: number, text: string, tsv: string, confidence: number }
 *   | { type: 'error', id: number, detail: string }} Reply */
/** @typedef {{ postMessage: (message: unknown, transfer: Transferable[]) => void, terminate: () => void,
 *   onmessage: ((event: { data: Reply }) => void) | null, onerror: ((event: { message?: string }) => void) | null }} WorkerLike */

/** @type {{ createScriptURL: (url: string) => unknown } | null | undefined} */
let policy;

/** The browser's Worker, created through the one allowed URL. @returns {WorkerLike} */
function browserWorker() {
  const url = workerUrl();
  if (policy === undefined) {
    // `require-trusted-types-for 'script'` makes the worker's URL a protected sink: only this one URL passes.
    const trusted = /** @type {{ trustedTypes?: { createPolicy: (name: string, rules: { createScriptURL: (url: string) => string }) => { createScriptURL: (url: string) => unknown } } }} */ (/** @type {unknown} */ (globalThis)).trustedTypes;
    policy =
      trusted?.createPolicy('lockwell-ocr-worker', {
        createScriptURL: (/** @type {string} */ wanted) => {
          if (wanted !== url) throw new TypeError(`Refused worker URL ${wanted}`);
          return wanted;
        },
      }) ?? null;
  }
  return /** @type {WorkerLike} */ (/** @type {unknown} */ (new Worker(/** @type {string} */ (policy ? policy.createScriptURL(url) : url))));
}

/** Whether this browser can run the engine at all. */
export const supported = () => typeof WebAssembly === 'object' && typeof Worker === 'function';

/**
 * One engine for the page. Requests go one at a time; the tool waits for each before it asks again.
 */
export class OcrEngine {
  /**
   * @param {{ onProgress?: OnProgress, createWorker?: () => WorkerLike, idleMs?: number }} [options]
   *   createWorker: for tests; the page uses the browser's Worker.
   */
  constructor({ onProgress = () => {}, createWorker = browserWorker, idleMs = IDLE_MS } = {}) {
    this.onProgress = onProgress;
    this.createWorker = createWorker;
    this.idleMs = idleMs;
    /** @type {WorkerLike | null} */
    this.worker = null;
    this.next = 1;
    /** @type {{ id: number, resolve: (reply: Reply) => void, reject: (error: OcrError) => void } | null} */
    this.pending = null;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    this.idle = undefined;
  }

  /** Whether a worker is running (it has the engine and models in memory). */
  get running() {
    return this.worker !== null;
  }

  /**
   * Reads a picture: Tesseract's words as TSV, and its mean confidence.
   * @param {GreyPicture} picture  Its pixels are moved to the worker and unusable here afterwards.
   * @param {string} langs  "kat+eng", "kat" or "eng".
   * @param {Segmentation} [psm]  The whole page (default), or a selection of one line or a block.
   * @param {'sauvola'} [threshold]  Local (Sauvola) binarisation instead of the default: a second look.
   * @returns {Promise<{ tsv: string, confidence: number }>}
   */
  async read(picture, langs, psm, threshold) {
    COUNTS.reads += 1;
    const reply = await this.ask({ type: 'read', langs, ...(psm ? { psm } : {}), ...(threshold ? { threshold } : {}), width: picture.width, height: picture.height, grey: picture.grey }, picture.grey);
    if (reply.type !== 'read') throw new OcrError('engine', `Expected a reading, got ${reply.type}.`);
    return { tsv: reply.tsv, confidence: reply.confidence };
  }

  /**
   * Reads a line (or a block) again with a limited set of characters: by default one line of Latin capitals and
   * digits, a number's second reading.
   * @param {GreyPicture} picture  Moved, as for `read`.
   * @param {{ chars?: Chars, psm?: Segmentation }} [mode]
   * @returns {Promise<{ text: string, tsv: string, confidence: number }>}
   */
  async reread(picture, { chars = 'latin', psm = 'line' } = {}) {
    COUNTS.rereads += 1;
    const reply = await this.ask({ type: 'reread', chars, psm, width: picture.width, height: picture.height, grey: picture.grey }, picture.grey);
    if (reply.type !== 'reread') throw new OcrError('engine', `Expected a second reading, got ${reply.type}.`);
    return { text: reply.text, tsv: reply.tsv, confidence: reply.confidence };
  }

  /** Stops whatever is running and ends the worker; the next read starts a new one. */
  cancel() {
    this.end(new OcrError('cancelled', 'Cancelled by the visitor.'));
  }

  /**
   * @param {Record<string, unknown>} message
   * @param {Uint8Array} pixels
   * @returns {Promise<Reply>}
   */
  ask(message, pixels) {
    if (!supported() && this.createWorker === browserWorker) return Promise.reject(new OcrError('unsupported', 'No WebAssembly or no workers in this browser.'));
    if (this.pending) return Promise.reject(new OcrError('busy', 'One request at a time: the previous one is still running.'));
    clearTimeout(this.idle);
    const worker = this.worker ?? this.start();
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.pending = { id, resolve, reject };
      worker.postMessage({ ...message, id }, [/** @type {ArrayBuffer} */ (pixels.buffer)]);
    });
  }

  /** @returns {WorkerLike} */
  start() {
    let worker;
    try {
      worker = this.createWorker();
    } catch (error) {
      throw new OcrError('unsupported', error instanceof Error ? error.message : String(error));
    }
    COUNTS.started += 1;
    worker.onmessage = ({ data }) => {
      if (!this.pending || data.id !== this.pending.id) return; // a late answer to a request that was cancelled
      if (data.type === 'progress') {
        this.onProgress(data.stage, data.done, data.total);
        return;
      }
      if (data.type === 'error') {
        // After a failure (often memory) the engine may be unusable: start clean next time.
        this.end(new OcrError('engine', data.detail));
        return;
      }
      const { resolve } = this.pending;
      this.pending = null;
      this.idle = setTimeout(() => this.end(null), this.idleMs);
      resolve(data);
    };
    worker.onerror = (event) => this.end(new OcrError('engine', event.message || 'The worker stopped.'));
    this.worker = worker;
    return worker;
  }

  /** @param {OcrError | null} reason  Given to the request that was waiting, if any. */
  end(reason) {
    clearTimeout(this.idle);
    if (this.worker) {
      this.worker.onmessage = null;
      this.worker.onerror = null;
      this.worker.terminate();
      this.worker = null;
      COUNTS.ended += 1;
    }
    const pending = this.pending;
    this.pending = null;
    if (pending && reason) pending.reject(reason);
  }
}
