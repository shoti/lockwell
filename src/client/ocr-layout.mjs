// @ts-check
/**
 * @file Words from the engine (Tesseract's TSV) into text: lines and paragraphs, each word's place in the text and in
 * the picture, which words are unsure, and what to suggest when much of a picture is. Pure functions.
 */

/** A word whose confidence (0–100, as Tesseract gives it) is below this is marked as unsure (swept: research log §10). */
export const UNSURE_BELOW = 80;
/**
 * A picture gets help when this share of its words were read with less than UNCERTAIN_WORD, or its mean confidence
 * is below UNCERTAIN_MEAN. Help keeps the stricter word threshold marks had before the sweep (research log §10), so
 * outlining more words does not make more pictures "uncertain".
 */
export const UNCERTAIN_SHARE = 0.3;
export const UNCERTAIN_WORD = 70;
export const UNCERTAIN_MEAN = 60;
/** Words whose median height is below this many pixels are small for the engine. */
export const SMALL_TEXT = 14;
/**
 * Lines of text sloping by this many degrees or more are called out: on the milestone 0 fixture turned by 5° to 9°
 * the engine split and reordered lines, and an owner's phone photo whose lines sloped by 6° to 9° came back empty
 * (docs/research/tool-image-to-text.md §8). Straightening is v2 (plan §1); the MVP says to take the photo straight on.
 */
export const TILT_DEGREES = 4;
/**
 * A reading that the engine was sure of can still leave text out: a table photographed under a shadow read its heading
 * and four codes, with confidence, and nothing else (real set, research log §12). When fewer than MISSED_SHARE of the
 * picture's letter-like marks lie in or beside a word read, the page says that text was missed. On the set, documents
 * and screenshots read whole had 0.53 or more (the owner's photo, with clutter beside the text); the two that missed
 * most of their text had 0.14. At least MISSED_MARKS marks, or there is too little to tell.
 */
export const MISSED_SHARE = 0.3;
export const MISSED_MARKS = 40;
/** Rows of TSV read at most (a huge picture of noise must not hang the page). */
export const MAX_WORDS = 20_000;

/** @typedef {{ left: number, top: number, width: number, height: number }} Rect */
/**
 * @typedef {object} Word
 * @property {string} text
 * @property {number} conf  0–100.
 * @property {Rect} box  In the read picture's pixels.
 * @property {string} para  Block and paragraph, "2.1".
 * @property {string} line  Block, paragraph and line, "2.1.3".
 */
/**
 * @typedef {object} PlacedWord
 * @property {string} text
 * @property {number} conf
 * @property {Rect} box
 * @property {boolean} unsure
 * @property {number} start  Offset in the layout's text.
 * @property {number} end
 */
/** @typedef {{ start: number, end: number, box: Rect, words: PlacedWord[] }} Line */
/** @typedef {{ text: string, lines: Line[], words: PlacedWord[] }} Layout */
/** @typedef {'rotate' | 'straight' | 'crop' | 'part' | 'small' | 'faint' | 'language'} Hint */

/**
 * The words of Tesseract's TSV (level 5 rows), in reading order.
 * @param {string} tsv
 * @returns {Word[]}
 */
export function parseTsv(tsv) {
  /** @type {Word[]} */
  const words = [];
  for (const row of tsv.split('\n')) {
    if (words.length >= MAX_WORDS) break;
    const cells = row.split('\t');
    if (cells[0] !== '5' || cells.length < 12) continue;
    const text = cells.slice(11).join('\t').normalize('NFC').trim();
    if (!text) continue;
    const [left, top, width, height, conf] = cells.slice(6, 11).map(Number);
    if (![left, top, width, height, conf].every(Number.isFinite)) continue;
    words.push({ text, conf: Math.max(0, Math.min(100, conf)), box: { left, top, width, height }, para: cells.slice(2, 4).join('.'), line: cells.slice(2, 5).join('.') });
  }
  return words;
}

/** Block numbers given to each band of a picture read in bands (joinBands): more than one band ever holds. */
const BAND_BLOCKS = 100_000;

/**
 * The words of a picture read in bands (bandCuts in ocr-prep), as one TSV: each band's words moved down by the band's
 * top, its blocks numbered after the bands above, so lines and paragraphs never run from one band into the next; and
 * the mean confidence, weighted by each band's words (a band with no words has no say).
 * @param {{ tsv: string, confidence: number, top: number }[]} bands
 * @returns {{ tsv: string, confidence: number }}
 */
