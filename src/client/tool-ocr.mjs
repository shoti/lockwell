// @ts-check
/**
 * @file Image to text: a picture in (chosen, dropped, pasted or photographed), turned and cropped by the visitor,
 * read by Tesseract in a worker (ocr-engine.mjs), shown as editable text with unsure words marked in the picture and
 * the values worth copying listed with what their checks say (ocr-find.mjs). Nothing is stored; Clear forgets the
 * picture and the text and ends the worker. Every word shown comes from the page (tool-panels.mjs).
 */
import { clamp, moveBox, resizeBox, boxFromDrag } from './box.mjs';
import { canReadBack, release } from './canvas.mjs';
import { receiveFiles } from './files.mjs';
import { fillInto, fillText } from './fill.mjs';
import { OcrEngine, OcrError, supported } from './ocr-engine.mjs';
import { bankShown, findValues, groups, judgeCard, judgeIban, maskCard, maskNumber } from './ocr-find.mjs';
import { assess, better, joinBands, layout, lineAt, parseTsv, union, wordHeight, wordsIn } from './ocr-layout.mjs';
import { MAX_AREA, MAX_SIDE, MEASURE_AREA, REGION_LETTER, SKEW_SIDE, bandCuts, cropForReread, enlargement, estimateSkew, isLong, letterHeight, letterMarks, prepare, rowInk, textLines, toGrey, turnGeometry, workingSize } from './ocr-prep.mjs';

/** @typedef {import('./box.mjs').Box} Box */
/** @typedef {import('./ocr-layout.mjs').Rect} Rect */
/** @typedef {import('./ocr-layout.mjs').Layout} Layout */
/** @typedef {import('./ocr-find.mjs').Found} Found */
/** @typedef {import('./ocr-prep.mjs').GreyPicture} GreyPicture */

/** Longer side of the picture shown on the page, in canvas pixels. */
const VIEW_SIDE = 1600;
/** After the engine fails on a picture, it is tried once more at this longer side, in one band. */
export const RETRY_SIDE = 1200;
/**
 * The decoded picture kept for the session holds at most this many pixels: a 48-megapixel photo is shrunk once on
 * opening instead of being kept, and drawn from, at full size (review R9). A 12-megapixel phone photo stays as it is,
 * and a crop of a larger one still has twice the pixels a 12-megapixel photo has; a long picture read in bands uses
 * at most MAX_AREA × MAX_BANDS.
 */
export const MAX_SOURCE = 24_000_000;
/** IBANs and card numbers read a second time, at most, per reading: the rest are judged on their first reading. */
export const MAX_REREADS = 20;
/** Unsure words listed under the text, at most. */
export const MAX_UNSURE_LISTED = 60;
/** How far one arrow key press moves or resizes the crop or the selection, as a fraction of the picture. */
const STEP = 0.01;
/** The straightening slider's reach, in degrees either way: beyond it, turn the picture by a quarter. */
export const ANGLE_RANGE = 45;

/**
 * Whether a value may be a personal number or a card's, and is shown masked until the visitor asks: card numbers,
 * personal numbers, any 11-digit number (a personal number's length) named by its form only, and any run of 13 to 19
 * digits that is not called a card number (a card read with a wrong first digit is one).
 * @param {Found} value
 */
export const masked = (value) => value.kind === 'card' || value.kind === 'personal' || (value.kind === 'digits' && (value.value.length === 11 || value.value.length >= 13));

/** @param {Found} value  A masked value (masked), as shown until revealed. */
export const maskedText = (value) => (value.kind === 'card' ? maskCard(value.value) : maskNumber(value.value));

/**
 * The size of a picture after `turn` quarter turns clockwise.
 * @param {number} width
 * @param {number} height
 * @param {number} turn  0 to 3.
 */
export const orientedSize = (width, height, turn) => (turn % 2 ? { width: height, height: width } : { width, height });

/**
 * The part of the turned picture to read, in its pixels: the crop, or all of it.
 * @param {{ width: number, height: number }} size  The turned picture.
 * @param {Box | null} crop
 * @returns {Rect}
 */
export function regionOf(size, crop) {
  if (!crop) return { left: 0, top: 0, width: size.width, height: size.height };
  const left = Math.round(crop.x * size.width);
  const top = Math.round(crop.y * size.height);
  return { left, top, width: Math.max(1, Math.round(crop.w * size.width)), height: Math.max(1, Math.round(crop.h * size.height)) };
}

/**
 * Which line of the result the caret is on. Until the visitor edits the text, the result's own offsets say it;
 * after an edit, lines are counted (the empty lines between paragraphs are not lines of the result).
 * @param {Layout} result
 * @param {string} text  What the text box holds now.
 * @param {number} caret
 */
export function caretLine(result, text, caret) {
  if (text === result.text) return lineAt(result.lines, caret);
  const before = text.slice(0, caret).split('\n');
  const index = before.filter((line) => line.trim()).length - (before[before.length - 1].trim() ? 1 : 0);
  return Math.min(result.lines.length - 1, Math.max(0, index));
}

/**
 * Draws a picture turned by quarter turns: the context maps the turned picture's pixels.
 * @param {CanvasRenderingContext2D} context
 * @param {ImageBitmap} bitmap
 * @param {number} turn
 */
function drawTurned(context, bitmap, turn) {
  const { width, height } = bitmap;
  if (turn === 1) context.transform(0, 1, -1, 0, height, 0);
  else if (turn === 2) context.transform(-1, 0, 0, -1, width, height);
  else if (turn === 3) context.transform(0, -1, 1, 0, 0, width);
  context.drawImage(bitmap, 0, 0);
}

/** @param {Rect} box @returns {{ x: number, y: number }[]} */
const cornersOf = (box) => [
  { x: box.left, y: box.top },
  { x: box.left + box.width, y: box.top },
  { x: box.left + box.width, y: box.top + box.height },
  { x: box.left, y: box.top + box.height },
];

/** @param {CanvasRenderingContext2D} context @param {{ x: number, y: number }[]} points */
function trace(context, points) {
  context.beginPath();
  points.forEach((point, index) => (index ? context.lineTo(point.x, point.y) : context.moveTo(point.x, point.y)));
  context.closePath();
}

/**
 * The example: a payment slip drawn with the page's own lines (data in the page, not in this file).
 * @param {string[]} lines
 * @returns {Promise<File>}
 */
async function exampleFile(lines) {
  const canvas = document.createElement('canvas');
  [canvas.width, canvas.height] = [1000, 120 + lines.length * 64];
  const context = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#1b1b1b';
  lines.forEach((line, index) => {
    context.font = `${index === 0 ? '600 ' : ''}34px FiraGO, "Noto Sans Georgian", "Arial Unicode MS", sans-serif`;
    context.fillText(line, 56, 96 + index * 64);
  });
  const blob = await new Promise((resolve, reject) => canvas.toBlob((made) => (made ? resolve(made) : reject(new Error('The browser could not draw the example picture.'))), 'image/png'));
  release(canvas);
  return new File([/** @type {Blob} */ (blob)], 'example.png', { type: 'image/png' });
}

