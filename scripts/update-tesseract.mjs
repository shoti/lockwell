// @ts-check
/**
 * @file Copies the pinned Tesseract engine and its Georgian and English models into src/vendor/tesseract/ for the
 * "Image to text" tool (plan docs/tools-plan/image-to-text.md §3.3, owner's decisions §9):
 * - the LSTM-only WebAssembly builds of tesseract.js-core, with and without SIMD, in their ".wasm.js" form (the
 *   wasm is embedded, so the engine arrives as a script, never through the network API); unchanged;
 * - `kat` and `eng` from tesseract-ocr/tessdata_fast at a pinned commit, cut into base64 parts that are classic
 *   scripts (`self.lockwellOcrPart(...)`), loaded by importScripts in the worker under `connect-src 'none'`. Part
 *   names carry the start of the model's SHA-256, so a changed model always has new URLs;
 * - every licence: tesseract.js-core's, the models', and those of the libraries compiled into the engine
 *   (its .gitmodules at the pinned tag), plus a NOTICE of our own saying what was changed.
 * Writes VERSION with the release, its date, the tarball's integrity, the models' commit and the SHA-256 of each
 * file (the tests check every file against it), and the MODELS table in src/client/ocr-worker.js.
 *
 * Dev only, run by hand (it needs the network): `node scripts/update-tesseract.mjs`. To update: change PINNED (and
 * TESSDATA with its blob hashes from the GitHub tree), run, review the diff, set TESSERACT_VERSION in
 * src/client/ocr-engine.mjs and src/client/ocr-worker.js to the same version, and run `npm run check`.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { untar } from './update-pdfjs.mjs';

export const PINNED = '6.1.2';
const REGISTRY = 'https://registry.npmjs.org/tesseract.js-core';
const OUT = fileURLToPath(new URL('../src/vendor/tesseract/', import.meta.url));
/** Written first, and put in OUT's place only when every download has worked. */
const NEXT = fileURLToPath(new URL('../src/vendor/.tesseract-next/', import.meta.url));
const WORKER = fileURLToPath(new URL('../src/client/ocr-worker.js', import.meta.url));

/** The models: tessdata_fast at this commit, each with its git blob hash as GitHub's tree lists it. */
const TESSDATA = {
  repo: 'tesseract-ocr/tessdata_fast',
  commit: '87416418657359cb625c412a48b6e1d6d41c29bd',
  models: { kat: '1a3ae11fdd248891dd3fc74f156a0ce246ec1a15', eng: 'bbef4675053b5b468cdb477053e28b1c698ba08e' },
};

/** Size of one model part before base64, in bytes. */
export const PART_BYTES = 512 * 1024;

/** Files taken from the package, by their path in it, and where they go. */
const FILES = {
  'package/tesseract-core-simd-lstm.wasm.js': 'tesseract-core-simd-lstm.wasm.js',
  'package/tesseract-core-lstm.wasm.js': 'tesseract-core-lstm.wasm.js',
  'package/LICENSE': 'LICENSE',
};

/**
 * Licences of the libraries in tesseract.js-core's .gitmodules (tag v6.1.2), from each project's own repository, at
 * the commit that last changed the file when they were pinned (2026-11-28: each matched the copy in VERSION), so a
 * run never takes a changed text silently. To update one, look up the newer commit and review its diff.
 */
const LIBRARY_LICENSES = {
  tesseract: ['Apache-2.0', 'https://raw.githubusercontent.com/Balearica/tesseract/5913d7344f9a319054f305ee881fe325d3f9b886/LICENSE'],
  leptonica: ['BSD-2-Clause', 'https://raw.githubusercontent.com/DanBloomberg/leptonica/8193d341dd56aff5fcbbaab8832e7b38f2fede0a/leptonica-license.txt'],
  libjpeg: ['IJG', 'https://raw.githubusercontent.com/LuaDist/libjpeg/6c0fcb8ddee365e7abc4d332662b06900612e923/README'],
  giflib: ['MIT', 'https://raw.githubusercontent.com/mirrorer/giflib/fa37672085ce4b3d62c51627ab3c8cf2dda8009a/COPYING'],
  libpng: ['libpng-2.0', 'https://raw.githubusercontent.com/glennrp/libpng/9e4e247afbe809bac24bf70f531b23427e3f20ec/LICENSE'],
  libtiff: ['libtiff', 'https://gitlab.com/libtiff/libtiff/-/raw/a0b623c7809ea2aa4978d5d7b7bd10e519294c78/LICENSE.md'],
  libwebp: ['BSD-3-Clause', 'https://raw.githubusercontent.com/webmproject/libwebp/c3f41cb47e5f32f3e7eab5b7997a85ad8814b188/COPYING'],
  zlib: ['Zlib', 'https://raw.githubusercontent.com/madler/zlib/9e35567064baded660f61732b247ef5abc809014/LICENSE'],
  openlibm: ['MIT AND BSD-2-Clause AND ISC (see the file)', 'https://raw.githubusercontent.com/JuliaMath/openlibm/ce69bf1f32d3e2e9791da36c9e33ba38670d5576/LICENSE.md'],
};

/**
 * One model part as a classic script the worker loads with importScripts.
 * @param {string} name  "kat-557abb6f"
 * @param {number} index
 * @param {Uint8Array} bytes
 */
export const partScript = (name, index, bytes) => `self.lockwellOcrPart(${JSON.stringify(name)}, ${index}, "${Buffer.from(bytes).toString('base64')}");\n`;

/** @param {Uint8Array | string} data */
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/** Git's hash of a file's contents, as GitHub's tree lists it. @param {Uint8Array} bytes */
export const gitBlobHash = (bytes) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

