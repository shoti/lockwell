// @ts-check
/**
 * @file Tests for image to text: the pure modules (ocr-find, ocr-layout, ocr-prep), the link to the worker
 * (ocr-engine) with a stand-in worker, the worker itself running the vendored Tesseract under Node on a synthetic
 * picture, and the vendored files (hashes, models, containment). Page and build checks: ocr-page.test.mjs.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { inflateSync } from 'node:zlib';
import { COUNTS, IDLE_MS, OcrEngine, OcrError, TESSERACT_VERSION, workerUrl } from '../src/client/ocr-engine.mjs';
import { MAX_CANDIDATES, cardSpellings, findValues, groups, ibanChecks, ibanSpellings, judgeCard, judgeIban, luhnChecks, maskCard, numberCandidates, phoneDigits } from '../src/client/ocr-find.mjs';
import { LOOK_GAIN, MAX_WORDS, MISSED_MARKS, TILT_DEGREES, UNSURE_BELOW, assess, better, joinBands, layout, lineAt, parseTsv, sureChars, tiltOf, union, wordHeight, wordsIn } from '../src/client/ocr-layout.mjs';
import { MAX_AREA, MAX_BANDS, MAX_LETTER, MAX_LONG, MAX_SIDE, MAX_UP, MIN_LETTER, REGION_LETTER, REREAD_HEIGHT, SKEW_MIN, SKEW_RANGE, SMALL_SIDE, SMALL_WORDS, WORD_TARGET, bandCuts, cropForReread, enlargement, estimateSkew, letterHeight, percentile, prepare, rowInk, shrink, straighten, textLines, toGrey, turnGeometry, workingSize } from '../src/client/ocr-prep.mjs';
import { ANGLE_RANGE, caretLine, masked, maskedText, orientedSize, regionOf } from '../src/client/tool-ocr.mjs';
import { PICTURE } from './ocr-fixtures.mjs';

const CLIENT = fileURLToPath(new URL('../src/client/', import.meta.url));
const VENDOR = fileURLToPath(new URL('../src/vendor/tesseract/', import.meta.url));
const EXAMPLE_IBAN = 'GE73LW0000000123456789';

describe('ocr-find: checksums', () => {
  it('passes published IBAN examples and ours, and fails every single wrong character', () => {
    for (const iban of ['GB82WEST12345698765432', 'DE89370400440532013000', EXAMPLE_IBAN]) assert.ok(ibanChecks(iban), iban);
    for (let at = 2; at < EXAMPLE_IBAN.length; at += 1) {
      for (const char of '0123456789') {
        if (char === EXAMPLE_IBAN[at] || (at >= 4 && at < 6)) continue;
        const wrong = EXAMPLE_IBAN.slice(0, at) + char + EXAMPLE_IBAN.slice(at + 1);
        assert.equal(ibanChecks(wrong), false, wrong);
      }
    }
    assert.equal(ibanChecks('GE73 LW00 0000 0123 4567 89'), false, 'spaces are removed before checking, not by it');
    assert.equal(ibanChecks('12GE'), false);
  });

  it('passes test card numbers, and fails every single wrong digit', () => {
    for (const card of ['4111111111111111', '5555555555554444', '378282246310005']) assert.ok(luhnChecks(card), card);
    const card = '4111111111111111';
    for (let at = 0; at < card.length; at += 1) {
      for (const char of '0123456789') if (char !== card[at]) assert.equal(luhnChecks(card.slice(0, at) + char + card.slice(at + 1)), false);
    }
    assert.equal(luhnChecks('79927398713'), false, 'too short for a card, whatever its check');
  });
});

describe('ocr-find: readings judged', () => {
  it('says "verified" only for a number that passes exactly as read (a card: in two readings that agree)', () => {
    assert.deepEqual(judgeIban(['GE73 LW00 0000 0123 4567 89']), { kind: 'iban', value: EXAMPLE_IBAN, status: 'verified' });
    assert.deepEqual(judgeCard(['4111 1111 1111 1111', '4111111111111111']), { kind: 'card', value: '4111111111111111', status: 'verified' });
    assert.deepEqual(judgeCard(['4111 1111 1111 1111']), { kind: 'card', value: '4111111111111111', status: 'once' });
  });

  it('repairs look-alikes only where the format allows one kind of character, and labels it', () => {
    assert.deepEqual(judgeIban(['GE73 LWOO 0000 0123 4567 89']), { kind: 'iban', value: EXAMPLE_IBAN, status: 'repaired' }, 'O in the digits');
    assert.deepEqual(judgeIban(['6673 LW00 0000 0123 4567 89']), { kind: 'iban', value: EXAMPLE_IBAN, status: 'repaired' }, 'GE read as digits');
    // The Luhn check passes one wrong number in ten, so a card's repair needs two readings that agree on it (a
    // fragment "B70001360B010" of an IBAN, read in a selection, was "repaired" into a card number this way).
    assert.deepEqual(judgeCard(['4111 1111 1111 111I', '4111 1111 1111 1111']), { kind: 'card', value: '4111111111111111', status: 'verified' });
    assert.deepEqual(judgeCard(['4111 1111 1111 111I', '4111 1111 1111 11I1']), { kind: 'card', value: '4111111111111111', status: 'repaired' });
    assert.equal(judgeCard(['4111 1111 1111 111I'])?.status, 'failed', 'one reading is not enough for a card');
    assert.equal(judgeCard(['B70001360B010']), null, 'no network’s number: no value');
    assert.deepEqual(judgeCard(['4111 1111 1111 1112']), { kind: 'card', value: '4111111111111112', status: 'failed' }, 'a digit for a digit is never guessed');
  });

  it('a second reading that passes as read wins over a first one that needed repair', () => {
    assert.deepEqual(judgeIban(['6673LW00000001234567B9', EXAMPLE_IBAN]), { kind: 'iban', value: EXAMPLE_IBAN, status: 'verified' });
    assert.equal(judgeIban(['garbage', 'GE73LW0000000123456788']).status, 'failed');
  });

  it('refuses a repair when two spellings pass (mod 97 passes by chance one time in 97)', () => {
    // One changed character never passes (the first test) and, with these look-alike sets, neither do two: a clash
    // needs three. T may be 1 or 7; these two readings were found by searching.
    assert.deepEqual(ibanSpellings('GE03LWTT0000012345678T').filter(ibanChecks), ['GE03LW1100000123456787', 'GE03LW7700000123456781']);
    assert.equal(judgeIban(['GE03LWTT0000012345678T']).status, 'failed');
    assert.deepEqual(cardSpellings('4000000000001TTT').filter(luhnChecks), ['4000000000001117', '4000000000001711']);
    assert.equal(judgeCard(['4000000000001TTT', '4000000000001TTT'])?.status, 'failed');
    assert.equal(judgeIban(['GE73LW00000001234567890']).status, 'failed', 'a Georgian IBAN is 22 characters');
  });

  it('never guesses another country, and caps the spellings tried', () => {
    assert.deepEqual(ibanSpellings('1282WEST12345698765432'), [], 'a code read as digits is only taken for GE at GE length');
    assert.ok(ibanSpellings('GE00' + '0'.repeat(18)).length >= 1);
    assert.deepEqual(cardSpellings('TTTTTTTTTTTTTTTT'), [], `more than ${MAX_CANDIDATES} spellings: none is tried`);
    assert.equal(cardSpellings('4111TTTTTTTT1111').length, 256);
  });

  it('groups numbers by four and hides all but the last four digits of a card', () => {
    assert.equal(groups(EXAMPLE_IBAN), 'GE73 LW00 0000 0123 4567 89');
    assert.equal(maskCard('4111111111111111'), '•••• •••• •••• 1111');
    assert.equal(maskCard('378282246310005'), '•••• •••• •••0 005');
    assert.equal(maskCard('4111O11111111111'), '•••• •••• •••• 1111', 'a letter in a failed reading is hidden too');
  });
});

describe('ocr-find: values in text', () => {
  it('finds IBAN and card candidates beside labels in either script, without the labels', () => {
    const text = 'ანგარიშის ნომერი: 6673LW0000000123456789\nCard number 4111 1111 1111 1111\nIBAN GE73 LW00 0000 0123 4567 89.';
    const found = numberCandidates(text);
    assert.deepEqual(found.map((item) => [item.kind, item.read]), [
      ['iban', '6673LW0000000123456789'],
      ['card', '4111 1111 1111 1111'],
      ['iban', 'GE73 LW00 0000 0123 4567'],
    ], 'a word ending in a full stop ends the run');
    for (const item of found) assert.equal(text.slice(item.start, item.end), item.read);
    assert.deepEqual(numberCandidates('2026 წლის 3 დეკემბერი, 15:30\nშეკვეთა 12345'), [], 'dates and short numbers are not candidates');
  });

  it('finds email, web and phone addresses with "plausible format" at most', () => {
    const text = 'მოგვწერეთ: info@example.ge ან „https://example.org/contact“, (www.example.org).\nტელ: +995 555 00 00 00, 555 00 00 00; Fax +44 20 7946 0000\nIBAN GE73LW0000000123456789';
    const values = findValues(text);
    assert.deepEqual(values.map((item) => [item.kind, 'value' in item ? item.value : item.read, 'status' in item ? item.status : 'judge']), [
      ['email', 'info@example.ge', 'format'],
      ['url', 'https://example.org/contact', 'format'],
      ['url', 'www.example.org', 'format'],
      ['phone', '+995 555 00 00 00', 'format'],
      ['phone', '555 00 00 00', 'format'],
      ['phone', '+44 20 7946 0000', 'format'],
      ['iban', 'GE73LW0000000123456789', 'judge'],
    ]);
  });

  it('takes Georgian phone numbers only with the right number of digits', () => {
    assert.equal(phoneDigits('+995 555 00 00 00'), '+995555000000');
    assert.equal(phoneDigits('00995 32 200 00 00'), '+995322000000');
    assert.equal(phoneDigits('+995 555 00 00'), null);
    assert.equal(phoneDigits('555123456'), null, 'nine digits in one block may be any number');
    assert.equal(phoneDigits('12 34 56 78 9'), null);
  });
});

/** A row of Tesseract's TSV for a word. */
const row = (/** @type {number[]} */ ids, /** @type {number[]} */ box, /** @type {number} */ conf, /** @type {string} */ text) => ['5', '1', ...ids.map(String), ...box.map(String), String(conf), text].join('\t');
const TSV = [
  'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
  '1\t1\t0\t0\t0\t0\t0\t0\t800\t600\t-1\t',
  row([1, 1, 1, 1], [10, 10, 100, 20], 96, 'გადახდის'),
  row([1, 1, 1, 2], [120, 10, 90, 20], 91, 'დეტალები'),
  row([1, 1, 2, 1], [10, 40, 60, 20], 55, 'IBAN'),
  row([1, 1, 2, 2], [80, 40, 300, 22], 88, 'GE73LW0000000123456789'),
  row([1, 2, 1, 1], [10, 90, 70, 18], 20, 'ხელო́'),
  row([1, 2, 1, 2], [90, 90, 50, 18], 95, ' '),
].join('\n');

