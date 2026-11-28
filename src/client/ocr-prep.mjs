// @ts-check
/**
 * @file Picture clean-up for image to text, before the engine sees it: working size, grey, light text on dark turned
 * dark on light, and the small crops of numbers that are read a second time. Pure functions on pixel arrays.
 * Chosen on the milestone 0 sample set (docs/research/tool-image-to-text.md): a contrast stretch made results worse
 * (3.3% → 4.1% character errors) and is not done; doubling pictures under 1,000 pixels and inverting dark ones helped.
 */

/** Longer side of the picture the engine reads; larger ones are scaled down (memory and time on phones). */
export const MAX_SIDE = 2400;
/**
 * Long pictures (a side more than this many times the other: receipts, long screenshots) are not shrunk by their
 * longer side: a 760 × 4560 receipt was read at 400 × 2400 and lost every line (review R8). Photos and pictures up to
 * this shape keep the side rule measured on the sample set in milestone 0: on the real photos, an area rule (a few
 * pixels' difference) or bands read worse (research log §11).
 */
export const LONG_RATIO = 2;
/** Pixels a long picture is read with at once: as many as a picture of LONG_RATIO at MAX_SIDE (2400 × 1200). */
export const MAX_AREA = (MAX_SIDE * MAX_SIDE) / LONG_RATIO;
/**
 * A long picture whose letters would shrink below MIN_LETTER pixels is read larger, in up to this many bands one after
 * another (bandCuts), so the engine still holds at most MAX_AREA pixels at a time.
 */
export const MAX_BANDS = 4;
/** Letter height, in pixels, below which the engine reads markedly worse (the small-text hint is at 14 px). */
export const MIN_LETTER = 20;
/**
 * Letters taller than this are shrunk to it: plates and large signs photographed close came back empty at 62 to 145 px
 * and read at this size (real-picture set, research log §12); print and the owner's photo read at 30 to 44 px.
 */
export const MAX_LETTER = 48;
/** Small letters are enlarged at most this many times (a 1× screenshot's 7 px letters need about three). */
export const MAX_UP = 4;
/** Widest working picture: a canvas side every browser draws (bands keep each drawing's height under it too). */
export const MAX_LONG = 8192;
/**
 * Pixels of the small copy that letters are measured on (letterHeight) and bands are cut by (rowInk): capped by area,
 * not by side, so a tall picture's letters stay large enough to measure.
 */
export const MEASURE_AREA = 1_000_000;
/** Pictures whose longer side is under this (small screenshots) are doubled: small text reads better larger. */
export const SMALL_SIDE = 1000;
/** A grey picture whose middle value is below this has a dark background (dark-mode screenshots). */
export const DARK_BELOW = 128;
/** Light and dark ends (1st and 99th percentile) closer than this: a faint picture, worth saying so. */
export const FAINT_RANGE = 96;

/** Whether a picture is long (LONG_RATIO). @param {number} width @param {number} height */
export const isLong = (width, height) => Math.max(width, height) > LONG_RATIO * Math.min(width, height);

/**
 * The size the engine reads a picture at: small pictures doubled; larger ones shrunk to MAX_SIDE on the longer side;
 * a long one (isLong) to MAX_AREA pixels instead, or only as far as its letters stay MIN_LETTER high while MAX_BANDS
 * bands of MAX_AREA hold it (a little under, so rounding never needs one more band); never wider than MAX_LONG. Letters
 * taller than MAX_LETTER are shrunk to it (plates and large signs photographed close came back empty). Small letters are
 * not enlarged here: measured on photos, noise looks like small letters; the page enlarges after a first reading
 * whose words came out small (enlargement).
 * @param {number} width
 * @param {number} height
 * @param {number} [letter]  The letters' height in this picture's pixels (letterHeight), 0 when unknown.
 * @returns {{ width: number, height: number, scale: number }}
 */
export function workingSize(width, height, letter = 0) {
  const side = Math.max(width, height);
  let scale = side > MAX_SIDE ? MAX_SIDE / side : side < SMALL_SIDE ? Math.min(2, MAX_SIDE / side) : 1;
  if (isLong(width, height) && side >= SMALL_SIDE) {
    scale = Math.min(1, Math.sqrt(MAX_AREA / (width * height)));
    if (scale < 1 && letter > 0 && letter * scale < MIN_LETTER) scale = Math.max(scale, Math.min(1, MIN_LETTER / letter, 0.995 * Math.sqrt((MAX_AREA * MAX_BANDS) / (width * height))));
  }
  if (letter * scale > MAX_LETTER) scale = MAX_LETTER / letter;
  scale = Math.min(scale, MAX_LONG / width);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), scale };
}