export function joinBands(bands) {
  /** @type {string[]} */
  const rows = [];
  let [sum, words] = [0, 0];
  bands.forEach(({ tsv, confidence, top }, index) => {
    let count = 0;
    for (const row of tsv.split('\n')) {
      const cells = row.split('\t');
      if (cells[0] !== '5' || cells.length < 12) continue;
      cells[2] = String((index + 1) * BAND_BLOCKS + Number(cells[2]));
      cells[7] = String(Number(cells[7]) + top);
      rows.push(cells.join('\t'));
      count += 1;
    }
    sum += confidence * count;
    words += count;
  });
  return { tsv: rows.join('\n'), confidence: words ? sum / words : 0 };
}

/** The smallest rectangle around some rectangles. @param {Rect[]} rects @returns {Rect} */
export function union(rects) {
  const left = Math.min(...rects.map((r) => r.left));
  const top = Math.min(...rects.map((r) => r.top));
  const right = Math.max(...rects.map((r) => r.left + r.width));
  const bottom = Math.max(...rects.map((r) => r.top + r.height));
  return { left, top, width: right - left, height: bottom - top };
}

/**
 * The text: words joined by spaces, lines by a line break, paragraphs by an empty line.
 * @param {Word[]} words
 * @returns {Layout}
 */
export function layout(words) {
  /** @type {Line[]} */
  const lines = [];
  /** @type {PlacedWord[]} */
  const placed = [];
  let text = '';
  /** @type {Word | null} */
  let previous = null;
  for (const word of words) {
    if (previous && previous.line === word.line) text += ' ';
    else if (previous) text += previous.para === word.para ? '\n' : '\n\n';
    if (!previous || previous.line !== word.line) lines.push({ start: text.length, end: text.length, box: word.box, words: [] });
    const line = lines[lines.length - 1];
    const entry = { text: word.text, conf: word.conf, box: word.box, unsure: word.conf < UNSURE_BELOW, start: text.length, end: text.length + word.text.length };
    text += word.text;
    line.words.push(entry);
    line.end = entry.end;
    placed.push(entry);
    previous = word;
  }
  for (const line of lines) line.box = union(line.words.map((word) => word.box));
  return { text, lines, words: placed };
}

/**
 * The line that holds a place in the text (the caret, say), or -1 when there is none.
 * @param {Line[]} lines
 * @param {number} offset
 */
export function lineAt(lines, offset) {
  let found = lines.length ? 0 : -1;
  for (let i = 1; i < lines.length && lines[i].start <= offset; i += 1) found = i;
  return found;
}

/**
 * The words that overlap a stretch of the text.
 * @param {PlacedWord[]} words
 * @param {number} start
 * @param {number} end
 */
export const wordsIn = (words, start, end) => words.filter((word) => word.start < end && word.end > start);

/**
 * How much the lines of text slope, in degrees (the median over lines of two words or more that are at least three
 * word-heights long), from the words' boxes: the slope of a straight line through their centres. Only words read with
 * confidence count: the boxes of misread specks, logos and edges beside a word sit at any height (a car's plate read as
 * "L შ0-300-00 - Ie" was said to slope). Null when no line can tell.
 * @param {Layout} result
 * @returns {number | null}
 */
export function tiltOf(result) {
  /** @type {number[]} */
  const angles = [];
  for (const { words: all } of result.lines) {
    const words = all.filter((word) => !word.unsure);
    if (words.length < 2) continue;
    const points = words.map((word) => ({ x: word.box.left + word.box.width / 2, y: word.box.top + word.box.height / 2 }));
    const heights = words.map((word) => word.box.height).sort((a, b) => a - b);
    const span = Math.max(...points.map((p) => p.x)) - Math.min(...points.map((p) => p.x));
    if (span < 3 * heights[Math.floor(heights.length / 2)]) continue;
    const meanX = points.reduce((sum, p) => sum + p.x, 0) / points.length;
    const meanY = points.reduce((sum, p) => sum + p.y, 0) / points.length;
    const across = points.reduce((sum, p) => sum + (p.x - meanX) ** 2, 0);
    const slope = points.reduce((sum, p) => sum + (p.x - meanX) * (p.y - meanY), 0) / across;
    angles.push(Math.abs((Math.atan(slope) * 180) / Math.PI));
  }
  if (!angles.length) return null;
  angles.sort((a, b) => a - b);
  return Math.round(angles[Math.floor(angles.length / 2)] * 10) / 10;
}