describe('ocr-layout', () => {
  it('reads Tesseract’s word rows: boxes, confidences, text in NFC, empty words skipped', () => {
    const words = parseTsv(TSV);
    assert.equal(words.length, 5);
    assert.deepEqual(words[0], { text: 'გადახდის', conf: 96, box: { left: 10, top: 10, width: 100, height: 20 }, para: '1.1', line: '1.1.1' });
    assert.equal(words[4].text, 'ხელო́'.normalize('NFC'));
  });

  it('joins words with spaces, lines with a line break and paragraphs with an empty line, and knows where each word is', () => {
    const result = layout(parseTsv(TSV));
    assert.equal(result.text, `გადახდის დეტალები\nIBAN GE73LW0000000123456789\n\n${'ხელო́'.normalize('NFC')}`);
    for (const word of result.words) assert.equal(result.text.slice(word.start, word.end), word.text);
    assert.deepEqual(result.lines.map((line) => result.text.slice(line.start, line.end)), ['გადახდის დეტალები', 'IBAN GE73LW0000000123456789', 'ხელო́'.normalize('NFC')]);
    assert.deepEqual(result.lines[1].box, { left: 10, top: 40, width: 370, height: 22 });
    assert.deepEqual(result.words.filter((word) => word.unsure).map((word) => word.conf), [55, 20], `below ${UNSURE_BELOW}`);
    // Swept on the sample set (research log §10): below 80, 69% of marked words were wrong and 53% of wrong words were
    // marked; below 70, 75% and 40%. Higher thresholds mark more right words than wrong ones get added.
    const edge = layout(parseTsv([TSV.split('\n')[0], row([1, 1, 1, 1], [10, 10, 50, 20], 78, 'ორმოცი'), row([1, 1, 1, 2], [70, 10, 50, 20], 82, 'ორმოცდაათი')].join('\n')));
    assert.deepEqual(edge.words.map((word) => [word.conf, word.unsure]), [[78, true], [82, false]]);
    assert.deepEqual(wordsIn(result.words, 20, 30).map((word) => word.text), ['IBAN', 'GE73LW0000000123456789']);
    assert.deepEqual(union([{ left: 5, top: 5, width: 5, height: 5 }, { left: 0, top: 8, width: 2, height: 10 }]), { left: 0, top: 5, width: 10, height: 13 });
  });

  it('finds the line under the caret, including the empty line between paragraphs', () => {
    const result = layout(parseTsv(TSV));
    assert.deepEqual([0, 17, 18, 45, 46, 47, 60].map((at) => lineAt(result.lines, at)), [0, 0, 1, 1, 1, 2, 2]);
    assert.equal(lineAt([], 3), -1);
  });

  it('stops after MAX_WORDS rows', () => {
    const many = Array.from({ length: MAX_WORDS + 50 }, (_, i) => row([1, 1, 1, i], [i, 0, 1, 1], 90, 'a')).join('\n');
    assert.equal(parseTsv(many).length, MAX_WORDS);
  });

  it('measures how much lines of text slope, from the words’ own boxes', () => {
    /** Words along a line that climbs `degrees`, each 100 px wide and 30 px high. @param {number} degrees @param {number} [line] */
    const sloped = (degrees, line = 1) => Array.from({ length: 5 }, (_, i) => row([1, 1, line, i + 1], [i * 120, Math.round(500 + line * 80 - i * 120 * Math.tan((degrees * Math.PI) / 180)), 100, 30], 90, 'word'));
    assert.equal(tiltOf(layout(parseTsv(sloped(0).join('\n')))), 0);
    assert.ok(Math.abs(/** @type {number} */ (tiltOf(layout(parseTsv([...sloped(7, 1), ...sloped(7, 2)].join('\n'))))) - 7) < 0.5);
    assert.equal(tiltOf(layout(parseTsv(row([1, 1, 1, 1], [0, 0, 100, 30], 90, 'alone')))), null, 'one word has no slope');
    // Real set, 2026-11-29: a photo of a car's plate read as "L შ0-300-00 - Ie", boxes of a logo, the plate and specks at
    // different heights, said the lines sloped. Only words read with confidence tell the slope.
    const unsureWords = sloped(9).map((line) => line.replace('\t90\t', '\t40\t'));
    assert.equal(tiltOf(layout(parseTsv(unsureWords.join('\n')))), null, 'unsure words have no say');
    assert.equal(assess(layout(parseTsv(unsureWords.join('\n'))), 40, { faint: false, mixed: false }).tilted, false);
    const result = layout(parseTsv(sloped(6).join('\n')));
    assert.deepEqual(assess(result, 90, { faint: false, mixed: false }), { empty: false, unsure: 0, uncertain: false, tilted: true, incomplete: false, hints: ['straight'] }, `from ${TILT_DEGREES}° the page says so, even when each word is sure`);
  });

  it('suggests what may help only when much of a picture is uncertain', () => {
    const sure = layout(parseTsv(TSV.split('\n').filter((line) => !/\t(55|20)\t/.test(line)).join('\n')));
    assert.deepEqual(assess(sure, 92, { faint: true, mixed: true }), { empty: false, unsure: 0, uncertain: false, tilted: false, incomplete: false, hints: [] });
    const unsure = layout(parseTsv(TSV));
    assert.deepEqual(assess(unsure, 70, { faint: true, mixed: true }), { empty: false, unsure: 2, uncertain: true, tilted: false, incomplete: false, hints: ['rotate', 'crop', 'part', 'faint', 'language'] });
    const small = layout(parseTsv(row([1, 1, 1, 1], [0, 0, 30, 9], 40, 'aa')));
    assert.deepEqual(assess(small, 40, { faint: false, mixed: false }).hints, ['rotate', 'crop', 'part', 'small']);
    assert.deepEqual(assess(layout([]), 0, { faint: false, mixed: true }), { empty: true, unsure: 0, uncertain: false, tilted: false, incomplete: false, hints: ['rotate', 'straight', 'crop', 'part'] }, 'a sloping photo can come back empty: straight on is worth a try');
    // Real set, 2026-11-29: a plate read whole came back empty, and read right as a selected part in Latin capitals and
    // digits (Brave); the page now says so wherever it offers help.
    // Marking is wider than help: words read with 70 to 79 are outlined, but don't make a picture "uncertain" (the
    // owner's photo has two such words of six and reads right).
    const fairly = layout(parseTsv([TSV.split('\n')[0], ...[75, 76, 90, 91, 92, 93].map((conf, i) => row([1, 1, 1, i + 1], [10 + 60 * i, 10, 50, 20], conf, `w${i}`))].join('\n')));
    assert.deepEqual(assess(fairly, 86, { faint: false, mixed: true }), { empty: false, unsure: 2, uncertain: false, tilted: false, incomplete: false, hints: [] });
  });

  it('says when letter-like marks lie mostly outside the words read: text was missed (real set: a table under a shadow)', () => {
    // Words along the top line only; marks of letters on that line and on four lines below it that were not read.
    const top = layout(parseTsv(Array.from({ length: 5 }, (_, i) => row([1, 1, 1, i + 1], [10 + 90 * i, 10, 80, 24], 93, `w${i}`)).join('\n')));
    /** @param {number} lines */
    const marks = (lines) => Array.from({ length: lines * 20 }, (_, i) => ({ x: 15 + (i % 20) * 22, y: 22 + Math.floor(i / 20) * 40, h: 16 }));
    const missed = assess(top, 93, { faint: false, mixed: true, marks: marks(5) });
    assert.equal(missed.incomplete, true, 'a fifth of the marks read');
    assert.deepEqual(missed.hints, ['crop', 'part']);
    assert.equal(assess(top, 93, { faint: true, mixed: true, marks: marks(5) }).hints.includes('faint'), true);
    assert.equal(assess(top, 93, { faint: false, mixed: true, marks: marks(1) }).incomplete, false, 'the marks of the words read');
    assert.equal(assess(top, 93, { faint: false, mixed: true, marks: marks(5).slice(0, MISSED_MARKS - 1) }).incomplete, false, 'too few marks to tell');
    assert.equal(assess(layout([]), 0, { faint: false, mixed: true, marks: marks(5) }).incomplete, false, 'empty says so itself');
    assert.equal(assess(top, 93, { faint: false, mixed: true }).incomplete, false, 'no marks given: nothing to say');
  });

  it('weighs a second look by the characters read with confidence, and keeps it only when it got clearly more', () => {
    const words = (/** @type {[string, number, number][]} */ list) => layout(parseTsv(list.map(([text, conf, height], i) => row([1, 1, 1, i + 1], [10 + 80 * i, 10, 70, height], conf, text)).join('\n')));
    const first = words([['ტექსტი', 92, 18], ['xq', 40, 15], ['IBAN', 90, 20]]);
    assert.equal(sureChars(first), 10, 'unsure words count for nothing');
    assert.equal(wordHeight(first), 18);
    assert.equal(wordHeight(layout([])), 0);
    assert.equal(better(first, words([['ტექსტი', 92, 30], ['ამოცნობა', 91, 30]])), true);
    // The real set's table, enlarged: the same words in another order (745 and 746 characters). Not worth replacing.
    assert.equal(better(first, words([['IBAN', 90, 30], ['ტექსტი', 92, 30], ['zz', 50, 30]])), false, 'as much is not more');
    assert.equal(better(first, words([['IBAN', 90, 30], ['ტექსტი', 92, 30], ['x', 95, 30]])), true, `${LOOK_GAIN} times as much is enough`);
    assert.equal(better(layout([]), words([['a', 85, 20]])), true, 'something beats nothing');
    assert.equal(better(layout([]), layout([])), false);
  });
});