/** Height, in pixels, of the engine's words (box height, ascenders and descenders included) a second look aims at. */
export const WORD_TARGET = 28;
/** A reading whose words' median box height is under this many pixels is read again, larger (enlargement). */
export const SMALL_WORDS = 20;

/**
 * How many times larger to read a picture again after a first reading at `size`: when the engine's own words came out
 * smaller than SMALL_WORDS (to WORD_TARGET), or when it read nothing and the picture's letter-sized marks are under
 * MIN_LETTER (to MIN_LETTER). 1 when not worth it (less than 1.2 times). Never more than MAX_UP times, nor more pixels
 * than a MAX_SIDE square (a long picture: MAX_BANDS bands of MAX_AREA), nor wider than MAX_LONG. The first reading
 * measures text better than the marks do: on photos, noise looks like small letters.
 * @param {{ width: number, height: number }} size  The working picture as first read.
 * @param {{ wordHeight: number, letter: number, long: boolean }} seen  The median box height of the words read (0:
 *   none) and of letter-sized marks, both in the working picture's pixels; whether the picture is long (isLong).
 */
export function enlargement(size, { wordHeight, letter, long }) {
  const wanted = wordHeight > 0 ? (wordHeight < SMALL_WORDS ? WORD_TARGET / wordHeight : 1) : letter > 0 && letter < MIN_LETTER ? MIN_LETTER / letter : 1;
  const most = long ? MAX_AREA * MAX_BANDS : MAX_SIDE * MAX_SIDE;
  const factor = Math.min(MAX_UP, wanted, Math.sqrt(most / Math.max(1, size.width * size.height)), MAX_LONG / Math.max(1, size.width));
  return factor >= 1.2 ? factor : 1;
}

/**
 * Where to cut a working picture into bands the engine reads one after another, each of at most MAX_AREA pixels: as
 * few bands as that allows, of about equal height, each cut at the emptiest row near its place (a gap between lines,
 * so no line is cut in two).
 * @param {number} width  The working picture's.
 * @param {number} height
 * @param {ArrayLike<number>} profile  Ink per row of a small copy of the same picture (rowInk).
 * @returns {{ top: number, height: number }[]}  One band when the picture fits.
 */
export function bandCuts(width, height, profile) {
  const most = Math.max(1, Math.min(MAX_LONG, Math.floor(MAX_AREA / Math.max(1, width))));
  const ratio = profile.length / Math.max(1, height);
  /** @type {{ top: number, height: number }[]} */
  const bands = [];
  let top = 0;
  for (let left = Math.ceil(height / most); left > 1; left -= 1) {
    const even = (height - top) / left;
    // Search a quarter of a band either side of the even cut, never past the most a band may hold.
    const [from, to] = [top + Math.max(1, even * 0.75), Math.min(top + most, top + even * 1.25)];
    const aim = top + Math.min(even, most);
    let [cut, least] = [Math.round(aim), Infinity];
    for (let row = Math.ceil(from * ratio); row < Math.floor(to * ratio); row += 1) {
      const at = Math.round((row + 0.5) / ratio);
      const better = profile[row] < least || (profile[row] === least && Math.abs(at - aim) < Math.abs(cut - aim));
      if (at > top && at <= top + most && better) [cut, least] = [at, profile[row]];
    }
    bands.push({ top, height: cut - top });
    top = cut;
  }
  bands.push({ top, height: height - top });
  return bands;
}

/**
 * Ink pixels in each row of a grey picture (inkOf), for bandCuts.
 * @param {GreyPicture} picture
 */
export function rowInk(picture) {
  const ink = inkOf(picture);
  const rows = new Uint32Array(picture.height);
  for (let y = 0; y < picture.height; y += 1) for (let x = 0; x < picture.width; x += 1) rows[y] += ink[y * picture.width + x];
  return rows;
}

/**
 * Grey values from RGBA pixels, as if the picture lay on white (a transparent screenshot stays readable).
 * @param {Uint8ClampedArray | Uint8Array} rgba
 * @returns {Uint8Array}
 */