/**
 * A grey picture into a small canvas, for a value shown beside its place in the picture.
 * @param {HTMLCanvasElement} canvas
 * @param {GreyPicture} picture
 * @param {Rect} rect
 */
function drawCrop(canvas, picture, rect) {
  const pad = Math.round(rect.height * 0.25);
  const left = Math.max(0, rect.left - pad);
  const top = Math.max(0, rect.top - pad);
  const width = Math.max(1, Math.min(picture.width, rect.left + rect.width + pad) - left);
  const height = Math.max(1, Math.min(picture.height, rect.top + rect.height + pad) - top);
  [canvas.width, canvas.height] = [width, height];
  const context = canvas.getContext('2d');
  if (!context) return;
  const image = context.createImageData(width, height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const value = picture.grey[(top + y) * picture.width + left + x];
      const at = (y * width + x) * 4;
      image.data[at] = image.data[at + 1] = image.data[at + 2] = value;
      image.data[at + 3] = 255;
    }
  }
  context.putImageData(image, 0, 0);
}

/** @param {HTMLElement} root */
export function init(root) {
  /** @param {string} name */
  const find = (name) => /** @type {HTMLElement} */ (root.querySelector(`[data-js="ocr-${name}"]`));
  const fileInput = /** @type {HTMLInputElement} */ (find('file'));
  const camera = /** @type {HTMLInputElement} */ (find('camera'));
  const message = find('message');
  const work = find('work');
  const canvas = /** @type {HTMLCanvasElement} */ (find('canvas'));
  const cropButton = find('crop');
  const uncropButton = /** @type {HTMLButtonElement} */ (find('uncrop'));
  const selectButton = find('select');
  const unselectButton = /** @type {HTMLButtonElement} */ (find('unselect'));
  const angle = /** @type {HTMLInputElement} */ (find('angle'));
  const angleValue = find('angle-value');
  const angleAuto = /** @type {HTMLButtonElement} */ (find('angle-auto'));
  const partButton = /** @type {HTMLButtonElement} */ (find('part-read'));
  const partModes = /** @type {HTMLInputElement[]} */ ([...root.querySelectorAll('[data-js="ocr-part-mode"]')]);
  const partBox = find('part-result');
  const partTitle = find('part-title');
  const partStatus = find('part-status');
  const partText = /** @type {HTMLTextAreaElement} */ (find('part-text'));
  const partFound = find('part-found');
  const partFoundNone = find('part-found-none');
  const readButton = /** @type {HTMLButtonElement} */ (find('read'));
  const cancelButton = /** @type {HTMLButtonElement} */ (find('cancel'));
  const bar = /** @type {HTMLProgressElement} */ (find('progress'));
  const status = find('status');
  const resultBox = find('result');
  const summary = find('summary');
  const uncertainBox = find('uncertain');
  const uncertainText = find('uncertain-text');
  const foundNone = find('found-none');
  const foundList = find('found');
  const foundTemplate = /** @type {HTMLTemplateElement} */ (find('found-template'));
  const text = /** @type {HTMLTextAreaElement} */ (find('text'));
  const marks = /** @type {HTMLInputElement} */ (find('marks'));
  const unsureBox = find('unsure');
  const unsureList = find('unsure-list');
  const unsureTemplate = /** @type {HTMLTemplateElement} */ (find('unsure-template'));
  const copyStatus = find('copy-status');
  const partCopyStatus = find('part-copy-status');
  const download = /** @type {HTMLAnchorElement} */ (find('download'));
  const exampleLines = /** @type {HTMLTemplateElement} */ (find('example-text'));
  const langInputs = /** @type {HTMLInputElement[]} */ ([...root.querySelectorAll('[data-js="ocr-langs"]')]);

  /** @type {ImageBitmap | null} */
  let bitmap = null;
  let turn = 0;
  /** @type {Box | null} */
  let crop = null;
  /** @type {Box | null} The part to read again (independent of the crop), as fractions of the turned picture. */
  let selection = null;
  /** @type {'crop' | 'select' | null} Which box pointer and arrow keys change. */
  let editing = null;
  /** The automatic slope of the turned and cropped picture (estimateSkew), measured when either changes. */
  let auto = { degrees: 0, confident: false };
  /** @type {number | null} The slope the visitor set with the slider, or null for automatic. */
  let byHand = null;
  /** Whether the slider has the focus: guide lines then show the slope on the picture. */
  let guiding = false;
  /** What the engine is reading: the whole (cropped) picture, the selected part, or nothing. @type {'whole' | 'part' | null} */
  let reading = null;
  /** The picture turned and scaled to the view, drawn again only when the picture or its turn changes. @type {HTMLCanvasElement | null} */
  let view = null;
  /** A drawing waiting for the next frame (pointer moves come faster than frames). */
  let drawing = false;
  /** @type {{ from: { x: number, y: number } } | null} */
  let drag = null;
  /**
   * The last reading and where it came from: the region of the turned picture, the working picture's scale, `back`
   * from the straightened working picture to the unstraightened one, and its grey pixels (kept for second readings
   * and the crops beside values).
   * @type {{ layout: Layout, region: Rect, scale: number, back: (x: number, y: number) => { x: number, y: number }, picture: GreyPicture, turn: number } | null}
   */
  let result = null;
  /**
   * The selected part's last reading, placed like `result`; its own text and values sit beside the whole text.
   * @type {{ layout: Layout, region: Rect, scale: number, back: (x: number, y: number) => { x: number, y: number }, picture: GreyPicture, turn: number } | null}
   */
  let part = null;
  let stale = false;
  /** Line of the result to highlight in the picture, or -1. */
  let selectedLine = -1;
  /** Counts runs, so a late answer for an old picture is never shown. */
  let run = 0;
  /** The same for readings of the selected part. */
  let partRun = 0;
  /** Counts pictures being opened, so only the last one chosen is shown (decoding a large one takes a while). */
  let opening = 0;
  let downloadUrl = '';
  /** The band being read and how many there are, so the bar runs once across a picture read in bands. */
  let band = { index: 0, count: 1 };
  /** The stage the status line names: it changes only with the stage, so screen readers aren't read every percent. */
  let shownStage = '';
  const engine = new OcrEngine({
    onProgress: (stage, done, total) => {
      const share = total ? done / total : 0;
      bar.value = stage === 'reading' ? (band.index + share) / band.count : share;
      if (stage === shownStage) return;
      shownStage = stage;
      status.textContent = status.dataset[stage] ?? '';
    },
  });

  /** @param {string} text  What the status line says now (not an engine stage). */
  const tell = (text) => {
    shownStage = '';
    status.textContent = text;
  };

  /** @param {string} key  A data-* name of the message line, or '' to empty it. */
  const say = (key) => {
    message.textContent = key ? (message.dataset[key] ?? '') : '';
  };

  const turned = () => (bitmap ? orientedSize(bitmap.width, bitmap.height, turn) : { width: 1, height: 1 });

  /** The view's scale: view pixels per pixel of the turned picture. */
  const viewFactor = () => {
    const size = turned();
    return Math.min(1, VIEW_SIDE / Math.max(size.width, size.height));
  };

  /** The picture turned and scaled for the view, drawn once per picture and turn (not on every pointer move). */
  function viewOf() {
    if (view) return view;
    const size = turned();
    const factor = viewFactor();
    view = document.createElement('canvas');
    [view.width, view.height] = [Math.max(1, Math.round(size.width * factor)), Math.max(1, Math.round(size.height * factor))];
    const context = /** @type {CanvasRenderingContext2D} */ (view.getContext('2d'));
    context.imageSmoothingQuality = 'high';
    context.scale(factor, factor);
    drawTurned(context, /** @type {ImageBitmap} */ (bitmap), turn);
    return view;
  }

  /** The cached view no longer matches the picture or its turn. */
  function forgetView() {
    if (view) release(view);
    view = null;
  }

  /** Draws at the next frame, once however many times it is asked in between (dragging a box). */
  function drawSoon() {
    if (drawing) return;
    drawing = true;
    const later = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (/** @type {() => void} */ next) => setTimeout(next, 16);
    later(() => {
      drawing = false;
      draw();
    });
  }

  /** The picture as shown, with the crop and, while the result fits the picture, its marks. */
  function draw() {
    if (!bitmap) return;
    const shown = viewOf();
    const factor = viewFactor();
    // Setting a canvas's size clears and reallocates it, and makes the next layout read force a layout: only on change.
    if (canvas.width !== shown.width || canvas.height !== shown.height) [canvas.width, canvas.height] = [shown.width, shown.height];
    const context = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(shown, 0, 0);
    const [w, h] = [canvas.width, canvas.height];
    if (crop) {
      context.fillStyle = 'rgb(0 0 0 / 0.45)';
      const [x, y, cw, ch] = [crop.x * w, crop.y * h, crop.w * w, crop.h * h];
      context.fillRect(0, 0, w, y);
      context.fillRect(0, y + ch, w, h - y - ch);
      context.fillRect(0, y, x, ch);
      context.fillRect(x + cw, y, w - x - cw, ch);
      outline(context, cornersOf({ left: x, top: y, width: cw, height: ch }), [8, 6]);
    }
    if (selection) {
      // A different pattern from the crop's, so the two are told apart without colour.
      outline(context, cornersOf({ left: selection.x * w, top: selection.y * h, width: selection.w * w, height: selection.h * h }), [14, 4, 2, 4]);
    }
    if (guiding) drawGuides(context, w, h, degrees());
    if (part && part.turn === turn && marks.checked) {
      for (const word of part.layout.words) if (word.unsure) outline(context, placedOnView(part, word.box, factor), [4, 3]);
    }
    if (!result || stale || result.turn !== turn) return;
    if (marks.checked) for (const word of result.layout.words) if (word.unsure) outline(context, placedOnView(result, word.box, factor), [4, 3]);
    const line = result.layout.lines[selectedLine];
    if (line) {
      const points = placedOnView(result, line.box, factor);
      context.fillStyle = 'rgb(255 214 0 / 0.35)';
      trace(context, points);
      context.fill();
      outline(context, points, []);
    }
  }

  /**
   * A box of a straightened working picture, drawn where it lies on the picture as shown (sloping with the text).
   * @param {{ region: Rect, scale: number, back: (x: number, y: number) => { x: number, y: number } }} placed
   * @param {Rect} box
   * @param {number} factor  View pixels per pixel of the turned picture.
   */
  function placedOnView({ region, scale, back }, box, factor) {
    return cornersOf(box).map((corner) => {
      const point = back(corner.x, corner.y);
      return { x: (region.left + point.x / scale) * factor, y: (region.top + point.y / scale) * factor };
    });
  }

  /**
   * Guide lines at a slope across the picture, while the slider has the focus: the visitor moves it until they run
   * along the lines of text.
   * @param {CanvasRenderingContext2D} context @param {number} w @param {number} h @param {number} slope  Degrees.
   */
  function drawGuides(context, w, h, slope) {
    const rise = Math.tan((slope * Math.PI) / 180) * w;
    for (let i = 1; i < 8; i += 1) {
      const y = (h * i) / 8 - rise / 2;
      context.save();
      context.setLineDash([12, 6]);
      context.beginPath();
      context.moveTo(0, y);
      context.lineTo(w, y + rise);
      context.lineWidth = 3;
      context.strokeStyle = 'rgb(255 255 255 / 0.8)';
      context.stroke();
      context.lineWidth = 1.5;
      context.strokeStyle = '#1d4ed8';
      context.stroke();
      context.restore();
    }
  }

  /** A line seen on light and dark pictures alike: dark, with a light edge. @param {CanvasRenderingContext2D} context @param {{ x: number, y: number }[]} points @param {number[]} dash */
  function outline(context, points, dash) {
    context.save();
    context.setLineDash(dash);
    trace(context, points);
    context.lineWidth = 4;
    context.strokeStyle = 'rgb(255 255 255 / 0.9)';
    context.stroke();
    context.lineWidth = 2;
    context.strokeStyle = '#a3262a';
    context.stroke();
    context.restore();
  }

  /**
   * The visitor changed something a reading depends on, while it runs: that reading is stopped and its answer is never
   * shown (it would not match the picture). The picture, its turn, the slope and the language stop either reading; the
   * crop stops the whole picture's, the selection the selected part's.
   * @param {'all' | 'whole' | 'part'} what  What the change touches.
   * @returns {boolean}  Whether a reading was stopped.
   */
  function interrupt(what) {
    if (!reading || (what !== 'all' && what !== reading)) return false;
    run += 1;
    partRun += 1;
    engine.cancel();
    setBusy(null);
    bar.value = 0;
    tell(status.dataset.interrupted ?? '');
    return true;
  }

  /**
   * The visitor changed the picture or the language: a reading running on it stops, and a result no longer matches.
   * @param {'all' | 'whole'} [what]  'whole' for the crop, which the selected part's reading does not use.
   */
  function changed(what = 'all') {
    const stopped = interrupt(what);
    if (result) {
      stale = true;
      if (!stopped) tell(status.dataset.stale ?? '');
    }
    draw();
  }

  /** The slope the next reading straightens by: the visitor's, or the automatic one when it is sure, else none. */
  const degrees = () => byHand ?? (auto.confident ? auto.degrees : 0);

  /** The slider and its value as they stand. */
  function showAngle() {
    const value = degrees();
    angle.value = String(value);
    const shown = fillText(angleValue.dataset[byHand === null ? 'auto' : 'hand'], { degrees: new Intl.NumberFormat(document.documentElement.lang || undefined, { maximumFractionDigits: 1 }).format(value) });
    angleValue.textContent = shown;
    angle.setAttribute('aria-valuetext', shown);
    angleAuto.disabled = byHand === null;
  }

  /** Measures the automatic slope of the turned and cropped picture again (a small drawing: tens of ms). */
  function measureSlope() {
    if (!bitmap) return;
    const slope = slopeOf();
    auto = { degrees: slope.degrees, confident: slope.confident };
    showAngle();
  }

  /** @param {'whole' | 'part' | null} what  What the engine is reading now, or null when it is not. */
  function setBusy(what) {
    reading = what;
    readButton.disabled = what !== null || !bitmap;
    partButton.disabled = what !== null || !bitmap || !selection;
    cancelButton.disabled = what === null;
  }

  /** @param {'crop' | 'select' | null} which */
  function edit(which) {
    editing = which;
    cropButton.setAttribute('aria-pressed', String(which === 'crop'));
    selectButton.setAttribute('aria-pressed', String(which === 'select'));
    canvas.classList.toggle('is-cropping', which !== null);
  }

  function forgetPart() {
    part = null;
    partBox.hidden = true;
    partText.value = '';
    partFound.replaceChildren();
    partStatus.textContent = '';
  }

  function forgetResult() {
    result = null;
    stale = false;
    selectedLine = -1;
    resultBox.hidden = true;
    foundList.replaceChildren();
    unsureList.replaceChildren();
    text.value = '';
    summary.textContent = '';
    copyStatus.textContent = '';
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    downloadUrl = '';
    download.removeAttribute('href');
  }

  /** The download link with the text as it stands: a real link with an address, so keyboards reach it (review R7). */
  function offerDownload() {
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    downloadUrl = URL.createObjectURL(new Blob([text.value], { type: 'text/plain;charset=utf-8' }));
    download.href = downloadUrl;
  }

  function clearAll() {
    run += 1;
    partRun += 1;
    opening += 1;
    engine.cancel();
    forgetResult();
    forgetPart();
    bitmap?.close();
    bitmap = null;
    forgetView();
    crop = null;
    selection = null;
    byHand = null;
    auto = { degrees: 0, confident: false };
    edit(null);
    release(canvas);
    fileInput.value = '';
    camera.value = '';
    fileInput.dispatchEvent(new Event('change'));
    work.hidden = true;
    setBusy(null);
    bar.value = 0;
    tell('');
    say('');
    // Clear sat in the part just hidden: the focus goes to choosing a picture again, not to the top of the page.
    fileInput.focus();
  }

  /**
   * The decoded picture, at most MAX_SOURCE pixels: a larger one is shrunk once and the full-size copy let go.
   * @param {ImageBitmap} decoded
   * @returns {Promise<ImageBitmap>}
   */
  async function capped(decoded) {
    const pixels = decoded.width * decoded.height;
    if (pixels <= MAX_SOURCE) return decoded;
    const factor = Math.sqrt(MAX_SOURCE / pixels);
    try {
      const smaller = await createImageBitmap(decoded, { resizeWidth: Math.max(1, Math.floor(decoded.width * factor)), resizeHeight: Math.max(1, Math.floor(decoded.height * factor)), resizeQuality: 'high' });
      // A browser that ignores the resize options hands back the same size: keep the original then.
      if (smaller.width * smaller.height >= pixels) {
        smaller.close();
        return decoded;
      }
      decoded.close();
      return smaller;
    } catch (error) {
      console.warn('[lockwell] Image to text: could not shrink a large picture on opening; keeping it at full size.', error);
      return decoded;
    }
  }

  /** @param {File} file */
  async function open(file) {
    interrupt('all');
    run += 1;
    partRun += 1;
    const mine = ++opening;
    forgetResult();
    forgetPart();
    say('');
    if (typeof createImageBitmap !== 'function') {
      say('noEngine'); // older than every browser the reader runs in
      return;
    }
    const heic = /\.hei[cf]$/i.test(file.name) || /image\/hei[cf]/.test(file.type);
    /** @type {ImageBitmap} */
    let opened;
    try {
      opened = await capped(await createImageBitmap(file));
    } catch {
      if (mine === opening) say(heic ? 'heic' : file.type.startsWith('image/') ? 'damaged' : 'unsupported');
      return;
    }
    if (mine !== opening) {
      // Another picture came while this one was decoded.
      opened.close();
      return;
    }
    if (!canReadBack()) {
      opened.close();
      say('blocked');
      return;
    }
    // A reading of the old picture, started or finished while this one was decoded, does not belong to it.
    interrupt('all');
    forgetResult();
    forgetPart();
    bitmap?.close();
    bitmap = opened;
    forgetView();
    turn = 0;
    crop = null;
    selection = null;
    byHand = null;
    edit(null);
    work.hidden = false;
    setBusy(null);
    bar.value = 0;
    tell('');
    measureSlope();
    draw();
  }

  /**
   * The turned and cropped picture at the engine's working size, straightened by `degrees` (estimateSkew), cleaned up,
   * and the bands it is read in (bandCuts). Straightening happens in the same drawing as scaling, so the pixels are
   * resampled once (docs/research §9). The letters' size and each row's ink are measured on a small copy drawn the same
   * way (MEASURE_AREA pixels): the working size keeps letters readable (workingSize), and bands are cut between lines.
   * @param {number} degrees
   * @param {boolean} retry  After the engine failed: at most RETRY_SIDE on the longer side, in one band.
   * @param {number} [enlarge]  A second look at small text: that many times the working size (enlargement).
   */
  function workingPicture(degrees, retry, enlarge = 1) {
    const region = regionOf(turned(), crop);
    const first = Math.min(1, Math.sqrt(MEASURE_AREA / Math.max(1, region.width * region.height)));
    const probe = drawRegion(region, sizeAt(region, first), degrees).picture;
    const found = letterMarks(probe);
    const letter = (found.length ? found.map((mark) => mark.h).sort((a, b) => a - b)[found.length >> 1] : 0) / first;
    let size = retry ? sizeAt(region, Math.min(1, RETRY_SIDE / Math.max(region.width, region.height))) : workingSize(region.width, region.height, letter);
    if (enlarge > 1) size = sizeAt(region, size.scale * enlarge);
    const long = isLong(region.width, region.height);
    // Bands only when workingSize kept a long picture's letters readable beyond MAX_AREA; anything else is read whole.
    // (Rounding alone puts a picture shrunk to MAX_AREA a few pixels over it: that is no reason to cut it.)
    const banded = !retry && long && size.width * size.height > MAX_AREA * 1.01;
    // Turned, the picture grows: it still gets no more than MAX_SIDE on the longer side, or the side its letters were
    // enlarged to (a long one: no more pixels than its size allowed, at least MAX_AREA), nor RETRY_SIDE after a failure.
    const grown = turnGeometry(size.width, size.height, degrees);
    const most = retry ? RETRY_SIDE : Math.max(MAX_SIDE, size.width, size.height);
    const factor = retry || !long ? Math.min(1, most / Math.max(grown.width, grown.height)) : Math.min(1, Math.sqrt(Math.max(MAX_AREA, size.width * size.height) / (grown.width * grown.height)));
    if (factor < 1) size = sizeAt(region, size.scale * factor);
    const geometry = turnGeometry(size.width, size.height, degrees);
    const bands = banded ? bandCuts(geometry.width, geometry.height, rowInk(probe)) : [{ top: 0, height: geometry.height }];
    const grey = new Uint8Array(geometry.width * geometry.height);
    for (const rows of bands) grey.set(drawGrey(region, size, degrees, rows), rows.top * geometry.width);
    const how = prepare(grey);
    // The marks in the working picture's pixels (the probe is the same drawing, smaller), to tell missed text.
    const marks = found.map((mark) => ({ x: (mark.x * size.scale) / first, y: (mark.y * size.scale) / first }));
    return { picture: { width: geometry.width, height: geometry.height, grey }, region, scale: size.scale, back: geometry.back, faint: how.faint, bands, letter: letter * size.scale, long, marks };
  }

  /** @param {Rect} region @param {number} scale @returns {{ width: number, height: number, scale: number }} */
  const sizeAt = (region, scale) => ({ width: Math.max(1, Math.round(region.width * scale)), height: Math.max(1, Math.round(region.height * scale)), scale });

  /**
   * The slope of the text in the turned and cropped picture, measured on a copy drawn at most SKEW_SIDE across
   * (a tenth of the working picture's pixels at most), so measuring costs no second full-size drawing.
   */
  function slopeOf() {
    const region = regionOf(turned(), crop);
    const factor = Math.min(1, SKEW_SIDE / Math.max(region.width, region.height));
    const size = { width: Math.max(1, Math.round(region.width * factor)), height: Math.max(1, Math.round(region.height * factor)), scale: factor };
    return estimateSkew(drawRegion(region, size, 0).picture);
  }

  /**
   * Draws `region` of the turned picture at `size`, turned by `degrees` about its centre, as cleaned-up grey pixels.
   * @param {Rect} region
   * @param {{ width: number, height: number, scale: number }} size
   * @param {number} degrees
   */
  function drawRegion(region, size, degrees) {
    const geometry = turnGeometry(size.width, size.height, degrees);
    const grey = drawGrey(region, size, degrees, { top: 0, height: geometry.height });
    const how = prepare(grey);
    return { picture: { width: geometry.width, height: geometry.height, grey }, region, scale: size.scale, back: geometry.back, faint: how.faint };
  }

  /**
   * Rows of that drawing, as grey pixels before clean-up: a band of a picture read in bands is drawn on its own canvas,
   * so no canvas is larger than a band.
   * @param {Rect} region
   * @param {{ width: number, height: number, scale: number }} size
   * @param {number} degrees
   * @param {{ top: number, height: number }} rows  Of the turned drawing.
   */
  function drawGrey(region, size, degrees, rows) {
    const geometry = turnGeometry(size.width, size.height, degrees);
    const board = document.createElement('canvas');
    [board.width, board.height] = [geometry.width, rows.height];
    const context = /** @type {CanvasRenderingContext2D} */ (board.getContext('2d', { willReadFrequently: true }));
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, geometry.width, rows.height);
    context.imageSmoothingQuality = 'high';
    context.translate(0, -rows.top);
    // The inverse of geometry.back: about the centre, turned against the slope.
    context.translate(geometry.width / 2, geometry.height / 2);
    context.rotate((-degrees * Math.PI) / 180);
    context.translate(-size.width / 2, -size.height / 2);
    context.beginPath();
    context.rect(0, 0, size.width, size.height);
    context.clip(); // only the region: the rest of the picture stays out of the corners
    context.scale(size.scale, size.scale);
    context.translate(-region.left, -region.top);
    drawTurned(context, /** @type {ImageBitmap} */ (bitmap), turn);
    const grey = toGrey(context.getImageData(0, 0, geometry.width, rows.height).data);
    release(board);
    return grey;
  }

  /** @typedef {Found & { box: Rect | null, unsure: boolean, bank: string | null }} Shown  A value as the list shows it. */

  /**
   * The values in a reading, with a second reading of each IBAN or card number from the same pixels (Latin capitals
   * and digits; the first MAX_REREADS of them) and what their checks say. Null when the run was replaced or cancelled
   * meanwhile.
   * @param {Layout} placed
   * @param {GreyPicture} picture  The pixels the words were read from.
   * @param {() => boolean} current  Whether this run still counts.
   * @param {boolean} [latinAlready]  The reading was already Latin capitals and digits: no second reading.
   * @returns {Promise<Shown[] | null>}
   */
  async function judgeValues(placed, picture, current, latinAlready = false) {
    const items = findValues(placed.text).map((item) => {
      const words = wordsIn(placed.words, item.start, item.end);
      return { item, box: words.length ? union(words.map((word) => word.box)) : null, unsure: words.some((word) => word.unsure) };
    });
    const total = latinAlready ? 0 : Math.min(MAX_REREADS, items.filter(({ item, box }) => box && !('status' in item)).length);
    let asked = 0;
    /** @type {Shown[]} */
    const values = [];
    for (const { item, box, unsure } of items) {
      if ('status' in item) {
        values.push({ ...item, box, unsure, bank: null });
        continue;
      }
      /** @type {string[]} */
      const readings = [item.read];
      if (box && asked < total) {
        asked += 1;
        tell(fillText(status.dataset.numbers, { n: String(asked), total: String(total) }));
        try {
          readings.push((await engine.reread(cropForReread(picture, box))).text);
        } catch (error) {
          if (!current()) return null;
          if (error instanceof OcrError && error.reason === 'cancelled') return null;
          console.warn('[lockwell] Image to text: a number could not be read a second time; judging the first reading alone.', error);
        }
      }
      if (!current()) return null;
      const judged = item.kind === 'iban' ? judgeIban(readings) : judgeCard(readings);
      // A run of digits and letters that no card network uses, and that is not all digits, is no value at all.
      if (!judged) continue;
      values.push({ ...judged, start: item.start, end: item.end, box, unsure, bank: judged.kind === 'iban' ? bankShown(judged, readings) : null });
    }
    return values;
  }

  /** @param {unknown} error @returns {'cancelled' | 'unsupported' | 'busy' | 'engine'} */
  const reasonOf = (error) => (error instanceof OcrError ? error.reason : 'engine');

  async function read() {
    if (!bitmap || reading) return;
    if (!supported()) {
      say('noEngine');
      return;
    }
    const mine = ++run;
    const langs = langInputs.find((input) => input.checked)?.value ?? 'kat+eng';
    // What the reading belongs to: a change of any of these stops it (interrupt), so they hold until it ends.
    const started = turn;
    setBusy('whole');
    say('');
    tell('');
    bar.value = 0;
    /** @type {ReturnType<typeof workingPicture> | null} */
    let working = null;
    // Straightened by the visitor's slope, or by the automatic one only when it is sure (estimateSkew).
    const slope = degrees();
    /** @type {{ tsv: string, confidence: number } | null} */
    let answer = null;
    let retried = false;
    /**
     * Reads a working picture band by band. Null when this run was replaced or stopped meanwhile.
     * @param {ReturnType<typeof workingPicture>} pictured
     * @param {'sauvola'} [threshold]
     */
    const readBands = async (pictured, threshold) => {
      const { width, grey } = pictured.picture;
      /** @type {{ tsv: string, confidence: number, top: number }[]} */
      const parts = [];
      try {
        for (const [index, rows] of pictured.bands.entries()) {
          band = { index, count: pictured.bands.length };
          // The engine gets a copy: its pixels move to the worker; ours stay for second readings.
          const got = await engine.read({ width, height: rows.height, grey: grey.slice(rows.top * width, (rows.top + rows.height) * width) }, langs, undefined, threshold);
          if (mine !== run) return null;
          parts.push({ ...got, top: rows.top });
        }
      } finally {
        band = { index: 0, count: 1 };
      }
      return parts.length === 1 ? parts[0] : joinBands(parts);
    };
    for (const retry of [false, true]) {
      working = workingPicture(slope, retry);
      retried = retry;
      try {
        answer = await readBands(working);
        if (mine !== run) return;
        const turnedBy = String(Math.round(Math.abs(slope) * 10) / 10);
        const note = slope ? fillText(message.dataset[byHand === null ? 'straightened' : 'straightenedByHand'] ?? '', { degrees: byHand === null ? String(Math.round(Math.abs(slope))) : turnedBy }) : '';
        message.textContent = [note, retry ? (message.dataset.smaller ?? '') : ''].filter(Boolean).join(' ');
        break;
      } catch (error) {
        if (mine !== run) return;
        const reason = reasonOf(error);
        if (reason === 'cancelled') {
          tell(status.dataset.cancelled ?? '');
          break;
        }
        if (reason !== 'engine' || retry || (working.bands.length === 1 && Math.max(working.picture.width, working.picture.height) <= RETRY_SIDE)) {
          console.error('[lockwell] Image to text: the reader failed.', error);
          say(reason === 'unsupported' ? 'noEngine' : 'engineFailed');
          tell('');
          break;
        }
      }
    }
    if (mine !== run) return;
    if (!answer || !working) {
      setBusy(null);
      bar.value = 0;
      return;
    }
    /** @type {ReturnType<typeof workingPicture>} The working picture of the reading kept. */
    let kept = working;
    let placed = layout(parseTsv(answer.tsv));
    let verdict = assess(placed, answer.confidence, { faint: kept.faint, mixed: langs.includes('+'), marks: kept.marks });
    // A second look (research log §12), kept only when it read clearly more with confidence (better): larger, when
    // the words came out small (or nothing was read and the letters are small); then, if the reading is still empty,
    // mostly unsure or left much text out, with local binarisation, which reads text under uneven light and on signs.
    const looks = /** @type {{ enlarge: number, threshold?: 'sauvola' }[]} */ ([]);
    const enlarge = retried ? 1 : enlargement(kept.picture, { wordHeight: wordHeight(placed), letter: kept.letter, long: kept.long });
    if (enlarge > 1) looks.push({ enlarge });
    if (!retried) looks.push({ enlarge: 1, threshold: 'sauvola' });
    for (const look of looks) {
      if (look.threshold && !(verdict.empty || verdict.uncertain || verdict.incomplete)) break;
      tell(status.dataset.again ?? '');
      shownStage = 'reading'; // the bar moves; the line keeps saying why
      /** @type {ReturnType<typeof workingPicture>} */
      const other = look.enlarge > 1 ? workingPicture(slope, false, look.enlarge) : kept;
      /** @type {{ tsv: string, confidence: number } | null} */
      let got = null;
      try {
        got = await readBands(other, look.threshold);
      } catch (error) {
        if (mine !== run) return;
        if (reasonOf(error) === 'cancelled') break;
        // The first reading stands; a failure here (memory, most likely) is no reason to lose it.
        console.warn('[lockwell] Image to text: a second look at the picture failed; keeping the first reading.', error);
        break;
      }
      if (mine !== run) return;
      if (!got) break;
      const seen = layout(parseTsv(got.tsv));
      if (!better(placed, seen)) continue;
      [kept, answer, placed] = [other, got, seen];
      verdict = assess(placed, answer.confidence, { faint: kept.faint, mixed: langs.includes('+'), marks: kept.marks });
    }
    const values = await judgeValues(placed, kept.picture, () => mine === run);
    if (mine !== run) return;
    if (!values) {
      tell(status.dataset.cancelled ?? '');
      setBusy(null);
      return;
    }
    result = { layout: placed, region: kept.region, scale: kept.scale, back: kept.back, picture: kept.picture, turn: started };
    stale = false;
    selectedLine = -1;
    show(values, verdict);
    setBusy(null);
    bar.value = 1;
    tell('');
    draw();
  }

  /**
   * The selected part drawn for reading again: straightened like the whole picture, at a scale that makes its
   * letters about REGION_LETTER pixels high (measured on a first, small drawing), and how many lines it holds.
   * @param {Rect} region
   * @param {number} slope
   */
  function partPicture(region, slope) {
    const first = Math.min(1, SKEW_SIDE / Math.max(region.width, region.height));
    const probe = drawRegion(region, { width: Math.max(1, Math.round(region.width * first)), height: Math.max(1, Math.round(region.height * first)), scale: first }, slope).picture;
    const letter = letterHeight(probe) / first;
    let scale = letter ? Math.min(4, Math.max(0.25, REGION_LETTER / letter)) : workingSize(region.width, region.height).scale;
    const turnedSize = turnGeometry(region.width * scale, region.height * scale, slope);
    if (Math.max(turnedSize.width, turnedSize.height) > MAX_SIDE) scale *= MAX_SIDE / Math.max(turnedSize.width, turnedSize.height);
    const size = { width: Math.max(1, Math.round(region.width * scale)), height: Math.max(1, Math.round(region.height * scale)), scale };
    return { ...drawRegion(region, size, slope), lines: textLines(probe) };
  }

  /** Reads the selected part on its own, in the chosen mode; the whole text stays as it is. */
  async function readPart() {
    if (!bitmap || !selection || reading) return;
    if (!supported()) {
      say('noEngine');
      return;
    }
    const mine = ++partRun;
    const mode = /** @type {'text' | 'digits' | 'latin'} */ (partModes.find((input) => input.checked)?.value ?? 'text');
    const langs = langInputs.find((input) => input.checked)?.value ?? 'kat+eng';
    const started = turn;
    setBusy('part');
    tell('');
    bar.value = 0;
    const picture = partPicture(regionOf(turned(), selection), degrees());
    // One line reads best in the engine's single-line mode, more lines in its block mode (research log §10).
    const psm = picture.lines > 1 ? 'block' : 'line';
    const copy = { ...picture.picture, grey: picture.picture.grey.slice() };
    /** @type {{ tsv: string }} */
    let answer;
    try {
      answer = mode === 'text' ? await engine.read(copy, langs, psm) : await engine.reread(copy, { chars: mode, psm });
    } catch (error) {
      if (mine !== partRun) return;
      const reason = reasonOf(error);
      if (reason !== 'cancelled') {
        console.error('[lockwell] Image to text: the reader failed on the selected part.', error);
        say(reason === 'unsupported' ? 'noEngine' : 'engineFailed');
      }
      tell(reason === 'cancelled' ? (status.dataset.cancelled ?? '') : '');
      setBusy(null);
      return;
    }
    if (mine !== partRun) return;
    const placed = layout(parseTsv(answer.tsv));
    const values = await judgeValues(placed, picture.picture, () => mine === partRun, mode === 'latin');
    if (mine !== partRun) return;
    setBusy(null);
    bar.value = 1;
    tell('');
    if (!values) {
      tell(status.dataset.cancelled ?? '');
      return;
    }
    part = { layout: placed, region: picture.region, scale: picture.scale, back: picture.back, picture: picture.picture, turn: started };
    showPart(values, mode);
    draw();
  }

  /**
   * @param {Shown[]} values
   * @param {'text' | 'digits' | 'latin'} mode
   */
  function showPart(values, mode) {
    if (!part) return;
    partText.value = part.layout.text;
    fillInto(partTitle, partTitle.dataset.template, { mode: partTitle.dataset[mode] ?? '' });
    const empty = !part.layout.text.trim();
    partStatus.textContent = (empty ? partStatus.dataset.empty : partStatus.dataset.done) ?? '';
    partFoundNone.hidden = values.length > 0 || empty;
    partFound.replaceChildren(...values.map((value) => foundItem(value, /** @type {GreyPicture} */ (part?.picture), partCopyStatus)));
    partBox.hidden = false;
  }

  /**
   * @param {Shown[]} values
   * @param {ReturnType<typeof assess>} verdict
   */
  function show(values, verdict) {
    if (!result) return;
    text.value = result.layout.text;
    uncertainBox.hidden = !(verdict.empty || verdict.uncertain || verdict.tilted || verdict.incomplete);
    const banner = verdict.empty ? 'empty' : verdict.tilted ? 'tilted' : verdict.uncertain ? 'uncertain' : 'incomplete';
    uncertainText.textContent = uncertainText.dataset[banner] ?? '';
    for (const hint of root.querySelectorAll('[data-js="ocr-hint"]')) {
      if (hint instanceof HTMLElement) hint.hidden = !verdict.hints.includes(/** @type {never} */ (hint.dataset.key));
    }
    foundNone.hidden = values.length > 0 || verdict.empty;
    foundList.replaceChildren(...values.map((value) => foundItem(value, /** @type {GreyPicture} */ (result?.picture), copyStatus)));
    const unsure = result.layout.words.filter((word) => word.unsure).slice(0, MAX_UNSURE_LISTED);
    unsureBox.hidden = unsure.length === 0;
    unsureList.replaceChildren(
      ...unsure.map((word) => {
        const item = /** @type {HTMLElement} */ (unsureTemplate.content.firstElementChild?.cloneNode(true));
        const button = /** @type {HTMLButtonElement} */ (item.querySelector('[data-js="ocr-unsure-word"]'));
        button.textContent = word.text;
        button.addEventListener('click', () => {
          if (!result) return;
          selectedLine = result.layout.lines.findIndex((line) => line.words.includes(word));
          if (text.value === result.layout.text) {
            text.focus();
            text.setSelectionRange(word.start, word.end);
          }
          draw();
        });
        return item;
      }),
    );
    resultBox.hidden = false;
    offerDownload();
    if (verdict.empty) summary.textContent = uncertainText.textContent;
    else fillInto(summary, summary.dataset.template, { n: String(values.length) });
    resultBox.focus();
  }

  /**
   * One found value: its kind, the value (masked when it may be a card's or a personal number), what can be said
   * about it, a Georgian IBAN's bank when it was read and checks out (bankShown), and its place in the picture.
   * @param {Shown} value
   * @param {GreyPicture} picture  The pixels the value was read from, for its crop.
   * @param {HTMLElement} said  The status line of the list it is in, for Copy.
   */
  function foundItem(value, picture, said) {
    const item = /** @type {HTMLElement} */ (foundTemplate.content.firstElementChild?.cloneNode(true));
    /** @param {string} name */
    const element = (name) => /** @type {HTMLElement} */ (item.querySelector(`[data-js="ocr-item-${name}"]`));
    const kind = element('kind');
    kind.textContent = fillText(kind.dataset[value.kind], { n: String(value.value.length) });
    const shown = value.kind === 'iban' || value.kind === 'card' ? groups(value.value) : value.value;
    const valueText = element('value');
    const spoken = element('masked');
    const hidden = masked(value);
    /** Shows the value whole or masked; a masked one is read out as "hidden, ends in …", not as a row of bullets. @param {boolean} whole */
    const showValue = (whole) => {
      valueText.textContent = whole ? shown : maskedText(value);
      if (whole) valueText.removeAttribute('aria-hidden');
      else valueText.setAttribute('aria-hidden', 'true');
      spoken.textContent = whole ? '' : fillText(spoken.dataset.template, { last: value.value.slice(-4) });
    };
    showValue(!hidden);
    const statusText = element('status');
    statusText.textContent = statusText.dataset[value.status] ?? '';
    item.dataset.status = value.status;
    const bank = element('bank');
    bank.hidden = !value.bank;
    if (value.bank) bank.textContent = fillText(bank.dataset.template, { bank: bank.dataset[value.bank.toLowerCase()] ?? value.bank });
    element('unsure').hidden = !value.unsure;
    const crop = /** @type {HTMLCanvasElement} */ (element('crop'));
    if (value.box) drawCrop(crop, picture, value.box);
    // The place in the picture shows the whole number too, so it stays hidden with it.
    crop.hidden = !value.box || hidden;
    const reveal = element('reveal');
    reveal.hidden = !hidden;
    reveal.addEventListener('click', () => {
      const open = reveal.getAttribute('aria-pressed') !== 'true';
      reveal.setAttribute('aria-pressed', String(open));
      showValue(open);
      crop.hidden = !value.box || !open;
    });
    element('copy').addEventListener('click', () => copy(value.value, said));
    return item;
  }

  /** @param {string} value @param {HTMLElement} [said]  Where to say whether it worked. */
  async function copy(value, said = copyStatus) {
    try {
      await navigator.clipboard.writeText(value);
      said.textContent = said.dataset.done ?? '';
    } catch (error) {
      console.warn('[lockwell] Could not write to the clipboard; asking the visitor to copy by hand.', error);
      said.textContent = said.dataset.failed ?? '';
    }
  }

  function followCaret() {
    if (!result || stale) return;
    const line = caretLine(result.layout, text.value, text.selectionStart);
    if (line === selectedLine) return;
    selectedLine = line;
    draw();
  }

  /** @param {PointerEvent} event */
  const pointAt = (event) => {
    const rect = canvas.getBoundingClientRect();
    return { x: clamp((event.clientX - rect.left) / Math.max(1, rect.width)), y: clamp((event.clientY - rect.top) / Math.max(1, rect.height)) };
  };

  // A picture pasted or dropped into one of the text boxes is ignored: it would replace the text being corrected.
  receiveFiles(root, open, { paste: true, notIntoText: true });
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (file) open(file);
  });
  camera.addEventListener('change', () => {
    const file = camera.files?.[0];
    if (file) open(file);
  });
  find('example').addEventListener('click', async () => {
    const lines = [...exampleLines.content.querySelectorAll('p')].map((line) => line.textContent ?? '');
    open(await exampleFile(lines));
  });
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let measuring;
  /** The crop changed: the result is stale and the automatic slope is measured again once the changes stop. */
  const cropChanged = () => {
    changed('whole');
    clearTimeout(measuring);
    measuring = setTimeout(measureSlope, 200);
  };
  /** @param {number} quarter  1 clockwise, 3 anticlockwise. */
  const rotate = (quarter) => {
    turn = (turn + quarter) % 4;
    // Boxes, the slope set by hand and the selected part's reading belong to the old orientation.
    crop = null;
    selection = null;
    byHand = null;
    forgetView();
    changed();
    partRun += 1;
    forgetPart();
    edit(null);
    setBusy(reading);
    measureSlope();
    draw();
  };
  find('rotate-left').addEventListener('click', () => rotate(3));
  find('rotate-right').addEventListener('click', () => rotate(1));
  cropButton.addEventListener('click', () => {
    edit(editing === 'crop' ? null : 'crop');
    if (editing === 'crop' && !crop) {
      crop = { x: 0.1, y: 0.1, w: 0.8, h: 0.8 };
      cropChanged();
    }
    if (editing) canvas.focus();
  });
  uncropButton.addEventListener('click', () => {
    if (!crop) return;
    crop = null;
    if (editing === 'crop') edit(null);
    cropChanged();
  });
  selectButton.addEventListener('click', () => {
    edit(editing === 'select' ? null : 'select');
    if (editing === 'select' && !selection) selection = { x: 0.3, y: 0.4, w: 0.4, h: 0.15 };
    setBusy(reading);
    draw();
    if (editing) canvas.focus();
  });
  /** Removes the selection (button, or Delete on the picture). */
  const unselect = () => {
    if (!selection) return;
    interrupt('part');
    selection = null;
    if (editing === 'select') edit(null);
    setBusy(reading);
    draw();
  };
  unselectButton.addEventListener('click', unselect);
  /** @param {Box} box */
  const setBox = (box) => {
    interrupt(editing === 'crop' ? 'whole' : 'part');
    if (editing === 'crop') crop = box;
    else selection = box;
  };
  canvas.addEventListener('pointerdown', (event) => {
    if (!editing) return;
    drag = { from: pointAt(event) };
    canvas.setPointerCapture?.(event.pointerId);
  });
  canvas.addEventListener('pointermove', (event) => {
    if (!drag) return;
    const box = boxFromDrag(drag.from, pointAt(event));
    if (!box) return;
    setBox(box);
    drawSoon();
  });
  const endDrag = () => {
    if (!drag) return;
    drag = null;
    if (editing === 'crop') cropChanged();
    else {
      setBusy(reading);
      draw();
    }
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  canvas.addEventListener('keydown', (event) => {
    const box = editing === 'crop' ? crop : editing === 'select' ? selection : null;
    if (!box || event.ctrlKey || event.metaKey || event.altKey) return;
    if (editing === 'select' && (event.key === 'Delete' || event.key === 'Backspace')) {
      event.preventDefault();
      unselect();
      return;
    }
    const moves = /** @type {Record<string, [number, number]>} */ ({ ArrowLeft: [-STEP, 0], ArrowRight: [STEP, 0], ArrowUp: [0, -STEP], ArrowDown: [0, STEP] });
    const move = moves[event.key];
    if (!move) return;
    event.preventDefault();
    setBox(event.shiftKey ? resizeBox(box, move[0], move[1]) : moveBox(box, move[0], move[1]));
    if (editing === 'crop') cropChanged();
    else draw();
  });
  angle.min = String(-ANGLE_RANGE);
  angle.max = String(ANGLE_RANGE);
  angle.addEventListener('input', () => {
    byHand = Number(angle.value);
    showAngle();
    changed();
  });
  angle.addEventListener('focus', () => {
    guiding = true;
    draw();
  });
  angle.addEventListener('blur', () => {
    guiding = false;
    draw();
  });
  angleAuto.addEventListener('click', () => {
    if (byHand === null) return;
    byHand = null;
    showAngle();
    changed();
  });
  for (const input of langInputs) input.addEventListener('change', () => changed());
  readButton.addEventListener('click', read);
  partButton.addEventListener('click', readPart);
  cancelButton.addEventListener('click', () => {
    run += 1;
    partRun += 1;
    engine.cancel();
    setBusy(null);
    bar.value = 0;
    tell(status.dataset.cancelled ?? '');
  });
  find('part-copy').addEventListener('click', () => {
    if (partText.value) copy(partText.value, partCopyStatus);
  });
  marks.addEventListener('change', draw);
  for (const type of ['click', 'keyup', 'select', 'focus']) text.addEventListener(type, followCaret);
  find('copy-all').addEventListener('click', () => {
    if (text.value) copy(text.value);
  });
  // A fresh file on each use (mouse or Enter: both click), so it holds the text as corrected.
  download.addEventListener('click', offerDownload);
  find('clear').addEventListener('click', clearAll);
}