describe('ocr-prep', () => {
  it('reads at most MAX_SIDE pixels on the longer side of a photo and doubles small pictures', () => {
    assert.deepEqual(workingSize(4032, 3024), { width: MAX_SIDE, height: 1800, scale: MAX_SIDE / 4032 });
    assert.deepEqual(workingSize(4800, 2400), { width: MAX_SIDE, height: 1200, scale: 0.5 }, 'up to twice as long as wide: the side rule');
    assert.deepEqual(workingSize(800, 300), { width: 1600, height: 600, scale: 2 });
    assert.deepEqual(workingSize(SMALL_SIDE, 500), { width: SMALL_SIDE, height: 500, scale: 1 });
    assert.ok(workingSize(999, 10).width <= MAX_SIDE);
  });

  it('shrinks a tall screenshot or receipt by its area, not its height, and keeps letters readable in bands (R8)', () => {
    // Before: 2400 / longest side, so a 760 × 4560 receipt was read at 400 × 2400 and lost every line.
    const receipt = workingSize(760, 4560);
    assert.ok(receipt.scale > 0.75 && Math.abs(receipt.width * receipt.height - MAX_AREA) / MAX_AREA < 0.01, JSON.stringify(receipt));
    assert.deepEqual(workingSize(760, 4560, MIN_LETTER), { width: 760, height: 4560, scale: 1 }, 'letters of MIN_LETTER are not shrunk: read in bands');
    assert.ok(Math.abs(workingSize(760, 4560, 30).scale - receipt.scale) < 1e-9, 'larger letters can shrink to the area');
    const tall = workingSize(760, 13680);
    assert.ok(Math.abs(tall.width * tall.height - MAX_AREA) / MAX_AREA < 0.01, 'by area, letters unknown');
    // Letters 30 px high would shrink to 19.4: read larger, in bands, within MAX_BANDS × MAX_AREA.
    const kept = workingSize(760, 13680, 30);
    assert.ok(kept.scale * 30 >= MIN_LETTER && kept.width * kept.height <= MAX_AREA * MAX_BANDS, JSON.stringify(kept));
    const huge = workingSize(1170, 60000, 30);
    assert.ok(huge.width * huge.height <= MAX_AREA * MAX_BANDS, 'the bands have a limit: then letters shrink');
    assert.ok(workingSize(40000, 600).width <= MAX_LONG, 'never wider than a canvas can be');
  });

  it('cuts a tall working picture into bands at empty rows, none larger than MAX_AREA (R8)', () => {
    assert.deepEqual(bandCuts(760, 3700, new Uint32Array(370)), [{ top: 0, height: 3700 }], 'fits: one band');
    // Lines of ink 30 rows high every 60 rows: cuts must fall in the gaps.
    const height = 14000;
    const profile = new Uint32Array(height / 10).map((_, row) => ((row * 10) % 60 < 30 ? 50 : 0));
    const bands = bandCuts(760, height, profile);
    assert.ok(bands.length === Math.ceil((760 * height) / MAX_AREA), JSON.stringify(bands));
    assert.equal(bands.reduce((sum, band) => sum + band.height, 0), height);
    for (const [i, band] of bands.entries()) {
      assert.ok(band.height * 760 <= MAX_AREA, `band ${i}: ${band.height} rows`);
      if (i) assert.ok(band.top % 60 >= 30, `cut at ${band.top}, inside a gap`);
    }
  });

  it('joins words read in bands into one reading: moved down, and never one line across two bands', () => {
    const band = (/** @type {number} */ top, /** @type {string} */ word, /** @type {number} */ conf) => ({ tsv: row([1, 1, 1, 1], [10, 5, 50, 20], conf, word), confidence: conf, top });
    const joined = joinBands([band(0, 'ერთი', 90), band(3000, 'two', 70), { tsv: '', confidence: 0, top: 6000 }]);
    const words = parseTsv(joined.tsv);
    assert.deepEqual(words.map((word) => [word.text, word.box.top]), [['ერთი', 5], ['two', 3005]]);
    assert.equal(layout(words).text, 'ერთი\n\ntwo', 'a paragraph break between bands');
    assert.equal(joined.confidence, 80, 'a band without words has no say');
  });

  it('makes grey from colour as if on white', () => {
    assert.deepEqual([...toGrey(new Uint8Array([255, 255, 255, 255, 0, 0, 0, 255, 255, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 128]))], [255, 0, 76, 255, 127]);
  });

  it('inverts dark pictures (dark-mode screenshots) and says when one is faint', () => {
    const dark = new Uint8Array(100).fill(30);
    dark.fill(220, 0, 10);
    assert.deepEqual(prepare(dark), { inverted: true, faint: false });
    assert.equal(dark[50], 225);
    const faint = new Uint8Array(100).fill(200);
    faint.fill(150, 0, 20);
    assert.deepEqual(prepare(faint), { inverted: false, faint: true });
    assert.equal(percentile(new Uint8Array([1, 2, 3, 4]), 0.5), 2);
    // A dark, faint picture: the contrast is measured after inverting, from the same histogram mirrored.
    const darkFaint = new Uint8Array(100).fill(40);
    darkFaint.fill(90, 0, 20);
    assert.deepEqual(prepare(darkFaint), { inverted: true, faint: true });
    assert.deepEqual(prepare(new Uint8Array(0)), { inverted: false, faint: false });
  });

  it('crops a number with a margin and enlarges it for the second reading, inside the picture', () => {
    const picture = { width: 100, height: 50, grey: new Uint8Array(5000).map((_, i) => i % 256) };
    const crop = cropForReread(picture, { left: 10, top: 20, width: 40, height: 12 });
    assert.ok(crop.height >= REREAD_HEIGHT);
    assert.equal(crop.grey.length, crop.width * crop.height);
    assert.equal(crop.grey[0], picture.grey[16 * 100 + 6], 'top-left of the margin');
    const edge = cropForReread(picture, { left: 90, top: 45, width: 10, height: 5 });
    assert.ok(edge.grey.every((value) => value !== undefined));
  });
});