/**
 * A second look (another size or another binarisation) replaces the first reading only when it read at least this
 * many times as many characters with confidence: on the real set a table enlarged read as many words as before but in
 * another order (research log §12).
 */
export const LOOK_GAIN = 1.1;

/** Characters of the words read with confidence (not unsure): how much a reading got. @param {Layout} result */
export const sureChars = (result) => result.words.reduce((sum, word) => sum + (word.unsure ? 0 : [...word.text].length), 0);

/**
 * Whether a second look got clearly more than the first reading (LOOK_GAIN).
 * @param {Layout} first
 * @param {Layout} second
 */
export const better = (first, second) => sureChars(second) > 0 && sureChars(second) >= LOOK_GAIN * sureChars(first);

/** The median height of a reading's word boxes, in its pixels, or 0 when it has no words. @param {Layout} result */
export function wordHeight(result) {
  const heights = result.words.map((word) => word.box.height).sort((a, b) => a - b);
  return heights.length ? heights[heights.length >> 1] : 0;
}

/**
 * The share of letter-like marks that lie in a word's box or beside it (a third of its height around it).
 * @param {PlacedWord[]} words
 * @param {{ x: number, y: number }[]} marks  In the same pixels as the words' boxes.
 */
export function covered(words, marks) {
  if (!marks.length) return 1;
  const boxes = words.map(({ box }) => {
    const margin = box.height / 3;
    return [box.left - margin, box.top - margin, box.left + box.width + margin, box.top + box.height + margin];
  });
  let inside = 0;
  for (const { x, y } of marks) if (boxes.some(([left, top, right, bottom]) => x >= left && x <= right && y >= top && y <= bottom)) inside += 1;
  return inside / marks.length;
}

/**
 * How much of a picture's text is uncertain, and what might help.
 * @param {Layout} result
 * @param {number} meanConfidence  The engine's own mean, 0–100.
 * @param {{ faint: boolean, mixed: boolean, marks?: { x: number, y: number }[] }} picture  faint: little contrast
 *   (ocr-prep); mixed: two languages chosen; marks: the picture's letter-like marks, in the reading's pixels.
 * @returns {{ empty: boolean, unsure: number, uncertain: boolean, tilted: boolean, incomplete: boolean, hints: Hint[] }}
 *   tilted: the lines slope (TILT_DEGREES), which can scramble a result whose words are each read with confidence;
 *   incomplete: much that looks like text was not read (MISSED_SHARE), though what was read is not in doubt.
 */
export function assess(result, meanConfidence, { faint, mixed, marks = [] }) {
  const words = result.words;
  const unsure = words.filter((word) => word.unsure).length;
  const doubtful = words.filter((word) => word.conf < UNCERTAIN_WORD).length;
  const empty = words.length === 0;
  const heights = words.map((word) => word.box.height).sort((a, b) => a - b);
  const small = !empty && heights[Math.floor(heights.length / 2)] < SMALL_TEXT;
  const uncertain = !empty && (doubtful / words.length > UNCERTAIN_SHARE || meanConfidence < UNCERTAIN_MEAN);
  const tilted = (tiltOf(result) ?? 0) >= TILT_DEGREES;
  const incomplete = !empty && !uncertain && marks.length >= MISSED_MARKS && covered(words, marks) < MISSED_SHARE;
  const help = empty || uncertain;
  /** @type {[Hint, boolean][]} */
  const offered = [
    ['rotate', help],
    ['straight', empty || tilted],
    ['crop', help || incomplete],
    // A code, number or plate read on its own as Latin capitals and digits (a plate read whole came back empty).
    ['part', help || incomplete],
    ['small', uncertain && small],
    ['faint', (help || incomplete) && faint],
    ['language', uncertain && mixed],
  ];
  return { empty, unsure, uncertain, tilted, incomplete, hints: offered.filter(([, shown]) => shown).map(([hint]) => hint) };
}
