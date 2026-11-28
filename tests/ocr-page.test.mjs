// @ts-check
/**
 * @file Tests for the image-to-text page: its policy (the one page and the one worker allowed to compile
 * WebAssembly, still unable to connect anywhere), the vendored engine as served, every label the client can show,
 * and the page module started on the built panel in a small DOM. Node has no canvas, image decoding or workers, so the
 * reading itself is covered by ocr.test.mjs (worker and engine) and by the browser checks in the research log.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { build } from '../src/build/build.mjs';
import { OCR_HINTS, OCR_KINDS, OCR_MESSAGES, OCR_PART_MODES, OCR_STATUSES } from '../src/build/templates/tool-panels.mjs';
import { GE_BANKS } from '../src/client/ocr-find.mjs';
import { FEATURED_TOOLS, TOOLS, TOOL_GROUPS, WASM_WORKER } from '../src/build/tools.mjs';
import { TESSERACT_VERSION } from '../src/client/ocr-engine.mjs';
import { MAX_REREADS, MAX_SOURCE, init } from '../src/client/tool-ocr.mjs';
import { installDom } from './fake-dom.mjs';
import { PageElement, toolSection } from './page-dom.mjs';

/** @type {string} */
let dir;
/** @type {Record<string, string>} */
const pages = {};
/** @param {string} path */
const read = (path) => readFile(join(dir, 'dist', path), 'utf8');
/** @param {string} page */
const policyOf = (page) => /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(page)?.[1] ?? '';

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'lockwell-ocr-'));
  await build({ outDir: join(dir, 'dist'), siteUrl: 'https://example.org/' });
  for (const [lang, path] of [['en', 'en/tools/image-to-text/index.html'], ['ka', 'tools/image-to-text/index.html']]) pages[lang] = await read(path);
});
after(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

/** Every built page, by path. */
function allPages() {
  /** @type {[string, string][]} */
  const found = [];
  /** @param {string} at */
  const walk = (at) => {
    for (const entry of readdirSync(join(dir, 'dist', at), { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) {
        if (path !== 'assets') walk(path);
      } else if (entry.name.endsWith('.html')) found.push([path, readFileSync(join(dir, 'dist', path), 'utf8')]);
    }
  };
  walk('');
  return found;
}

describe('image to text: policy and engine as served', () => {
  it('only this page may compile WebAssembly; it names its one Trusted Types policy, and still cannot connect anywhere', () => {
    let pagesSeen = 0;
    for (const [path, page] of allPages()) {
      pagesSeen += 1;
      const csp = policyOf(page);
      const ours = /(^|\/)tools\/image-to-text\/index\.html$/.test(path);
      // The page compiles nothing itself; its worker compiles the engine under the worker's own policy (Brave 158 and
      // Safari 27.2 checked). The page keeps the keyword too, because Firefox could not be checked: a browser that
      // applied the page's policy to the worker would otherwise fail silently (research log §12).
      assert.equal(csp.includes("'wasm-unsafe-eval'"), ours, path);
      assert.equal(csp.includes('trusted-types lockwell-ocr-worker'), ours, path);
      if (!ours) continue;
      assert.match(csp, /script-src 'self' 'wasm-unsafe-eval' 'sha256-[A-Za-z0-9+/=]+';/, path);
      assert.match(csp, /connect-src 'none'/, path);
      assert.match(csp, /require-trusted-types-for 'script'; trusted-types lockwell-ocr-worker$/, path);
      assert.doesNotMatch(csp, /'unsafe-eval'|unsafe-inline|blob:|data:|https?:|allow-duplicates/, path);
    }
    assert.ok(pagesSeen > 90, `saw the whole site (${pagesSeen} pages)`);
  });

  it('_headers lets only this tool and its worker compile WebAssembly, and gives each its own policy name', async () => {
    const headers = await read('_headers');
    const rules = headers.split(/\n(?=\S)/);
    const wasm = rules.filter((rule) => rule.includes("'wasm-unsafe-eval'")).map((rule) => rule.split('\n')[0]);
    assert.deepEqual(wasm, ['/tools/image-to-text/', '/en/tools/image-to-text/', WASM_WORKER]);
    const all = headers.indexOf('/*\n');
    for (const [path, names] of [['/tools/image-to-text/', 'lockwell-ocr-worker'], ['/en/tools/image-to-text/', 'lockwell-ocr-worker'], [WASM_WORKER, 'lockwell-ocr-scripts']]) {
      const rule = /** @type {string} */ (rules.find((candidate) => candidate.startsWith(`${path}\n`)));
      assert.ok(headers.indexOf(rule) > all, `${path}: after the rule for every page, so it replaces that policy`);
      assert.match(rule, new RegExp(`\\n {2}! Content-Security-Policy\\n {2}Content-Security-Policy: [^\\n]*connect-src 'none';[^\\n]*require-trusted-types-for 'script'; trusted-types ${names}; frame-ancestors 'none'\\s*$`), path);
    }
    assert.match(headers, /Permissions-Policy: camera=\(\), microphone=\(\)/, 'the camera button opens the camera app; the page itself never asks');
  });

  it('serves the worker unchanged next to the modules, and the engine from its versioned folder', async () => {
    assert.equal(await read(WASM_WORKER.slice(1)), readFileSync(new URL('../src/client/ocr-worker.js', import.meta.url), 'utf8'));
    const engine = await read('assets/js/ocr-engine.mjs');
    assert.match(engine, /`\.\/ocr-worker\.js\$\{new URL\(base\)\.search\}`/, 'started with the version of the module that starts it');
    for (const file of ['tesseract-core-simd-lstm.wasm.js', 'tesseract-core-lstm.wasm.js', 'models/kat-557abb6f.0.js', 'models/eng-7d4322bd.7.js', 'LICENSE', 'NOTICE', 'licenses/leptonica']) {
      assert.ok(readFileSync(join(dir, 'dist', 'assets', 'vendor', `tesseract-${TESSERACT_VERSION}`, file)).length > 0, file);
    }
    for (const lang of ['en', 'ka']) assert.doesNotMatch(pages[lang], /tesseract-core|traineddata|ocr-worker\.js/, `${lang}: the page loads nothing of the engine until asked`);
  });

  it('is in "Before you share", wide, and not featured on the home page', async () => {
    const tool = TOOLS.find((entry) => entry.key === 'ocr');
    assert.deepEqual(tool && { slug: tool.slug, wide: tool.wide, wasm: tool.wasm }, { slug: 'image-to-text', wide: true, wasm: true });
    assert.ok(TOOL_GROUPS.find((group) => group.key === 'share')?.tools.includes('ocr'));
    assert.ok(TOOLS.indexOf(/** @type {import('../src/build/tools.mjs').Tool} */ (tool)) >= FEATURED_TOOLS);
    assert.doesNotMatch(await read('en/index.html'), /tools\/image-to-text\//);
    assert.match(pages.en, /<div class="tool-page tool-page--wide">/);
  });
});

describe('image to text: the page’s words', () => {
  it('every message, kind, check result and hint exists in both languages (the client builds no text)', () => {
    const attribute = (/** @type {string} */ key) => key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
    for (const lang of ['en', 'ka']) {
      const page = pages[lang];
      for (const key of OCR_MESSAGES) assert.match(page, new RegExp(`data-js="ocr-message"[^>]* data-${attribute(key)}="[^"]{20,}"`), `${lang} message ${key}`);
      for (const key of OCR_KINDS) assert.match(page, new RegExp(`data-js="ocr-item-kind"[^>]* data-${key}="[^"]+"`), `${lang} kind ${key}`);
      for (const key of OCR_STATUSES) assert.match(page, new RegExp(`data-js="ocr-item-status"[^>]* data-${key}="[^"]{10,}"`), `${lang} status ${key}`);
      for (const key of OCR_HINTS) assert.match(page, new RegExp(`<li data-js="ocr-hint" data-key="${key}" hidden>[^<]{10,}</li>`), `${lang} hint ${key}`);
      for (const key of ['engine', 'model', 'reading', 'numbers', 'stale', 'cancelled', 'interrupted']) assert.match(page, new RegExp(`data-js="ocr-status"[^>]* data-${key}="[^"]+"`), `${lang} progress ${key}`);
      for (const key of ['uncertain', 'empty', 'tilted']) assert.match(page, new RegExp(`data-js="ocr-uncertain-text"[^>]* data-${key}="[^"]+"`), `${lang} ${key}`);
      assert.match(page, /data-js="ocr-summary" data-template="[^"]*\{n\}[^"]*"/, `${lang}: the result is announced`);
      // The status line names the stage only (screen readers would read out every percent); the bar shows how far.
      assert.match(page, /data-js="ocr-status" data-engine="[^"{]+" data-model="[^"{]+" data-reading="[^"{]+" data-numbers="[^"]*\{n\}[^"]*\{total\}[^"]*"/, lang);
      assert.match(page, /data-js="ocr-item-masked" data-template="[^"]*\{last\}[^"]*"/, `${lang}: a masked value is read out in words`);
      assert.equal((page.match(/<p>[^<]+<\/p>/g) ?? []).filter((line) => /GE73 LW00 0000 0123 4567 89/.test(line)).length, 1, `${lang}: the example's lines are in the page`);
    }
    assert.notEqual(pages.en.match(/data-verified="([^"]+)"/)?.[1], pages.ka.match(/data-verified="([^"]+)"/)?.[1]);
  });

  it('has the selected part’s modes, the straighten slider and every bank’s name in both languages', () => {
    for (const lang of ['en', 'ka']) {
      const page = pages[lang];
      for (const key of OCR_PART_MODES) {
        assert.match(page, new RegExp(`<input class="radio" type="radio" name="ocr-part-mode" id="ocr__mode-${key}" value="${key}" data-js="ocr-part-mode"[^>]*><span>[^<]{4,}</span>`), `${lang} mode ${key}`);
        assert.match(page, new RegExp(`data-js="ocr-part-title"[^>]* data-${key}="[^"]+"`), `${lang} mode name ${key}`);
      }
      assert.match(page, /data-js="ocr-part-title" data-template="[^"]*\{mode\}[^"]*"/, lang);
      assert.match(page, /<input class="ocr__range" type="range" id="ocr__angle" min="-45" max="45" step="0.5" value="0" aria-describedby="ocr__angle-help" data-js="ocr-angle">/, `${lang}: a real range input, described`);
      assert.match(page, /<label class="field__label" for="ocr__angle">[^<]+<\/label>/, `${lang}: the slider is labelled`);
      assert.match(page, /data-js="ocr-angle-value" data-auto="\{degrees\}°[^"]+" data-hand="\{degrees\}°[^"]+"/, lang);
      for (const code of GE_BANKS) assert.match(page, new RegExp(`data-js="ocr-item-bank"[^>]* data-${code.toLowerCase()}="[^"]{3,}"`), `${lang} bank ${code}`);
      assert.match(page, /data-js="ocr-item-bank" data-template="[^"]*\{bank\}[^"]*"/, lang);
      assert.match(page, /data-js="ocr-item-kind"[^>]* data-digits="[^"]*\{n\}[^"]*"/, `${lang}: a number named by its digits`);
      assert.match(page, /aria-pressed="false" data-js="ocr-select"/, `${lang}: selecting a part is a toggle, like cropping`);
    }
    assert.equal(pages.ka.match(/data-tb="([^"]+)"/)?.[1], 'თიბისი ბანკი');
    assert.equal(pages.en.match(/data-tb="([^"]+)"/)?.[1], 'TBC Bank');
  });

  it('never calls a value "correct" or "safe"; a repaired one says so', () => {
    for (const [lang, page] of Object.entries(pages)) {
      const statuses = /data-js="ocr-item-status"([^>]*)>/.exec(page)?.[1] ?? '';
      assert.doesNotMatch(statuses, /correct|safe|valid|სწორია|უსაფრთხო/i, lang);
      assert.match(statuses, lang === 'en' ? /data-repaired="Repaired:/ : /data-repaired="შესწორებულია:/, lang);
    }
  });

  it('offers the camera through the file input on touch screens only, decided by CSS before the first paint', async () => {
    for (const page of Object.values(pages)) {
      assert.match(page, /<input class="file__input" type="file" id="ocr__camera" accept="image\/\*" capture="environment" aria-label="[^"]+" data-js="ocr-camera">/);
      assert.match(page, /<input class="file__input" type="file" id="ocr__file" accept="image\/\*,\.heic,\.heif" data-js="ocr-file">/);
    }
    const css = await read('assets/site.css');
    assert.match(css, /\.ocr__camera \{\s*display: none;/);
    assert.match(css, /@media \(any-pointer: coarse\) \{\s*\.ocr__camera \{\s*display: flex;/);
  });

  it('keeps Georgian quotes in the Georgian page and uses no inline styles', () => {
    assert.match(pages.ka, /„ტექსტის წაკითხვას“/);
    for (const page of Object.values(pages)) assert.doesNotMatch(page, / style=/);
  });
});

describe('image to text: the page module on the built panel', () => {
  /** @param {'en' | 'ka'} lang */
  function open(lang) {
    const tool = toolSection(pages[lang]);
    const dom = installDom();
    Object.assign(globalThis.document, { createElement: (/** @type {string} */ tag) => new PageElement(tag) });
    const g = /** @type {Record<string, unknown>} */ (globalThis);
    const saved = { createImageBitmap: g.createImageBitmap };
    Object.assign(g, { HTMLElement: PageElement, HTMLInputElement: PageElement });
    init(/** @type {HTMLElement} */ (/** @type {unknown} */ (tool)));
    /** @param {string} name */
    const part = (name) => /** @type {PageElement} */ (tool.querySelector(`[data-js="ocr-${name}"]`));
    /** @param {File} file */
    const choose = async (file) => {
      part('file').files = [file];
      part('file').dispatchEvent({ type: 'change' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    return {
      part,
      choose,
      /** @param {(file: File) => Promise<unknown>} decode */
      decoder(decode) {
        g.createImageBitmap = decode;
      },
      restore() {
        g.createImageBitmap = saved.createImageBitmap;
        delete g.HTMLElement;
        delete g.HTMLInputElement;
        dom.restore();
      },
    };
  }

  it('starts with every part it needs found, and nothing to read yet', () => {
    for (const lang of /** @type {const} */ (['en', 'ka'])) {
      const page = open(lang);
      try {
        assert.equal(page.part('work').hidden, true);
        assert.equal(page.part('read').disabled, true);
        assert.equal(page.part('result').hidden, true);
        assert.equal(page.part('message').textContent, '');
      } finally {
        page.restore();
      }
    }
  });

  it('says why a file cannot be read, in the page’s own words', async () => {
    const page = open('ka');
    await page.choose(new File(['x'], 'photo.png', { type: 'image/png' }));
    assert.equal(page.part('message').textContent, page.part('message').dataset.noEngine, 'no image decoder: too old a browser');
    const warn = console.warn;
    console.warn = () => {};
    try {
      page.decoder(async () => {
        throw new Error('cannot decode');
      });
      await page.choose(new File(['x'], 'notes.txt', { type: 'text/plain' }));
      assert.equal(page.part('message').textContent, page.part('message').dataset.unsupported);
      await page.choose(new File(['x'], 'IMG_0001.HEIC', { type: '' }));
      assert.equal(page.part('message').textContent, page.part('message').dataset.heic);
      await page.choose(new File(['x'], 'photo.jpg', { type: 'image/jpeg' }));
      assert.equal(page.part('message').textContent, page.part('message').dataset.damaged);
      // A picture that opens, in a browser that hands back made-up pixels (here: no canvas at all).
      let closed = 0;
      page.decoder(async () => ({ width: 10, height: 10, close: () => (closed += 1) }));
      await page.choose(new File(['x'], 'photo.png', { type: 'image/png' }));
      assert.equal(page.part('message').textContent, page.part('message').dataset.blocked);
      assert.equal(closed, 1, 'the decoded picture is let go');
      assert.equal(page.part('work').hidden, true);
    } finally {
      console.warn = warn;
      page.restore();
    }
  });
});

/* ---------- Page flows: a full read with a stand-in worker (review 2026-11-28, R4–R7, R9, R15, R17, R18, R21) ---------- */

/** A row of Tesseract's TSV for a word. */
const tsvRow = (/** @type {number[]} */ ids, /** @type {number[]} */ box, /** @type {number} */ conf, /** @type {string} */ word) => ['5', '1', ...ids.map(String), ...box.map(String), String(conf), word].join('\t');
/** A reading with a line of text, an IBAN and a card number (test numbers only). */
const READING = [
  tsvRow([1, 1, 1, 1], [10, 10, 100, 30], 96, 'Hello'),
  tsvRow([1, 1, 2, 1], [10, 50, 60, 30], 95, 'IBAN'),
  ...['GE73', 'LW00', '0000', '0123', '4567', '89'].map((word, i) => tsvRow([1, 1, 2, i + 2], [80 + i * 70, 50, 60, 30], 93, word)),
  tsvRow([1, 1, 3, 1], [10, 90, 60, 30], 95, 'Card'),
  ...['4111', '1111', '1111', '1111'].map((word, i) => tsvRow([1, 1, 3, i + 2], [80 + i * 70, 90, 60, 30], 94, word)),
].join('\n');

/** Every call made on stand-in canvases, by method, with its first argument. @type {{ method: string, first: unknown }[]} */
const calls = [];

/** A stand-in 2D context: white pixels, and a record of the calls. */
function context() {
  return new Proxy(/** @type {Record<string | symbol, unknown>} */ ({}), {
    get(target, key) {
      // White pixels; the 2 × 1 read-back probe (canReadBack) gets the black and red it drew.
      if (key === 'getImageData') return (/** @type {number} */ _x, /** @type {number} */ _y, /** @type {number} */ w, /** @type {number} */ h) => ({ data: w === 2 && h === 1 ? new Uint8ClampedArray([0, 0, 0, 255, 255, 0, 0, 255]) : new Uint8ClampedArray(w * h * 4).fill(255) });
      if (key === 'createImageData') return (/** @type {number} */ w, /** @type {number} */ h) => ({ data: new Uint8ClampedArray(w * h * 4) });
      if (key in target) return target[key];
      return (/** @type {unknown} */ first) => calls.push({ method: String(key), first });
    },
    set(target, key, value) {
      target[key] = value;
      return true;
    },
  });
}

/** The page module on the built panel, with a stand-in decoder and Worker; nothing is read until a test answers. */
function stage(/** @type {'en' | 'ka'} */ lang = 'en') {
  const tool = toolSection(pages[lang]);
  const dom = installDom();
  const g = /** @type {Record<string, unknown>} */ (globalThis);
  const saved = { createImageBitmap: g.createImageBitmap, Worker: g.Worker, getContext: /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (PageElement.prototype)).getContext };
  /** @type {{ sent: Record<string, unknown>[], ended: boolean, onmessage: ((event: { data: unknown }) => void) | null }[]} */
  const workers = [];
  /** @type {{ width: number, height: number, closed: boolean }[]} */
  const bitmaps = [];
  let decoded = { width: 1200, height: 800 };
  /** @type {Promise<void> | null} Holds decoding until it resolves (a large picture takes a while). */
  let slow = null;
  Object.assign(/** @type {Record<string, unknown>} */ (/** @type {unknown} */ (PageElement.prototype)), {
    getContext() {
      const element = /** @type {{ drawing?: unknown }} */ (/** @type {unknown} */ (this));
      return (element.drawing ??= context());
    },
  });
  Object.assign(globalThis.document, { createElement: (/** @type {string} */ tag) => new PageElement(tag) });
  Object.assign(g, {
    HTMLElement: PageElement,
    HTMLInputElement: PageElement,
    Worker: class {
      constructor() {
        /** @type {Record<string, unknown>[]} */
        this.sent = [];
        this.ended = false;
        /** @type {((event: { data: unknown }) => void) | null} */
        this.onmessage = null;
        this.onerror = null;
        workers.push(this);
      }

      /** @param {Record<string, unknown>} message */
      postMessage(message) {
        this.sent.push(message);
      }

      terminate() {
        this.ended = true;
      }
    },
    createImageBitmap: async (/** @type {unknown} */ source, /** @type {{ resizeWidth?: number, resizeHeight?: number } | undefined} */ options) => {
      if (slow) await slow;
      const size = options?.resizeWidth ? { width: options.resizeWidth, height: /** @type {number} */ (options.resizeHeight) } : decoded;
      const bitmap = { ...size, closed: false, close: () => (bitmap.closed = true) };
      bitmaps.push(bitmap);
      return bitmap;
    },
  });
  calls.length = 0;
  init(/** @type {HTMLElement} */ (/** @type {unknown} */ (tool)));
  /** @param {string} name */
  const part = (name) => /** @type {PageElement} */ (tool.querySelector(`[data-js="ocr-${name}"]`));
  const settle = async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const last = () => /** @type {(typeof workers)[number]} */ (workers.at(-1));
  return {
    tool,
    part,
    workers,
    bitmaps,
    settle,
    /** @param {{ width: number, height: number }} size */
    decodesAs(size) {
      decoded = size;
    },
    /** Decoding waits until the function returned is called. */
    decodeSlowly() {
      /** @type {() => void} */
      let done = () => {};
      slow = new Promise((resolve) => (done = resolve));
      return () => {
        slow = null;
        done();
      };
    },
    async choose() {
      part('file').files = [new File(['x'], 'photo.png', { type: 'image/png' })];
      part('file').dispatchEvent({ type: 'change' });
      await settle();
    },
    /** The last request sent to the newest worker. */
    request: () => /** @type {Record<string, unknown>} */ (last().sent.at(-1)),
    /** Answers the newest worker's last request: words for a reading, the same digits for a second one. @param {string} [tsv] */
    async answer(tsv = READING) {
      const worker = last();
      const message = /** @type {Record<string, unknown>} */ (worker.sent.at(-1));
      worker.onmessage?.({ data: message.type === 'read' ? { type: 'read', id: message.id, tsv, confidence: 94 } : { type: 'reread', id: message.id, text: rereadText, tsv: '', confidence: 94 } });
      await settle();
    },
    /** Answers every request until the page asks for nothing more. @param {string} [tsv] */
    async finish(tsv = READING) {
      for (let i = 0; i < 50 && !part('cancel').disabled; i += 1) {
        const message = /** @type {Record<string, unknown>} */ (last().sent.at(-1));
        rereadText = message.type === 'reread' ? nextReread() : rereadText;
        await this.answer(tsv);
      }
    },
    state: () => ({ read: !part('read').disabled, cancel: !part('cancel').disabled, status: part('status').textContent, result: !part('result').hidden, message: part('message').textContent }),
    /** Clear ends the worker and its idle timer; a slope measured after a crop change waits 200 ms. */
    async restore() {
      part('clear').click();
      await new Promise((resolve) => setTimeout(resolve, 250));
      Object.assign(/** @type {Record<string, unknown>} */ (/** @type {unknown} */ (PageElement.prototype)), { getContext: saved.getContext });
      g.createImageBitmap = saved.createImageBitmap;
      g.Worker = saved.Worker;
      delete g.HTMLElement;
      delete g.HTMLInputElement;
      PageElement.active = null;
      dom.restore();
    },
  };
}

/** What second readings say, in turn: the IBAN, then the card (the reading's order). */
const REREADS = ['GE73LW0000000123456789', '4111111111111111'];
let rereadText = '';
let rereadAt = 0;
const nextReread = () => REREADS[rereadAt++ % REREADS.length];

describe('image to text: a full read in the page, with a stand-in worker', () => {
  it('reads, lists the values with their checks, masks the card and offers a keyboard-reachable download (R7, R11)', async () => {
    const page = stage();
    try {
      rereadAt = 0;
      await page.choose();
      page.part('read').click();
      await page.settle();
      assert.equal(page.request().type, 'read');
      await page.finish();
      assert.deepEqual([page.state().result, page.state().read, page.state().cancel], [true, true, false]);
      const items = page.part('found').children;
      const kinds = items.map((item) => [item.querySelector('[data-js="ocr-item-kind"]')?.textContent, item.dataset.status]);
      assert.deepEqual(kinds, [['IBAN', 'verified'], ['Card number', 'verified']]);
      const card = items[1];
      const value = /** @type {PageElement} */ (card.querySelector('[data-js="ocr-item-value"]'));
      assert.equal(value.textContent, '•••• •••• •••• 1111');
      assert.equal(value.getAttribute('aria-hidden'), 'true', 'bullets are not read out');
      assert.match(/** @type {PageElement} */ (card.querySelector('[data-js="ocr-item-masked"]')).textContent, /1111$/);
      assert.equal(/** @type {PageElement} */ (card.querySelector('[data-js="ocr-item-crop"]')).hidden, true, 'its place in the picture is hidden with it');
      /** @type {PageElement} */ (card.querySelector('[data-js="ocr-item-reveal"]')).click();
      assert.equal(value.textContent, '4111 1111 1111 1111');
      assert.equal(value.getAttribute('aria-hidden'), null);
      // R7: a link with an address while a result is shown, so the keyboard reaches it; a fresh file on each use.
      const download = page.part('download');
      const first = download.getAttribute('href');
      assert.match(String(first), /^blob:/);
      page.part('text').value = 'corrected';
      download.click();
      assert.notEqual(download.getAttribute('href'), first, 'the file holds the corrected text');
    } finally {
      await page.restore();
    }
  });

  it('takes a second look with local binarisation when nothing was read, and keeps it only when it read more (2026-11-29)', async () => {
    for (const [second, kept] of /** @type {[string, boolean][]} */ ([[READING, true], ['', false]])) {
      const page = stage();
      try {
        rereadAt = 0;
        await page.choose();
        page.part('read').click();
        await page.settle();
        assert.equal(page.request().threshold, undefined, 'the first reading uses the default');
        await page.answer('');
        assert.deepEqual([page.request().type, page.request().threshold], ['read', 'sauvola'], 'an empty reading: a second look');
        assert.equal(page.state().status, page.part('status').dataset.again, 'the status line says why it reads again');
        await page.answer(second);
        await page.finish();
        const reads = /** @type {(typeof page.workers)[number]} */ (page.workers.at(-1)).sent.filter((message) => message.type === 'read');
        assert.equal(reads.length, 2, 'one second look, no more');
        assert.equal(page.part('found').children.length, kept ? 2 : 0, kept ? 'the second look’s values' : 'nothing read either time');
        assert.equal(page.part('uncertain').hidden, kept, kept ? 'read whole: no help shown' : 'still empty: the help says so');
      } finally {
        await page.restore();
      }
    }
  });

  it('a turn, crop, slope or language change during a read stops it; the page is never left busy and the late answer is never shown (R4)', async () => {
    for (const change of ['rotate', 'crop', 'slope', 'language']) {
      const page = stage();
      try {
        await page.choose();
        page.part('read').click();
        await page.settle();
        const worker = page.workers.at(-1);
        if (change === 'rotate') page.part('rotate-right').click();
        if (change === 'crop') page.part('crop').click();
        if (change === 'slope') {
          page.part('angle').value = '5';
          page.part('angle').dispatchEvent({ type: 'input' });
        }
        if (change === 'language') page.tool.querySelectorAll('[data-js="ocr-langs"]')[1].dispatchEvent({ type: 'change' });
        await page.settle();
        assert.deepEqual([page.state().read, page.state().cancel], [true, false], `${change}: not busy`);
        assert.equal(page.state().status, page.part('status').dataset.interrupted, `${change}: says why it stopped`);
        assert.equal(worker?.ended, true, `${change}: the old reading's worker is ended`);
        // A late answer from the ended worker changes nothing.
        worker?.onmessage?.({ data: { type: 'read', id: 1, tsv: READING, confidence: 90 } });
        await page.settle();
        assert.equal(page.state().result, false, `${change}: no result from the old picture`);
      } finally {
        await page.restore();
      }
    }
  });

  it('a turn during "Read the selected part" stops it instead of leaving the page busy for good (R5)', async () => {
    const page = stage();
    try {
      await page.choose();
      page.part('select').click();
      page.part('part-read').click();
      await page.settle();
      assert.equal(page.state().cancel, true);
      page.part('rotate-right').click();
      await page.settle();
      assert.deepEqual([page.state().read, page.state().cancel], [true, false]);
      page.part('read').click();
      await page.settle();
      assert.equal(page.request().type, 'read', 'Read works again');
    } finally {
      await page.restore();
    }
  });

  it('a crop change leaves a running reading of the selected part alone (it does not use the crop)', async () => {
    const page = stage();
    try {
      rereadAt = 0;
      await page.choose();
      page.part('select').click();
      page.part('part-read').click();
      await page.settle();
      page.part('crop').click();
      await page.settle();
      assert.equal(page.state().cancel, true, 'still reading the part');
      await page.finish();
      assert.equal(page.part('part-result').hidden, false);
    } finally {
      await page.restore();
    }
  });

  it('a new picture during a read ends the old reading, and the next Read reaches a working engine (R6)', async () => {
    const page = stage();
    const error = console.error;
    /** @type {unknown[]} */
    const errors = [];
    console.error = (...args) => errors.push(args);
    try {
      rereadAt = 0;
      await page.choose();
      page.part('read').click();
      await page.settle();
      await page.choose();
      assert.deepEqual([page.state().read, page.state().cancel], [true, false]);
      assert.equal(page.workers[0].ended, true, 'the worker reading the old picture is ended');
      page.part('read').click();
      await page.settle();
      assert.equal(page.workers.length, 2, 'a new worker for the new picture');
      assert.equal(page.request().type, 'read');
      await page.finish();
      assert.equal(page.state().result, true);
      assert.equal(page.state().message, '', 'no "out of memory" message');
      assert.deepEqual(errors, []);
    } finally {
      console.error = error;
      await page.restore();
    }
  });

  it('a reading of the old picture, pressed while a new one is still being opened, is not left as the new one’s result', async () => {
    const page = stage();
    try {
      rereadAt = 0;
      await page.choose();
      const decoded = page.decodeSlowly();
      page.part('file').files = [new File(['x'], 'large.png', { type: 'image/png' })];
      page.part('file').dispatchEvent({ type: 'change' });
      await page.settle();
      page.part('read').click();
      await page.settle();
      await page.finish();
      decoded();
      await page.settle();
      assert.equal(page.state().result, false, 'the old picture’s text is gone');
      assert.equal(page.state().read, true);
    } finally {
      await page.restore();
    }
  });

  it('copying a value of the selected part says so in the part’s own status line (R17)', async () => {
    const page = stage();
    try {
      rereadAt = 0;
      await page.choose();
      page.part('select').click();
      page.part('part-read').click();
      await page.settle();
      await page.finish();
      const copyButton = /** @type {PageElement} */ (page.part('part-found').children[0]?.querySelector('[data-js="ocr-item-copy"]'));
      const warn = console.warn;
      console.warn = () => {};
      copyButton.click();
      await page.settle();
      console.warn = warn;
      assert.notEqual(page.part('part-copy-status').textContent, '', 'said beside the part’s list');
      assert.equal(page.part('copy-status').textContent, '', 'not in the whole text’s hidden box');
    } finally {
      await page.restore();
    }
  });

  it('reads at most MAX_REREADS numbers a second time, and says how far it is (R15)', async () => {
    const page = stage();
    try {
      await page.choose();
      page.part('read').click();
      await page.settle();
      const many = Array.from({ length: 25 }, (_, line) => tsvRow([1, 1, line + 1, 1], [10, 10 + 40 * line, 400, 30], 95, 'GE73LW0000000123456789')).join('\n');
      await page.answer(many);
      assert.match(page.state().status, /1\D+20/, 'n of m');
      rereadAt = 0;
      let rereads = 0;
      for (let i = 0; i < 40 && page.state().cancel; i += 1) {
        rereads += page.request().type === 'reread' ? 1 : 0;
        rereadText = 'GE73LW0000000123456789';
        await page.answer(many);
      }
      assert.equal(rereads, MAX_REREADS);
      assert.equal(page.part('found').children.length, 25, 'every value is still listed');
    } finally {
      await page.restore();
    }
  });

  it('Clear gives the focus to choosing a picture, not to the top of the page (R21)', async () => {
    const page = stage();
    try {
      await page.choose();
      page.part('read').click();
      await page.settle();
      await page.finish();
      page.part('clear').focus();
      page.part('clear').click();
      assert.equal(PageElement.active, page.part('file'));
    } finally {
      await page.restore();
    }
  });

  it('a picture pasted or dropped into the text box is ignored, so corrections are not lost (R18)', async () => {
    const page = stage();
    try {
      await page.choose();
      page.part('read').click();
      await page.settle();
      await page.finish();
      page.part('text').value = 'corrected by hand';
      const before = page.bitmaps.length;
      const file = new File(['x'], 'shot.png', { type: 'image/png' });
      const paste = (/** @type {unknown} */ target) => globalThis.document.dispatchEvent(/** @type {Event} */ (/** @type {unknown} */ ({ type: 'paste', target, clipboardData: { files: [file], getData: () => '' }, preventDefault() {} })));
      paste(page.part('text'));
      page.tool.dispatchEvent({ type: 'drop', target: page.part('text'), dataTransfer: { files: [file] }, preventDefault() {} });
      await page.settle();
      assert.equal(page.bitmaps.length, before, 'nothing opened');
      assert.equal(page.part('text').value, 'corrected by hand');
      paste(page.tool);
      await page.settle();
      assert.equal(page.bitmaps.length, before + 1, 'elsewhere on the page, a pasted picture still opens');
    } finally {
      await page.restore();
    }
  });

  it('keeps a 48-megapixel photo at MAX_SOURCE pixels, and dragging a box draws the picture from the view, not the photo (R9)', async () => {
    const page = stage();
    try {
      page.decodesAs({ width: 8000, height: 6000 });
      await page.choose();
      const [full, kept] = page.bitmaps;
      assert.equal(full.closed, true, 'the full-size decode is let go');
      assert.ok(kept.width * kept.height <= MAX_SOURCE && kept.width * kept.height > 0.98 * MAX_SOURCE, JSON.stringify(kept));
      page.part('crop').click();
      await page.settle();
      calls.length = 0;
      const canvas = page.part('canvas');
      canvas.dispatchEvent({ type: 'pointerdown', clientX: 10, clientY: 10, pointerId: 1 });
      for (let i = 0; i < 12; i += 1) canvas.dispatchEvent({ type: 'pointermove', clientX: 20 + i * 5, clientY: 30 + i * 5, pointerId: 1 });
      await new Promise((resolve) => setTimeout(resolve, 40));
      const fromPhoto = calls.filter((call) => call.method === 'drawImage' && call.first === kept).length;
      const draws = calls.filter((call) => call.method === 'drawImage').length;
      assert.equal(fromPhoto, 0, 'the photo was drawn once, into the view, before the drag');
      assert.ok(draws >= 1 && draws < 12, `${draws} drawings for 12 moves: one per frame`);
    } finally {
      await page.restore();
    }
  });
});