/** The synthetic fixture as grey pixels. */
const fixture = () => ({ width: PICTURE.width, height: PICTURE.height, grey: new Uint8Array(inflateSync(Buffer.from(PICTURE.deflated, 'base64'))) });

/**
 * A photo-like scene: the fixture with its lines sloping `degrees` (positive: falling to the right), on a white page,
 * optionally with clutter beside it like the owner's photo (a large dark disc, a thick bar at another angle, glare).
 * @param {number} degrees
 * @param {{ clutter?: boolean }} [options]
 */
function scene(degrees, { clutter = false } = {}) {
  const text = straighten(fixture(), -degrees);
  const [width, height] = [text.width + 500, text.height + 500];
  const grey = new Uint8Array(width * height).fill(250);
  for (let y = 0; y < text.height; y += 1) grey.set(text.grey.subarray(y * text.width, (y + 1) * text.width), (y + 250) * width + 250);
  if (clutter) {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        if ((x - 120) ** 2 + (y - 120) ** 2 < 110 ** 2) grey[y * width + x] = 25; // a dark disc
        if (Math.abs(y - (height - 60) + (x - width / 2) * 0.6) < 18 && x > width / 2) grey[y * width + x] = 40; // a bar
        if ((x - width + 160) ** 2 + (y - 140) ** 2 < 90 ** 2) grey[y * width + x] = 255; // glare
      }
    }
  }
  return { width, height, grey };
}