export function toGrey(rgba) {
  const grey = new Uint8Array(rgba.length >> 2);
  for (let i = 0, at = 0; i < grey.length; i += 1, at += 4) {
    const alpha = rgba[at + 3];
    const luma = (rgba[at] * 77 + rgba[at + 1] * 150 + rgba[at + 2] * 29) >> 8;
    grey[i] = alpha === 255 ? luma : Math.round((luma * alpha + 255 * (255 - alpha)) / 255);
  }
  return grey;
}

/**
 * The value below which a share of the pixels lie.
 * @param {Uint8Array} grey
 * @param {number} share  0 to 1.
 */
export function percentile(grey, share) {
  return percentileOf(histogram(grey), grey.length, share);
}

/** How many pixels have each grey value: one indexed pass. @param {Uint8Array} grey */
function histogram(grey) {
  const counts = new Uint32Array(256);
  for (let i = 0; i < grey.length; i += 1) counts[grey[i]] += 1;
  return counts;
}

/** @param {Uint32Array} counts @param {number} total @param {number} share */
function percentileOf(counts, total, share) {
  const wanted = Math.max(1, Math.ceil(total * share));
  let seen = 0;
  for (let value = 0; value < 256; value += 1) {
    seen += counts[value];
    if (seen >= wanted) return value;
  }
  return 255;
}

/**
 * Prepares grey pixels for the engine, in place: inverts a dark background. One histogram serves every percentile
 * (an inverted picture's is the same one mirrored).
 * @param {Uint8Array} grey
 * @returns {{ inverted: boolean, faint: boolean }}  faint: little contrast between light and dark.
 */
export function prepare(grey) {
  if (!grey.length) return { inverted: false, faint: false };
  const counts = histogram(grey);
  const inverted = percentileOf(counts, grey.length, 0.5) < DARK_BELOW;
  if (inverted) {
    for (let i = 0; i < grey.length; i += 1) grey[i] = 255 - grey[i];
    counts.reverse();
  }
  const faint = percentileOf(counts, grey.length, 0.99) - percentileOf(counts, grey.length, 0.01) < FAINT_RANGE;
  return { inverted, faint };
}

/** @typedef {{ width: number, height: number, grey: Uint8Array }} GreyPicture */
/** @typedef {{ left: number, top: number, width: number, height: number }} Rect */

/** Line height, in pixels, that a second reading of a number is scaled up to at least. */
export const REREAD_HEIGHT = 48;

/**
 * A copy of part of a grey picture, with a margin, scaled up so its text is at least REREAD_HEIGHT pixels high:
 * what the second reading of a number gets.
 * @param {GreyPicture} picture
 * @param {Rect} rect  In the picture's pixels.
 * @returns {GreyPicture}
 */
export function cropForReread(picture, rect) {
  const pad = Math.round(rect.height * 0.35);
  const left = Math.max(0, rect.left - pad);
  const top = Math.max(0, rect.top - pad);
  const right = Math.min(picture.width, rect.left + rect.width + pad);
  const bottom = Math.min(picture.height, rect.top + rect.height + pad);
  const width = Math.max(1, right - left);
  const height = Math.max(1, bottom - top);
  const factor = Math.max(1, Math.min(4, Math.ceil(REREAD_HEIGHT / Math.max(1, rect.height))));
  const grey = new Uint8Array(width * factor * height * factor);
  for (let y = 0; y < height * factor; y += 1) {
    const row = (top + Math.floor(y / factor)) * picture.width + left;
    for (let x = 0; x < width * factor; x += 1) grey[y * width * factor + x] = picture.grey[row + Math.floor(x / factor)] ?? 255;
  }
  return { width: width * factor, height: height * factor, grey };
}

/* ---------- A selection read again ---------- */

/**
 * The letter height, in pixels, a selection is drawn at before it is read again: on the sample set, scaling a
 * selection so its letters are about this high read numbers as well as the numbers' own second readings do, and
 * better than drawing it at the working size (research log §10).
 */
export const REGION_LETTER = 32;

/** @param {number[]} values */
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
};