/** @param {string} url */
async function download(url) {
  const response = await fetch(url, { headers: { 'User-Agent': 'update-script' } });
  if (!response.ok) throw new Error(`${url} answered ${response.status}: check the URL or try again later.`);
  return new Uint8Array(await response.arrayBuffer());
}

async function main() {
  const meta = JSON.parse(new TextDecoder().decode(await download(REGISTRY)));
  const release = meta.versions?.[PINNED];
  if (!release) throw new Error(`tesseract.js-core ${PINNED} is not in the registry`);
  const tgz = await download(release.dist.tarball);
  const [algorithm, expected] = String(release.dist.integrity).split('-');
  if (algorithm !== 'sha512' || createHash(algorithm).update(tgz).digest('base64') !== expected) {
    throw new Error(`Integrity check failed for tesseract.js-core ${PINNED}: the tarball is not the one the registry lists. Download it again.`);
  }
  const files = untar(gunzipSync(tgz));

  await rm(NEXT, { recursive: true, force: true });
  await mkdir(join(NEXT, 'models'), { recursive: true });
  /** @type {[string, string][]} */
  const written = [];
  /** @param {string} path @param {Uint8Array | string} data */
  const put = async (path, data) => {
    await mkdir(dirname(join(NEXT, path)), { recursive: true });
    await writeFile(join(NEXT, path), data);
    written.push([path, sha256(data)]);
  };
  for (const [from, to] of Object.entries(FILES)) {
    const data = files.get(from);
    if (!data) throw new Error(`${from} is missing from tesseract.js-core ${PINNED}: check FILES against the package.`);
    await put(to, data);
  }

  /** @type {Record<string, { file: string, parts: number, bytes: number }>} */
  const table = {};
  for (const [lang, blob] of Object.entries(TESSDATA.models)) {
    const bytes = await download(`https://raw.githubusercontent.com/${TESSDATA.repo}/${TESSDATA.commit}/${lang}.traineddata`);
    if (gitBlobHash(bytes) !== blob) throw new Error(`${lang}.traineddata is not the file GitHub lists at ${TESSDATA.commit} (blob ${blob}). Download it again.`);
    const file = `${lang}-${sha256(bytes).slice(0, 8)}`;
    let parts = 0;
    for (let at = 0; at < bytes.length; at += PART_BYTES, parts += 1) await put(`models/${file}.${parts}.js`, partScript(file, parts, bytes.subarray(at, at + PART_BYTES)));
    table[lang] = { file, parts, bytes: bytes.length };
  }
  await put('LICENSE-tessdata', await download(`https://raw.githubusercontent.com/${TESSDATA.repo}/${TESSDATA.commit}/LICENSE`));
  for (const [name, [, url]] of Object.entries(LIBRARY_LICENSES)) await put(`licenses/${name}`, await download(url));

  const date = String(meta.time?.[PINNED] ?? '').slice(0, 10);
  await put(
    'NOTICE',
    [
      'Tesseract OCR engine and models, as served by Lockwell for its "Image to text" tool.',
      '',
      `tesseract-core-simd-lstm.wasm.js and tesseract-core-lstm.wasm.js: tesseract.js-core ${PINNED} (Apache-2.0, see LICENSE),`,
      'https://github.com/naptha/tesseract.js-core, copied unchanged from the npm package. They are Tesseract compiled to',
      'WebAssembly together with the libraries below; their licences are in licenses/, taken from each project:',
      ...Object.entries(LIBRARY_LICENSES).map(([name, [spdx, url]]) => `  ${name} (${spdx}): ${url}`),
      'This software is based in part on the work of the Independent JPEG Group (libjpeg, as its licence asks).',
      '',
      `models/: kat.traineddata and eng.traineddata from https://github.com/${TESSDATA.repo} at commit`,
      `${TESSDATA.commit} (Apache-2.0, see LICENSE-tessdata). Changed by Lockwell: each file is cut into`,
      `parts of ${PART_BYTES} bytes, written as base64 inside a script (scripts/update-tesseract.mjs); the bytes are unchanged.`,
      '',
    ].join('\n'),
  );

  written.sort(([a], [b]) => (a < b ? -1 : 1));
  await writeFile(
    join(NEXT, 'VERSION'),
    `tesseract.js-core ${PINNED}\nreleased ${date}\ntarball sha512-${expected}\nmodels ${TESSDATA.repo} ${TESSDATA.commit}\n${written.map(([path, hash]) => `${hash}  ${path}`).join('\n')}\n`,
  );

  const worker = await readFile(WORKER, 'utf8');
  const marked = /(\/\/ MODELS start[^\n]*\n)[\s\S]*?(\n\s*\/\/ MODELS end)/;
  if (!marked.test(worker)) throw new Error('src/client/ocr-worker.js has no "// MODELS start" … "// MODELS end" block to update.');
  // Every file arrived: only now does the new folder take the old one's place.
  await rm(OUT, { recursive: true, force: true });
  await rename(NEXT, OUT);
  const lines = Object.entries(table).map(([lang, entry]) => `  ${lang}: { file: '${entry.file}', parts: ${entry.parts}, bytes: ${entry.bytes} },`);
  await writeFile(WORKER, worker.replace(marked, `$1${lines.join('\n')}$2`));
  console.log(`Tesseract ${PINNED} (${date}): ${written.length} files written to src/vendor/tesseract/; MODELS updated in ocr-worker.js.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(async (error) => {
    await rm(NEXT, { recursive: true, force: true });
    console.error(`${error instanceof Error ? error.message : error} src/vendor/tesseract/ was left as it was.`);
    process.exitCode = 1;
  });
}