describe('ocr-prep: straightening', () => {
  it('measures the slope of lines from the pixels, either way, and leaves level text alone', () => {
    assert.equal(estimateSkew(scene(0)).confident, false, 'a straight picture is never turned');
    for (const degrees of [-12, -7, -4, 4, 7, 12, 15]) {
      const found = estimateSkew(scene(degrees));
      assert.ok(found.confident, `${degrees}°: ${JSON.stringify(found)}`);
      assert.ok(Math.abs(found.degrees - degrees) <= 0.3, `${degrees}° measured as ${found.degrees}°`);
    }
    for (const degrees of [0.5, -2]) {
      const found = estimateSkew(scene(degrees));
      assert.ok(Math.abs(found.degrees - degrees) <= 0.3 && !found.confident, `${degrees}°: measured, but below SKEW_MIN it is left to the engine`);
    }
  });

  it('is not misled by a dark disc, a bar at another angle and glare beside the text', () => {
    const found = estimateSkew(scene(8, { clutter: true }));
    assert.ok(found.confident && Math.abs(found.degrees - 8) <= 0.3, JSON.stringify(found));
    assert.equal(estimateSkew(scene(0, { clutter: true })).confident, false);
  });

  it('does not turn a picture whose best slope is the edge of the search, or whose marks line up only a little', () => {
    // Beyond ±SKEW_RANGE the best slope sits at the edge of the search: not a peak, so the slider is for that.
    assert.equal(estimateSkew(scene(20)).confident, false, '20°');
    assert.equal(estimateSkew(scene(-25)).confident, false, '-25°');
    // Letter-sized blots scattered without lines (a wall, a textured stone): a slope that lines a few of them up a
    // little better than level is chance (a real photo of signs was turned 14.7° this way: research log §10).
    let seed = 7;
    const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const [width, height] = [900, 700];
    const grey = new Uint8Array(width * height).fill(235);
    for (let i = 0; i < 400; i += 1) {
      const [x, y, w, h] = [Math.floor(random() * (width - 20)), Math.floor(random() * (height - 20)), 5 + Math.floor(random() * 8), 8 + Math.floor(random() * 8)];
      for (let dy = 0; dy < h; dy += 1) grey.fill(40, (y + dy) * width + x, (y + dy) * width + x + w);
    }
    const scattered = estimateSkew({ width, height, grey });
    assert.equal(scattered.confident, false, JSON.stringify(scattered));
  });

  it('does not guess on a picture with almost no text', () => {
    const blank = { width: 900, height: 600, grey: new Uint8Array(900 * 600).fill(240) };
    for (const [x, y] of [[100, 100], [400, 300], [700, 500]]) for (let dy = 0; dy < 8; dy += 1) blank.grey.fill(30, (y + dy) * 900 + x, (y + dy) * 900 + x + 8);
    assert.deepEqual(estimateSkew(blank), { degrees: 0, confident: false, marks: 3, gain: 1, steps: 0 });
  });

  it('costs one pass over the picture and a few dozen passes over the marks', () => {
    const found = estimateSkew(scene(7));
    assert.equal(found.steps, found.marks * (1 + ((2 * (SKEW_RANGE + 1)) / 0.5 + 1) + 13), 'level, the coarse slopes every half degree to a degree past the range, then 13 fine ones');
    assert.ok(found.marks < 200);
  });

  it('maps points of the turned picture back onto the picture the visitor sees', () => {
    const turn = turnGeometry(400, 200, 10);
    assert.ok(turn.width > 400 && turn.height > 200);
    const centre = turn.back(turn.width / 2, turn.height / 2);
    assert.ok(Math.abs(centre.x - 200) < 1e-9 && Math.abs(centre.y - 100) < 1e-9);
    // A level line in the turned picture is a line falling 10° to the right in the original.
    const [a, b] = [turn.back(100, 50), turn.back(300, 50)];
    assert.ok(Math.abs((Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI - 10) < 1e-9);
    assert.deepEqual(turnGeometry(400, 200, 0).width, 400);
  });
});

describe('tool-ocr: turning, cropping and the caret', () => {
  it('turns sizes by quarter turns and finds the crop in pixels', () => {
    assert.deepEqual(orientedSize(400, 300, 1), { width: 300, height: 400 });
    assert.deepEqual(orientedSize(400, 300, 2), { width: 400, height: 300 });
    assert.deepEqual(regionOf({ width: 400, height: 300 }, null), { left: 0, top: 0, width: 400, height: 300 });
    assert.deepEqual(regionOf({ width: 400, height: 300 }, { x: 0.25, y: 0.5, w: 0.5, h: 0.25 }), { left: 100, top: 150, width: 200, height: 75 });
  });

  it('masks card numbers, personal numbers and any 11-digit number until asked, and nothing else', () => {
    const value = (/** @type {import('../src/client/ocr-find.mjs').Kind} */ kind, /** @type {string} */ text) => ({ kind, value: text, status: /** @type {const} */ ('format'), start: 0, end: text.length });
    assert.equal(masked(value('card', '4111111111111111')), true);
    assert.equal(maskedText(value('card', '4111111111111111')), '•••• •••• •••• 1111');
    assert.equal(masked(value('personal', '11111111111')), true);
    assert.equal(maskedText(value('personal', '11111111111')), '•••••••1111');
    assert.equal(masked(value('digits', '11111111111')), true, 'it may be a personal number');
    assert.equal(masked(value('digits', '9876543210987654')), true, 'it may be a card read with a wrong first digit');
    for (const [kind, text] of /** @type {const} */ ([['digits', '400000000'], ['digits', '123456789012'], ['company', '400000000'], ['iban', 'GE29TB0000000000000000'], ['date', '25.12.2025']])) assert.equal(masked(value(kind, text)), false, kind);
    assert.ok(ANGLE_RANGE > 15, 'the slider reaches beyond the automatic range');
  });

  it('follows the caret to a line before and after the text is edited', () => {
    const result = layout(parseTsv(TSV));
    assert.equal(caretLine(result, result.text, 20), 1);
    const edited = `ახალი სტრიქონი\n${result.text}`;
    assert.equal(caretLine(result, edited, edited.indexOf('IBAN') + 2), 2);
    assert.equal(caretLine(result, edited, edited.length), 2, 'never past the last line');
  });
});

/** A worker stand-in: records what the engine sends and answers when told to. */
class StubWorker {
  constructor() {
    /** @type {{ message: Record<string, unknown>, transfer: unknown[] }[]} */
    this.sent = [];
    this.ended = false;
    /** @type {((event: { data: import('../src/client/ocr-engine.mjs').Reply }) => void) | null} */
    this.onmessage = null;
    /** @type {((event: { message?: string }) => void) | null} */
    this.onerror = null;
  }

  /** @param {Record<string, unknown>} message @param {unknown[]} transfer */
  postMessage(message, transfer) {
    this.sent.push({ message, transfer });
  }

  terminate() {
    this.ended = true;
  }

  /** @param {import('../src/client/ocr-engine.mjs').Reply} data */
  answer(data) {
    this.onmessage?.({ data });
  }
}

/** @returns {{ width: number, height: number, grey: Uint8Array }} */
const tiny = () => ({ width: 2, height: 1, grey: new Uint8Array([0, 255]) });

describe('ocr-engine: one worker, one request at a time', () => {
  /** @param {number} [idleMs] */
  function engine(idleMs = IDLE_MS) {
    /** @type {StubWorker[]} */
    const workers = [];
    /** @type {[string, number, number][]} */
    const progress = [];
    const ocr = new OcrEngine({
      idleMs,
      onProgress: (stage, done, total) => progress.push([stage, done, total]),
      createWorker: () => {
        const worker = new StubWorker();
        workers.push(worker);
        return /** @type {import('../src/client/ocr-engine.mjs').WorkerLike} */ (/** @type {unknown} */ (worker));
      },
    });
    return { ocr, workers, progress };
  }

  it('moves the pixels to the worker, passes on progress and returns the words', async () => {
    const { ocr, workers, progress } = engine();
    const picture = tiny();
    const reading = ocr.read(picture, 'kat+eng');
    const [{ message, transfer }] = workers[0].sent;
    assert.deepEqual({ ...message, grey: undefined }, { type: 'read', id: 1, langs: 'kat+eng', width: 2, height: 1, grey: undefined });
    assert.deepEqual(transfer, [picture.grey.buffer], 'moved, not copied');
    workers[0].answer({ type: 'progress', id: 1, stage: 'model', done: 2, total: 13 });
    workers[0].answer({ type: 'read', id: 1, tsv: 'x', confidence: 80 });
    assert.deepEqual(await reading, { tsv: 'x', confidence: 80 });
    assert.deepEqual(progress, [['model', 2, 13]]);
    assert.equal(ocr.running, true, 'kept for the next picture');
    ocr.cancel();
  });

  it('passes a region’s reading mode on to the worker: characters and segmentation', async () => {
    const { ocr, workers } = engine();
    const reading = ocr.read(tiny(), 'kat', 'line');
    assert.equal(workers[0].sent[0].message.psm, 'line');
    workers[0].answer({ type: 'read', id: 1, tsv: 'x', confidence: 80 });
    await reading;
    const again = ocr.reread(tiny(), { chars: 'digits', psm: 'block' });
    assert.deepEqual({ ...workers[0].sent[1].message, grey: undefined }, { type: 'reread', id: 2, chars: 'digits', psm: 'block', width: 2, height: 1, grey: undefined });
    workers[0].answer({ type: 'reread', id: 2, text: '12', tsv: 't', confidence: 90 });
    assert.deepEqual(await again, { text: '12', tsv: 't', confidence: 90 });
    const plain = ocr.reread(tiny());
    assert.deepEqual([workers[0].sent[2].message.chars, workers[0].sent[2].message.psm], ['latin', 'line'], 'a number’s second reading, as before');
    workers[0].answer({ type: 'reread', id: 3, text: 'A', tsv: '', confidence: 90 });
    await plain;
    const local = ocr.read(tiny(), 'kat+eng', undefined, 'sauvola');
    assert.deepEqual([workers[0].sent[3].message.threshold, 'psm' in workers[0].sent[3].message], ['sauvola', false], 'a second look with local binarisation');
    workers[0].answer({ type: 'read', id: 4, tsv: 'y', confidence: 70 });
    await local;
    ocr.cancel();
  });

  it('refuses a second request while one runs, and a cancel ends the worker; the next read starts a new one', async () => {
    const { ocr, workers } = engine();
    const started = COUNTS.started;
    const first = ocr.read(tiny(), 'kat');
    await assert.rejects(ocr.reread(tiny()), /One request at a time/);
    ocr.cancel();
    await assert.rejects(first, (error) => error instanceof OcrError && error.reason === 'cancelled');
    assert.equal(workers[0].ended, true);
    const second = ocr.reread(tiny());
    assert.equal(COUNTS.started, started + 2);
    workers[0].answer({ type: 'reread', id: 1, text: 'late', tsv: '', confidence: 1 });
    workers[1].answer({ type: 'reread', id: 2, text: 'GE73', tsv: '', confidence: 90 });
    assert.deepEqual(await second, { text: 'GE73', tsv: '', confidence: 90 }, 'a late answer of the ended worker is ignored');
    ocr.cancel();
  });

  it('a failure in the worker ends it, so the next read starts clean', async () => {
    const { ocr, workers } = engine();
    const failing = ocr.read(tiny(), 'kat');
    workers[0].answer({ type: 'error', id: 1, detail: 'Aborted(OOM)' });
    await assert.rejects(failing, (error) => error instanceof OcrError && error.reason === 'engine' && /OOM/.test(error.message));
    assert.equal(workers[0].ended, true);
    const dying = ocr.read(tiny(), 'kat');
    workers[1].onerror?.({ message: 'script error' });
    await assert.rejects(dying, /script error/);
    assert.equal(ocr.running, false);
  });

  it('ends an idle worker to give its memory back', async () => {
    const { ocr, workers } = engine(5);
    const reading = ocr.read(tiny(), 'eng');
    workers[0].answer({ type: 'read', id: 1, tsv: '', confidence: 0 });
    await reading;
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(workers[0].ended, true);
    assert.equal(ocr.running, false);
  });

  it('starts the worker next to itself with its own version, never another address', () => {
    assert.equal(workerUrl('https://example.org/assets/js/ocr-engine.mjs?v=0123456789'), 'https://example.org/assets/js/ocr-worker.js?v=0123456789');
    const source = readFileSync(join(CLIENT, 'ocr-engine.mjs'), 'utf8');
    assert.match(source, /if \(wanted !== url\) throw new TypeError/, 'the Trusted Types policy allows only that URL');
  });
});

/**
 * Runs ocr-worker.js as a browser would, in its own context, with importScripts reading the vendored files.
 * @returns {{ post: (message: Record<string, unknown>) => void, replies: Record<string, unknown>[], policy: { createScriptURL: (url: string) => string } | null, loaded: string[] }}
 */
function startWorker() {
  /** @type {Record<string, unknown>[]} */
  const replies = [];
  /** @type {string[]} */
  const loaded = [];
  /** @type {{ createScriptURL: (url: string) => string } | null} */
  let policy = null;
  const base = 'https://example.org/assets/vendor/tesseract-6.1.2/';
  /** @type {Record<string, unknown>} */
  const scope = {
    location: { href: 'https://example.org/assets/js/ocr-worker.js?v=0123456789' },
    postMessage: (/** @type {Record<string, unknown>} */ message) => replies.push(message),
    trustedTypes: { createPolicy: (/** @type {string} */ _name, /** @type {{ createScriptURL: (url: string) => string }} */ rules) => (policy = rules) },
    importScripts: (/** @type {string} */ url) => {
      assert.ok(url.startsWith(base), url);
      loaded.push(url.slice(base.length));
      vm.runInContext(readFileSync(join(VENDOR, url.slice(base.length)), 'utf8'), context);
    },
    WebAssembly,
    atob,
    URL,
    TextDecoder,
    console,
    setTimeout,
    clearTimeout,
    performance,
  };
  scope.self = scope;
  const context = vm.createContext(scope);
  vm.runInContext(readFileSync(join(CLIENT, 'ocr-worker.js'), 'utf8'), context);
  const post = (/** @type {Record<string, unknown>} */ message) => /** @type {(event: { data: unknown }) => void} */ (scope.onmessage)({ data: message });
  return { post, replies, policy, loaded };
}

/** @param {Record<string, unknown>[]} replies @param {string} type */
async function reply(replies, type) {
  for (let i = 0; i < 6000; i += 1) {
    const found = replies.find((message) => message.type === type || message.type === 'error');
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`No ${type} reply`);
}

describe('ocr-worker with the vendored engine (Node runs the same wasm)', () => {
  it('allows only scripts of the vendored folder', () => {
    const { policy } = startWorker();
    assert.ok(policy);
    assert.equal(policy.createScriptURL('https://example.org/assets/vendor/tesseract-6.1.2/models/kat-557abb6f.0.js'), 'https://example.org/assets/vendor/tesseract-6.1.2/models/kat-557abb6f.0.js');
    for (const url of ['https://example.org/assets/js/main.mjs', 'https://evil.example/assets/vendor/tesseract-6.1.2/x.js', 'https://example.org/assets/vendor/tesseract-6.1.2/../js/x.js', 'https://example.org/assets/vendor/tesseract-6.1.2/a/b/c.js']) {
      assert.throws(() => policy?.createScriptURL(url), /Refused/, url);
    }
  });

  it('reads a synthetic picture of Georgian and an IBAN, and reads the IBAN again for its check', { timeout: 120_000 }, async () => {
    const { post, replies, loaded } = startWorker();
    const grey = new Uint8Array(inflateSync(Buffer.from(PICTURE.deflated, 'base64')));
    post({ type: 'read', id: 7, langs: 'kat+eng', width: PICTURE.width, height: PICTURE.height, grey });
    const read = await reply(replies, 'read');
    assert.equal(read.type, 'read', String(read.detail));
    assert.deepEqual(loaded.filter((file) => file.startsWith('tesseract-core')).length, 1, 'one engine build');
    assert.equal(loaded.filter((file) => file.startsWith('models/')).length, 13, 'every part of both models');
    const stages = new Set(replies.filter((message) => message.type === 'progress').map((message) => message.stage));
    assert.deepEqual([...stages].sort(), ['engine', 'model', 'reading']);
    const result = layout(parseTsv(String(read.tsv)));
    const lines = result.lines.map((line) => result.text.slice(line.start, line.end));
    assert.equal(lines.length, 2);
    assert.equal(lines[0], PICTURE.lines[0], 'the Georgian line, letter for letter');
    assert.match(lines[1], /^IBAN GE73 LW[0O]{2} 0000 0123 4567 89$/, 'the first reading may take a 0 for an O');
    const candidate = findValues(result.text).find((item) => item.kind === 'iban');
    assert.ok(candidate && !('status' in candidate));
    const box = union(wordsIn(result.words, candidate.start, candidate.end).map((word) => word.box));
    post({ type: 'reread', id: 8, ...cropForReread({ width: PICTURE.width, height: PICTURE.height, grey }, box) });
    const again = await reply(replies, 'reread');
    assert.equal(again.type, 'reread', String(again.detail));
    assert.match(String(again.text), /^[A-Z0-9]+$/, 'capitals and digits only');
    assert.equal(replies.filter((message) => message.type === 'progress' && message.id === 8 && message.stage === 'reading').length, 0, 'a second reading sends no reading progress (the bar would jump back)');
    // Either reading may take a 0 for an O; the value still comes out right, and is called verified only when one
    // reading passed exactly as read.
    const judged = judgeIban([candidate.read, String(again.text)]);
    assert.equal(judged.value, EXAMPLE_IBAN);
    assert.equal(judged.status, [candidate.read, String(again.text)].some((read) => read.replace(/ /g, '') === EXAMPLE_IBAN) ? 'verified' : 'repaired');
  });
});

/**
 * The picture turned by `degrees` (clockwise is negative here) about its centre on a white margin: a photo taken at an
 * angle, as in the owner's test photo of 2026-11-28, made from our own synthetic fixture.
 * @param {{ width: number, height: number, grey: Uint8Array }} picture
 * @param {number} degrees
 * @param {number} pad
 */
function tilted(picture, degrees, pad) {
  const [width, height] = [picture.width + 2 * pad, picture.height + 2 * pad];
  const [cos, sin] = [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180)];
  const grey = new Uint8Array(width * height).fill(255);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [dx, dy] = [x - width / 2, y - height / 2];
      const sx = Math.round(cos * dx + sin * dy + picture.width / 2);
      const sy = Math.round(-sin * dx + cos * dy + picture.height / 2);
      if (sx >= 0 && sy >= 0 && sx < picture.width && sy < picture.height) grey[y * width + x] = picture.grey[sy * picture.width + sx];
    }
  }
  return { width, height, grey };
}