/**
 * The middle height of a picture's letter-sized marks, in its pixels, or 0 when it has none. Marks up to nine tenths of
 * the shorter side count: the letters of a plate or a large sign fill most of its height (the slope's default, a
 * twelfth of the longer side, left them out, so they were never measured).
 * @param {GreyPicture} picture
 */
export function letterHeight(picture) {
  return median(letterMarks(picture).map((mark) => mark.h));
}

/**
 * A picture's letter-sized marks, up to nine tenths of its shorter side high (letterHeight): what the letters' size is
 * measured on, and what tells whether a reading left text out (assess in ocr-layout).
 * @param {GreyPicture} picture
 */
export function letterMarks(picture) {
  const tallest = Math.max(8, Math.round(0.9 * Math.min(picture.width, picture.height)));
  return marksOf(inkOf(picture), picture.width, picture.height, tallest);
}

/**
 * How many lines of text a (level) picture holds: letter-sized marks sorted by height on the page, a new line where
 * the gap is wider than three quarters of a letter; a line needs two marks. A selection of one line is read in the
 * engine's single-line mode, more lines in its single-block mode (measured: research log §10).
 * @param {GreyPicture} picture
 */
export function textLines(picture) {
  const marks = marksOf(inkOf(picture), picture.width, picture.height);
  if (!marks.length) return 0;
  const gap = 0.75 * median(marks.map((mark) => mark.h));
  const ys = marks.map((mark) => mark.y).sort((a, b) => a - b);
  let [lines, inLine] = [0, 1];
  for (let i = 1; i <= ys.length; i += 1) {
    if (i < ys.length && ys[i] - ys[i - 1] <= gap) {
      inLine += 1;
      continue;
    }
    if (inLine >= 2) lines += 1;
    inLine = 1;
  }
  return lines;
}

/* ---------- Straightening (deskew) ---------- */

/** Longer side, in pixels, of the copy the slope is measured on. */
export const SKEW_SIDE = 1000;
/** Slopes searched, in degrees either way: beyond this a picture is better turned by a quarter (rotate buttons). */
export const SKEW_RANGE = 15;
/**
 * Smaller slopes are left alone: the engine straightens them itself (the fixture turned 3° reads; docs/research §8),
 * and on the 21-picture set turning 1.5–2° photos changed little but threw one low-contrast photo's layout (§9).
 */
export const SKEW_MIN = 3;
/**
 * How much better the best slope must explain the text than level does before anything is turned. The fixture at 3°
 * to 15° gains 2.6 to 7.3 and the owner's photo 4.6; a real photo of signs on a building gained 1.4 at a chance slope
 * (research log §10).
 */
export const SKEW_GAIN = 2;
/** Fewest letter-like marks needed to trust a slope. */
export const SKEW_MARKS = 12;

/**
 * A smaller copy, each pixel the mean of a square of the original.
 * @param {GreyPicture} picture
 * @param {number} side  Longest side wanted, at most.
 * @returns {GreyPicture & { factor: number }}
 */
export function shrink(picture, side) {
  const factor = Math.max(1, Math.ceil(Math.max(picture.width, picture.height) / side));
  const width = Math.max(1, Math.floor(picture.width / factor));
  const height = Math.max(1, Math.floor(picture.height / factor));
  const grey = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      for (let dy = 0; dy < factor; dy += 1) {
        const row = (y * factor + dy) * picture.width + x * factor;
        for (let dx = 0; dx < factor; dx += 1) sum += picture.grey[row + dx];
      }
      grey[y * width + x] = Math.round(sum / (factor * factor));
    }
  }
  return { width, height, grey, factor };
}

/**
 * Pixels clearly darker than their surroundings: ink, and the edges of large dark things, but not their insides and
 * not glare. Mean of a square around each pixel through a summed-area table.
 * @param {GreyPicture} picture
 * @returns {Uint8Array}  1 for ink.
 */
export function inkOf({ width, height, grey }) {
  const sums = new Float64Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y += 1) {
    let row = 0;
    for (let x = 0; x < width; x += 1) {
      row += grey[y * width + x];
      sums[(y + 1) * (width + 1) + x + 1] = sums[y * (width + 1) + x + 1] + row;
    }
  }
  const half = Math.max(7, Math.round(Math.min(width, height) / 40));
  const ink = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const [top, bottom] = [Math.max(0, y - half), Math.min(height, y + half + 1)];
    for (let x = 0; x < width; x += 1) {
      const [left, right] = [Math.max(0, x - half), Math.min(width, x + half + 1)];
      const area = (bottom - top) * (right - left);
      const mean = (sums[bottom * (width + 1) + right] - sums[top * (width + 1) + right] - sums[bottom * (width + 1) + left] + sums[top * (width + 1) + left]) / area;
      if (grey[y * width + x] < mean - Math.max(16, mean * 0.12)) ink[y * width + x] = 1;
    }
  }
  return ink;
}