describe('ocr-worker on a tall picture read in bands (R8)', () => {
  it('reads the fixture stacked 60 times, cut into bands between its lines, every line of it', { timeout: 300_000 }, async () => {
    const { post, replies } = startWorker();
    const one = fixture();
    const copies = 60;
    const tall = { width: one.width, height: one.height * copies, grey: new Uint8Array(one.grey.length * copies) };
    for (let i = 0; i < copies; i += 1) tall.grey.set(one.grey, i * one.grey.length);
    const bands = bandCuts(tall.width, tall.height, rowInk(shrink(tall, 2000)));
    assert.equal(bands.length, 2, JSON.stringify(bands));
    /** @type {{ tsv: string, confidence: number, top: number }[]} */
    const parts = [];
    for (const [index, band] of bands.entries()) {
      replies.length = 0;
      post({ type: 'read', id: 30 + index, langs: 'kat+eng', width: tall.width, height: band.height, grey: tall.grey.slice(band.top * tall.width, (band.top + band.height) * tall.width) });
      const read = await reply(replies, 'read');
      assert.equal(read.type, 'read', String(read.detail));
      parts.push({ tsv: String(read.tsv), confidence: Number(read.confidence), top: band.top });
    }
    const result = layout(parseTsv(joinBands(parts).tsv));
    const lines = result.lines.map((line) => result.text.slice(line.start, line.end));
    assert.equal(lines.filter((line) => line === PICTURE.lines[0]).length, copies, 'every Georgian line, letter for letter');
    assert.equal(findValues(result.text).filter((item) => item.kind === 'iban').length, copies, 'every IBAN found');
  });
});

/**
 * Six copies of the fixture on a page with a shadow across it (a photo taken under a lamp; the real set's table photo
 * lost all but its heading and four codes this way).
 */
function shadowed() {
  const one = fixture();
  const [width, height] = [one.width + 80, 6 * (one.height + 20) + 60];
  const grey = new Uint8Array(width * height).fill(250);
  for (let copy = 0; copy < 6; copy += 1) {
    for (let y = 0; y < one.height; y += 1) grey.set(one.grey.subarray(y * one.width, (y + 1) * one.width), (30 + copy * (one.height + 20) + y) * width + 40);
  }
  for (let i = 0; i < grey.length; i += 1) {
    const [x, y] = [i % width, Math.floor(i / width)];
    grey[i] = Math.round(grey[i] * (1 - 0.55 * Math.exp(-((x - width * 0.35) ** 2 + (y - height * 0.55) ** 2) / (2 * (width * 0.22) ** 2))));
  }
  return { width, height, grey };
}

describe('ocr-worker: a second look with local binarisation (real-picture set, 2026-11-29)', () => {
  it('reads text under a shadow that the default binarisation drops, and goes back to the default after', { timeout: 120_000 }, async () => {
    const { post, replies } = startWorker();
    const picture = shadowed();
    /** @param {number} id @param {string} [threshold] */
    const lines = async (id, threshold) => {
      replies.length = 0;
      post({ type: 'read', id, langs: 'kat+eng', ...(threshold ? { threshold } : {}), ...picture, grey: picture.grey.slice() });
      const read = await reply(replies, 'read');
      assert.equal(read.type, 'read', String(read.detail));
      const result = layout(parseTsv(String(read.tsv)));
      return { count: (result.text.match(/ამოცნობა/g) ?? []).length + (result.text.match(/GE73/g) ?? []).length, result };
    };
    const plain = await lines(51);
    const local = await lines(52, 'sauvola');
    const again = await lines(53);
    // Measured 2026-11-29: 6 of 12 by default, 12 of 12 with Sauvola.
    assert.ok(plain.count <= 8 && local.count >= 11, `found ${plain.count} of 12 by default, ${local.count} of 12 locally`);
    assert.equal(again.count, plain.count, 'the next reading uses the default again');
    assert.ok(better(plain.result, local.result));
    replies.length = 0;
    post({ type: 'read', id: 54, langs: 'eng', threshold: 'otsu', ...picture, grey: picture.grey.slice() });
    assert.equal((await reply(replies, 'read')).type, 'error', 'only the thresholds it knows');
  });
});

describe('ocr-worker: a part of the picture read again in a mode', () => {
  it('reads one line as numbers only, as Latin capitals and digits, and as text, with words and boxes', { timeout: 120_000 }, async () => {
    const { post, replies } = startWorker();
    const picture = fixture();
    // The IBAN line and the Georgian line of the fixture, cut out as a visitor's selection would.
    const half = Math.round(picture.height / 2);
    const cut = (/** @type {number} */ top, /** @type {number} */ height) => ({ width: picture.width, height, grey: picture.grey.slice(top * picture.width, (top + height) * picture.width) });
    const [georgian, iban] = [cut(0, half), cut(half, picture.height - half)];
    assert.equal(textLines(georgian), 1);
    assert.equal(textLines(iban), 1);
    assert.equal(textLines(picture), 2);

    post({ type: 'reread', id: 1, chars: 'digits', psm: 'line', ...iban, grey: iban.grey.slice() });
    const digits = await reply(replies, 'reread');
    assert.equal(digits.type, 'reread', String(digits.detail));
    assert.match(String(digits.text), /^[0-9.,\/+:()\- ]+$/, `numbers only: ${digits.text}`);
    assert.ok(parseTsv(String(digits.tsv)).length > 0, 'with words and boxes');

    replies.length = 0;
    post({ type: 'reread', id: 2, chars: 'latin', psm: 'line', ...iban, grey: iban.grey.slice() });
    const latin = await reply(replies, 'reread');
    assert.match(String(latin.text).replace(/ /g, ''), /^IBANGE73LW[0O]{2}0000012345678\d$/, `capitals and digits: ${latin.text}`);

    replies.length = 0;
    post({ type: 'read', id: 3, langs: 'kat', psm: 'line', ...georgian, grey: georgian.grey.slice() });
    const text = await reply(replies, 'read');
    assert.equal(layout(parseTsv(String(text.tsv))).text, PICTURE.lines[0]);

    replies.length = 0;
    post({ type: 'reread', id: 4, chars: 'emoji', psm: 'line', ...iban, grey: iban.grey.slice() });
    assert.equal((await reply(replies, 'reread')).type, 'error', 'only the modes it knows');
  });
});