/**
 * Letter-sized marks of ink (4-connected), as their centres and heights: large dark shapes, long edges and specks are
 * left out, so a helmet or a table edge beside the text does not decide the slope.
 * @param {Uint8Array} ink
 * @param {number} width
 * @param {number} height
 * @param {number} [tallest]  The tallest mark kept, in pixels: by default a twelfth of the longer side.
 * @returns {{ x: number, y: number, h: number }[]}
 */
export function marksOf(ink, width, height, tallest = Math.max(8, Math.round(Math.max(width, height) / 12))) {
  const label = new Int32Array(width * height).fill(-1);
  const marks = [];
  const stack = [];
  for (let start = 0; start < ink.length; start += 1) {
    if (!ink[start] || label[start] !== -1) continue;
    let [left, right, top, bottom, count] = [width, 0, height, 0, 0];
    label[start] = start;
    stack.push(start);
    while (stack.length) {
      const at = /** @type {number} */ (stack.pop());
      const [x, y] = [at % width, Math.floor(at / width)];
      count += 1;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
      for (const next of [x > 0 ? at - 1 : -1, x < width - 1 ? at + 1 : -1, y > 0 ? at - width : -1, y < height - 1 ? at + width : -1]) {
        if (next >= 0 && ink[next] && label[next] === -1) {
          label[next] = start;
          stack.push(next);
        }
      }
    }
    const [w, h] = [right - left + 1, bottom - top + 1];
    if (h >= 4 && h <= tallest && w >= 2 && w <= 4 * h && count >= 6 && count / (w * h) >= 0.08) marks.push({ x: (left + right) / 2, y: (top + bottom) / 2, h });
  }
  return marks;
}

/**
 * How well a slope lines the marks up: marks are sorted into bands along that slope, half a letter high, and the
 * squares of the band counts are added (text lines make a few full bands).
 * @param {{ x: number, y: number }[]} marks
 * @param {number} degrees
 * @param {number} band
 */
function lineUp(marks, degrees, band) {
  const slope = Math.tan((degrees * Math.PI) / 180);
  /** @type {Map<number, number>} */
  const bands = new Map();
  for (const mark of marks) {
    const key = Math.round((mark.y - mark.x * slope) / band);
    bands.set(key, (bands.get(key) ?? 0) + 1);
  }
  let score = 0;
  for (const count of bands.values()) score += count * count;
  return score;
}

/**
 * The same, with each mark shared between the two nearest bands by how near it is (no jump when a mark crosses from
 * one band into the next), for the fine search: hard bands make the best slope jump by half a degree on short lines.
 * @param {{ x: number, y: number }[]} marks
 * @param {number} degrees
 * @param {number} band
 */
function lineUpSmooth(marks, degrees, band) {
  const slope = Math.tan((degrees * Math.PI) / 180);
  /** @type {Map<number, number>} */
  const bands = new Map();
  for (const mark of marks) {
    const at = (mark.y - mark.x * slope) / band;
    const below = Math.floor(at);
    const share = at - below;
    bands.set(below, (bands.get(below) ?? 0) + 1 - share);
    bands.set(below + 1, (bands.get(below + 1) ?? 0) + share);
  }
  let score = 0;
  for (const count of bands.values()) score += count * count;
  return score;
}

/**
 * The slope of the lines of text, measured on the pixels (projection of letter-sized marks), before the engine runs:
 * it works where the engine finds no line at all. Positive degrees: lines fall to the right.
 * @param {GreyPicture} picture
 * @returns {{ degrees: number, confident: boolean, marks: number, gain: number, steps: number }}
 *   confident: worth turning (enough marks, a slope of SKEW_MIN or more, inside the search, that lines them up
 *   SKEW_GAIN times better than level). steps: marks handled (once per slope tried), for tests that count operations.
 */