/**
 * A number plate's worth of big letters (2026-11-29, real-picture set: plates and large signs came back empty): `count`
 * dark letter-like shapes `tall` pixels high, each a ring with a bar, on a white strip only a little taller.
 * @param {number} tall
 * @param {number} count
 */
function bigLetters(tall, count) {
  const [stroke, wide, gap] = [Math.round(tall / 7), Math.round(tall * 0.62), Math.round(tall * 0.25)];
  const [width, height] = [count * (wide + gap) + 2 * gap, Math.round(tall * 1.8)];
  const grey = new Uint8Array(width * height).fill(245);
  const top = Math.round((height - tall) / 2);
  for (let i = 0; i < count; i += 1) {
    const left = gap + i * (wide + gap);
    for (let y = 0; y < tall; y += 1) {
      for (let x = 0; x < wide; x += 1) {
        const ring = x < stroke || x >= wide - stroke || y < stroke || y >= tall - stroke;
        const bar = Math.abs(y - tall / 2) < stroke / 2;
        if (ring || bar) grey[(top + y) * width + left + x] = 20;
      }
    }
  }
  return { width, height, grey };
}

/**
 * The fixture shrunk (area average) so its letters are about 6 px high, five copies side by side on white: a 1×
 * screenshot of small interface text (the real set's Wikipedia and receipt screenshots lost whole lines at 7 to 9 px).
 */
function smallText() {
  const full = fixture();
  const factor = 0.28;
  const one = { width: Math.round(full.width * factor), height: Math.round(full.height * factor), grey: new Uint8Array(0) };
  one.grey = new Uint8Array(one.width * one.height);
  for (let y = 0; y < one.height; y += 1) {
    for (let x = 0; x < one.width; x += 1) {
      let [sum, count] = [0, 0];
      for (let sy = Math.floor(y / factor); sy < Math.min(full.height, Math.ceil((y + 1) / factor)); sy += 1) {
        for (let sx = Math.floor(x / factor); sx < Math.min(full.width, Math.ceil((x + 1) / factor)); sx += 1) [sum, count] = [sum + full.grey[sy * full.width + sx], count + 1];
      }
      one.grey[y * one.width + x] = Math.round(sum / count);
    }
  }
  const width = 5 * (one.width + 20) + 20;
  const height = one.height + 40;
  const grey = new Uint8Array(width * height).fill(255);
  for (let copy = 0; copy < 5; copy += 1) {
    for (let y = 0; y < one.height; y += 1) grey.set(one.grey.subarray(y * one.width, (y + 1) * one.width), (y + 20) * width + 20 + copy * (one.width + 20));
  }
  return { width, height, grey };
}

describe('ocr-prep: the letters decide the working size (real-picture set, 2026-11-29)', () => {
  it('measures large letters too: a plate or a sign whose letters fill its height', () => {
    // Before: marks taller than a twelfth of the longer side were dropped as "large dark shapes", so a plate's letters
    // were not measured at all and a selection of it was enlarged fourfold (and then read as nothing).
    for (const tall of [40, 62, 90]) {
      const plate = bigLetters(tall, 7);
      const measured = letterHeight(plate);
      assert.ok(Math.abs(measured - tall) <= 2, `${tall} px letters measured as ${measured}`);
    }
    assert.equal(letterHeight({ width: 300, height: 100, grey: new Uint8Array(30000).fill(250) }), 0, 'no letters, no height');
  });

  it('shrinks letters above MAX_LETTER; leaves the rest to the side rules', () => {
    // A plate photographed close: 62 px letters, doubled before (124 px), read as nothing.
    const plate = workingSize(550, 117, 62);
    assert.ok(Math.abs(plate.scale * 62 - MAX_LETTER) < 0.5, JSON.stringify(plate));
    assert.ok(workingSize(2886, 647, 145).scale * 145 <= MAX_LETTER + 0.5, 'a plate photographed whole');
    // Small letters are not enlarged here: on photos, noise measures as small letters (the real set: a photo of a slip
    // with 14 px letters measured 7 and lost its email address enlarged). The page enlarges after a first reading.
    assert.deepEqual(workingSize(1280, 621, 8), workingSize(1280, 621));
    assert.deepEqual(workingSize(4032, 3024, 9), workingSize(4032, 3024));
    assert.deepEqual(workingSize(1400, 560, 24), { width: 1400, height: 560, scale: 1 });
  });

  it('reads again larger when the first reading’s words came out small, within MAX_UP and MAX_SIDE squared', () => {
    // A 1× receipt screenshot read at twice its size: words 18 px high, lines at the foot missing (real set).
    const twice = { width: 968, height: 952 };
    const factor = enlargement(twice, { wordHeight: 18, letter: 14, long: false });
    assert.ok(Math.abs(factor - WORD_TARGET / 18) < 1e-9, String(factor));
    assert.equal(enlargement(twice, { wordHeight: SMALL_WORDS, letter: 14, long: false }), 1, 'words big enough: no second look');
    assert.equal(enlargement({ width: 2300, height: 2300 }, { wordHeight: 15, letter: 12, long: false }), 1, 'less than 1.2 times: not worth a reading');
    // Nothing read: the letter-sized marks decide.
    assert.ok(enlargement({ width: 1385, height: 78 }, { wordHeight: 0, letter: 6, long: true }) >= 3);
    assert.equal(enlargement({ width: 2000, height: 1500 }, { wordHeight: 0, letter: 0, long: false }), 1, 'no words, no letters: nothing to go by');
    const big = enlargement({ width: 2000, height: 1500 }, { wordHeight: 8, letter: 8, long: false });
    assert.ok(big * big * 2000 * 1500 <= MAX_SIDE * MAX_SIDE * 1.0001, 'no more pixels than a MAX_SIDE square');
    assert.ok(enlargement({ width: 300, height: 150 }, { wordHeight: 3, letter: 3, long: false }) <= MAX_UP);
    const long = enlargement({ width: 760, height: 4560 }, { wordHeight: 10, letter: 8, long: true });
    assert.ok(long * long * 760 * 4560 <= MAX_AREA * MAX_BANDS * 1.0001, 'a long picture: bands');
  });

  it('reads small interface text better enlarged (vendored engine)', { timeout: 120_000 }, async () => {
    const { post, replies } = startWorker();
    const picture = smallText();
    const letter = letterHeight(picture);
    assert.ok(letter >= 5 && letter <= 8, `letters of the fixture shrunk: ${letter} px`);
    const size = workingSize(picture.width, picture.height, letter);
    assert.equal(size.scale, 1);
    /** Words of both lines found (a Georgian word and the IBAN's country and check digits), and the reading. @param {{ width: number, height: number, grey: Uint8Array }} pic @param {number} id */
    const found = async (pic, id) => {
      replies.length = 0;
      post({ type: 'read', id, langs: 'kat+eng', ...pic, grey: pic.grey.slice() });
      const result = layout(parseTsv(String((await reply(replies, 'read')).tsv)));
      return { count: (result.text.match(/ამოცნობა/g) ?? []).length + (result.text.match(/GE73/g) ?? []).length, result };
    };
    const first = await found(picture, 41);
    const factor = enlargement(picture, { wordHeight: wordHeight(first.result), letter, long: true });
    assert.ok(factor >= 1.5, String(factor));
    const second = await found(scaleUp(picture, factor), 42);
    // Measured 2026-11-29: 0 of 10 as it is, 5 of 10 enlarged (every Georgian word; the five IBANs side by side run
    // together into one line, which this count does not look into).
    assert.ok(first.count <= 1 && second.count >= 4, `words found: ${first.count} of 10 as it is, ${second.count} of 10 enlarged`);
    assert.ok(better(first.result, second.result), 'the page keeps the second look');
  });
});

/**
 * A grey picture enlarged by bilinear sampling (as a canvas draws it, near enough). @param {{ width: number, height: number, grey: Uint8Array }} picture @param {number} scale
 */
function scaleUp(picture, scale) {
  const [width, height] = [Math.round(picture.width * scale), Math.round(picture.height * scale)];
  const grey = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const sy = Math.min(picture.height - 1.001, Math.max(0, (y + 0.5) / scale - 0.5));
    const [y0, fy] = [Math.floor(sy), sy - Math.floor(sy)];
    for (let x = 0; x < width; x += 1) {
      const sx = Math.min(picture.width - 1.001, Math.max(0, (x + 0.5) / scale - 0.5));
      const [x0, fx] = [Math.floor(sx), sx - Math.floor(sx)];
      const at = y0 * picture.width + x0;
      const top = picture.grey[at] + (picture.grey[at + 1] - picture.grey[at]) * fx;
      const bottom = picture.grey[at + picture.width] + (picture.grey[at + picture.width + 1] - picture.grey[at + picture.width]) * fx;
      grey[y * width + x] = Math.round(top + (bottom - top) * fy);
    }
  }
  return { width, height, grey };
}

describe('ocr-prep: lines and letters in a selection', () => {
  it('counts lines of text from letter-sized marks, and none on a blank picture', () => {
    assert.equal(textLines({ width: 200, height: 100, grey: new Uint8Array(200 * 100).fill(250) }), 0);
    assert.ok(REGION_LETTER >= 20 && REGION_LETTER <= 64);
  });
});

describe('ocr-worker on a photo taken at an angle (the owner’s test photo, reproduced synthetically)', () => {
  it('reads sloping lines badly, and the page’s help says to take the photo straight on', { timeout: 120_000 }, async () => {
    const { post, replies } = startWorker();
    const picture = { width: PICTURE.width, height: PICTURE.height, grey: new Uint8Array(inflateSync(Buffer.from(PICTURE.deflated, 'base64'))) };
    /** @type {Record<number, ReturnType<typeof assess>>} */
    const seen = {};
    for (const [index, degrees] of [0, 7].entries()) {
      replies.length = 0;
      const turned = degrees ? tilted(picture, -degrees, 200) : picture;
      post({ type: 'read', id: index + 1, langs: 'kat+eng', ...turned, grey: turned.grey.slice() });
      const read = await reply(replies, 'read');
      seen[degrees] = assess(layout(parseTsv(String(read.tsv))), Number(read.confidence), { faint: false, mixed: true });
    }
    assert.equal(seen[0].tilted, false);
    assert.equal(seen[7].tilted, true);
    assert.ok(seen[7].hints.includes('straight'), JSON.stringify(seen[7]));
  });
});

describe('ocr-worker on photos taken at an angle, straightened first', () => {
  it('reads the fixture turned 7° and 12°: the IBAN is found and its label tells the truth', { timeout: 120_000 }, async () => {
    const { post, replies } = startWorker();
    for (const [index, degrees] of [7, -12].entries()) {
      const tilted = scene(degrees, { clutter: true });
      const slope = estimateSkew(tilted);
      assert.ok(slope.confident, JSON.stringify(slope));
      const level = straighten(tilted, slope.degrees);
      replies.length = 0;
      post({ type: 'read', id: 10 + index, langs: 'kat+eng', ...level, grey: level.grey.slice() });
      const read = await reply(replies, 'read');
      const result = layout(parseTsv(String(read.tsv)));
      assert.equal(assess(result, Number(read.confidence), { faint: false, mixed: true }).tilted, false, `${degrees}°: level after straightening`);
      assert.ok(result.text.includes(PICTURE.lines[0]), `${degrees}°: the Georgian line: ${result.text}`);
      const candidate = findValues(result.text).find((item) => item.kind === 'iban');
      assert.ok(candidate && !('status' in candidate), `${degrees}°: the IBAN is found in ${JSON.stringify(result.text)} (${JSON.stringify(slope)})`);
      replies.length = 0;
      post({ type: 'reread', id: 20 + index, ...cropForReread(level, union(wordsIn(result.words, candidate.start, candidate.end).map((word) => word.box))) });
      const again = await reply(replies, 'reread');
      const judged = judgeIban([candidate.read, String(again.text)]);
      // Whether the check then passes turns on one letter: this small fixture's "W" reads as "W" or "VV" as the slope
      // changes by a few tenths of a degree, near level too (docs/research §9). The label must tell the truth either way.
      assert.ok(judged.status === 'failed' || judged.value === EXAMPLE_IBAN, `${degrees}°: never a wrong value called verified or repaired (${JSON.stringify(judged)})`);
    }
  });
});

describe('vendored Tesseract', () => {
  const version = readFileSync(join(VENDOR, 'VERSION'), 'utf8');
  const worker = readFileSync(join(CLIENT, 'ocr-worker.js'), 'utf8');

  it('is the pinned release, file for file, as VERSION records; nothing unlisted', () => {
    assert.equal(/^tesseract\.js-core (\S+)$/m.exec(version)?.[1], TESSERACT_VERSION);
    assert.match(worker, new RegExp(`const TESSERACT_VERSION = '${TESSERACT_VERSION.replace(/\./g, '\\.')}';`));
    const listed = [...version.matchAll(/^([0-9a-f]{64}) {2}(\S+)$/gm)];
    for (const [, hash, path] of listed) assert.equal(createHash('sha256').update(readFileSync(join(VENDOR, path))).digest('hex'), hash, path);
    /** @param {string} dir @returns {string[]} */
    const files = (dir) => readdirSync(join(VENDOR, dir)).flatMap((name) => (statSync(join(VENDOR, dir, name)).isDirectory() ? files(join(dir, name)) : [join(dir, name)]));
    assert.deepEqual(files('').filter((path) => path !== 'VERSION').sort(), listed.map(([, , path]) => path).sort());
    for (const required of ['LICENSE', 'LICENSE-tessdata', 'NOTICE', 'tesseract-core-simd-lstm.wasm.js', 'tesseract-core-lstm.wasm.js']) assert.ok(listed.some(([, , path]) => path === required), required);
  });

  it('has the models the worker expects: each part present, bytes as counted, named by their SHA-256', () => {
    const table = /\/\/ MODELS start[^\n]*\n([\s\S]*?)\n\s*\/\/ MODELS end/.exec(worker)?.[1] ?? '';
    const models = [...table.matchAll(/(\w+): \{ file: '([\w-]+)', parts: (\d+), bytes: (\d+) \}/g)];
    assert.deepEqual(models.map((model) => model[1]), ['kat', 'eng']);
    for (const [, lang, file, parts, bytes] of models) {
      /** @type {Buffer[]} */
      const chunks = [];
      for (let index = 0; index < Number(parts); index += 1) {
        const script = readFileSync(join(VENDOR, 'models', `${file}.${index}.js`), 'utf8');
        const match = /^self\.lockwellOcrPart\("([\w-]+)", (\d+), "([A-Za-z0-9+/=]+)"\);\n$/.exec(script);
        assert.ok(match && match[1] === file && Number(match[2]) === index, `${file}.${index}.js is a part and nothing else`);
        chunks.push(Buffer.from(match[3], 'base64'));
      }
      const model = Buffer.concat(chunks);
      assert.equal(model.length, Number(bytes), lang);
      assert.equal(`${lang}-${createHash('sha256').update(model).digest('hex').slice(0, 8)}`, file, lang);
    }
  });

  it('is referred to only by the worker, and the worker only by ocr-engine.mjs', () => {
    for (const name of readdirSync(CLIENT)) {
      // Code only: comments may name the folder.
      const source = readFileSync(join(CLIENT, name), 'utf8').replace(/\/\*[\s\S]*?\*\/|(?<![:'"])\/\/[^\n]*/g, '');
      if (name !== 'ocr-worker.js') assert.doesNotMatch(source, /vendor\/tesseract|tesseract-core|traineddata|lockwellOcrPart/, name);
      if (name !== 'ocr-engine.mjs') assert.doesNotMatch(source, /ocr-worker/, name);
    }
  });

  it('the worker and the engine use no network, storage or eval', () => {
    for (const name of ['ocr-worker.js', 'ocr-engine.mjs', 'tool-ocr.mjs', 'ocr-find.mjs', 'ocr-layout.mjs', 'ocr-prep.mjs']) {
      const source = readFileSync(join(CLIENT, name), 'utf8');
      for (const word of [/\bfetch\(/, /XMLHttpRequest/, /sendBeacon/, /WebSocket/, /EventSource/, /localStorage/, /sessionStorage/, /indexedDB/, /\bcaches\./, /serviceWorker/, /\beval\(/, /new Function/, /\blocation\.(?:assign|replace|hash|search)/, /history\.(?:push|replace)State/, /document\.cookie/]) {
        assert.doesNotMatch(source, word, `${name}: ${word}`);
      }
    }
    assert.equal([...worker.matchAll(/importScripts\(/g)].length, 1, 'one call to importScripts, through the policy');
  });
});