export function estimateSkew(picture) {
  const small = shrink(picture, SKEW_SIDE);
  const marks = marksOf(inkOf(small), small.width, small.height);
  if (marks.length < SKEW_MARKS) return { degrees: 0, confident: false, marks: marks.length, gain: 1, steps: 0 };
  const heights = marks.map((mark) => mark.h).sort((a, b) => a - b);
  const band = Math.max(1.5, heights[Math.floor(heights.length / 2)] / 2);
  let steps = 0;
  /** @param {number} degrees */
  const score = (degrees) => {
    steps += marks.length;
    return lineUp(marks, degrees, band);
  };
  let best = 0;
  let bestScore = score(0);
  const level = bestScore;
  // One degree past the range either way, so a best slope inside it is a peak and one past it is not turned.
  for (let degrees = -SKEW_RANGE - 1; degrees <= SKEW_RANGE + 1; degrees += 0.5) {
    const value = score(degrees);
    if (value > bestScore) [best, bestScore] = [degrees, value];
  }
  const coarse = best;
  let [fine, fineScore] = [coarse, -1];
  for (let degrees = coarse - 0.6; degrees <= coarse + 0.61; degrees += 0.1) {
    steps += marks.length;
    const value = lineUpSmooth(marks, degrees, band / 2);
    if (value > fineScore) [fine, fineScore] = [degrees, value];
  }
  const degrees = Math.round(fine * 10) / 10 || 0;
  const gain = bestScore / level;
  // A best slope at the end of the search is no peak: the text may slope more, or nothing lines up (the slider is for
  // that).
  const inside = Math.abs(coarse) <= SKEW_RANGE;
  return { degrees, confident: inside && Math.abs(degrees) >= SKEW_MIN && gain >= SKEW_GAIN, marks: marks.length, gain: Math.round(gain * 100) / 100, steps };
}

/**
 * Where a picture of `width` × `height` lands when turned so that lines with the given slope become level: the size of
 * the turned picture (large enough to hold all of it) and `back`, which maps a point of the turned picture to the
 * unturned one. The page draws the turned picture with a canvas in one pass; marks found on it are drawn back on the
 * picture the visitor sees through `back`.
 * @param {number} width
 * @param {number} height
 * @param {number} degrees  The slope (estimateSkew).
 */
export function turnGeometry(width, height, degrees) {
  const angle = (degrees * Math.PI) / 180;
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  const turnedWidth = Math.max(1, Math.ceil(Math.abs(width * cos) + Math.abs(height * sin)));
  const turnedHeight = Math.max(1, Math.ceil(Math.abs(width * sin) + Math.abs(height * cos)));
  const [cx, cy, ox, oy] = [width / 2, height / 2, turnedWidth / 2, turnedHeight / 2];
  return {
    width: turnedWidth,
    height: turnedHeight,
    /** @param {number} x @param {number} y */
    back: (x, y) => ({ x: cos * (x - ox) - sin * (y - oy) + cx, y: sin * (x - ox) + cos * (y - oy) + cy }),
  };
}

/**
 * The picture turned by `turnGeometry` on white (bilinear): for tests and tools without a canvas. The page turns the
 * picture while drawing it instead, so it is resampled once (turning drawn pixels again blurred small pictures:
 * docs/research/tool-image-to-text.md §9).
 * @param {GreyPicture} picture
 * @param {number} degrees
 * @returns {GreyPicture}
 */
export function straighten(picture, degrees) {
  const { width, height, back } = turnGeometry(picture.width, picture.height, degrees);
  const grey = new Uint8Array(width * height).fill(255);
  const source = picture.grey;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = back(x + 0.5, y + 0.5);
      const [sx, sy] = [p.x - 0.5, p.y - 0.5];
      const [x0, y0] = [Math.floor(sx), Math.floor(sy)];
      if (x0 < 0 || y0 < 0 || x0 + 1 >= picture.width || y0 + 1 >= picture.height) continue;
      const [fx, fy] = [sx - x0, sy - y0];
      const at = y0 * picture.width + x0;
      const top = source[at] + (source[at + 1] - source[at]) * fx;
      const bottom = source[at + picture.width] + (source[at + picture.width + 1] - source[at + picture.width]) * fx;
      grey[y * width + x] = Math.round(top + (bottom - top) * fy);
    }
  }
  return { width, height, grey };
}
