// @ts-check
/**
 * @file Values worth copying from recognised text: IBANs, card numbers, email addresses, phone numbers and web
 * addresses, with what can be said about each (plan §4). Pure functions.
 *
 * Checksums decide the label, never silently the value:
 * - IBAN: ISO 13616 mod 97, for a country in the IBAN registry only, at that country's length and with its letters,
 *   digits and either in the places its format gives them (IBAN_FORMATS); a Georgian IBAN (GE) is 22 characters: GE,
 *   2 check digits, a 2-letter bank code and 16 digits. A value that passes as read is "verified by checksum".
 * - Card: a card network's first digits at one of its lengths (CARD_RANGES), and the Luhn check. Luhn lets one wrong
 *   number in ten through, so a card number is "verified" only when two readings agree on it and one of them read it
 *   exactly; passing in one reading alone is "passes once". A run of 13 to 19 digits that no network starts its
 *   numbers with is not called a card number: it is a number named by its digits.
 * - Letters and digits that look alike (0/O, 1/I, 5/S, 8/B, 2/Z and others the engine was seen to confuse) are tried
 *   only where the format allows one kind of character, and a changed value is accepted only when exactly one
 *   candidate passes (for a card, in two readings): it is then "repaired", never plain "verified". Mod 97 passes by
 *   chance about once in 97, so readings with more than MAX_CANDIDATES spellings are not repaired at all. Anything
 *   else is "failed", shown as first read: compare with the picture.
 * - Letters the engine reads as two characters (W as VV or V/: measured, research log §10) are tried the same way:
 *   a reading changed by them is at most "repaired".
 * - Email, phone and web addresses, dates, amounts, plates and 9- or 11-digit numbers have no check anyone can run:
 *   "plausible format" at most. A date whose day and month could be either way round is "ambiguous", never guessed.
 *   An 11-digit number is called a personal number, and a 9-digit one an identification code, only beside a label
 *   that says so (on its line or the line above); otherwise by their form only.
 * - The bank of a Georgian IBAN comes from its two-letter bank code (positions 5–6) and the National Bank of
 *   Georgia's table (research log §10); the page shows it only for an IBAN that checks out and whose country and bank
 *   code were read as they are, not guessed from look-alikes (bankShown).
 */

/**
 * The ISO 13616 IBAN registry (SWIFT, "IBAN Registry" TXT, read 2026-11-28; research log §11): each country's BBAN
 * structure after the country code and the check digits, as runs of n (digits), a (capital letters) and c (either).
 * An IBAN is 4 characters longer than its BBAN.
 */
const IBAN_REGISTRY =
  'AD8n12c AE19n AL8n16c AT16n AZ4a20c BA16n BE12n BG4a6n8c BH4a14c BI23n BR8c15n2c BY4c4n16c CH5n12c CR18n CY8n16c ' +
  'CZ20n DE18n DJ23n DK14n DO4c20n EE16n EG25n ES20n FI14n FK2a12n FO14n FR10n11c2n GB4a14n GE2a16n GI4a15c GL14n ' +
  'GR7n16c GT24c HN4a20n HR17n HU24n IE4a14n IL19n IQ4a15n IS22n IT1a10n12c JO4a4n18c KW4a22c KZ3n13c LB4n20c ' +
  'LC4a24c LI5n12c LT16n LU3n13c LV4a13c LY21n MC10n11c2n MD20c ME18n MK3n10c2n MN16n MR23n MT4a5n18c MU4a19n3a ' +
  'NI4a20n NL4a10n NO11n OM3n16c PK4a16c PL24n PS4a21c PT21n QA4a21c RO4a16c RS18n RU14n15c SA2n18c SC4a20n3a SD14n ' +
  'SE20n SI15n SK20n SM1a10n12c SO19n ST21n SV4a20n TL19n TN20n TR6n16c UA6n19c VA18n VG4a16n XK16n YE4a4n18c';

/** @typedef {'letter' | 'digit' | 'any'} CharKind */

/** Each registered country's IBAN, position by position. @type {Map<string, CharKind[]>} */
export const IBAN_FORMATS = new Map(
  IBAN_REGISTRY.split(' ').map((entry) => {
    /** @type {CharKind[]} */
    const kinds = ['letter', 'letter', 'digit', 'digit'];
    for (const [, count, kind] of entry.slice(2).matchAll(/(\d+)([nac])/g)) kinds.push(...Array(Number(count)).fill(kind === 'n' ? 'digit' : kind === 'a' ? 'letter' : 'any'));
    return [entry.slice(0, 2), kinds];
  }),
);

/**
 * Card networks' first digits and the lengths of their numbers ([from, to] compared on as many digits as `from` has),
 * from the issuer identification number table of Wikipedia's "Payment card number" (read 2026-11-28; ISO/IEC 7812
 * itself is not free; research log §11): Visa, Mastercard, American Express, UnionPay, Mir, Discover, JCB and
 * Maestro. Diners Club (30, 36, 38, 39 at 14 to 19 digits) is left out: rare here, and its wide ranges would call
 * many other numbers card numbers.
 * @type {[string, string, number[]][]}
 */
export const CARD_RANGES = [
  ['4', '4', [13, 16, 19]],
  ['51', '55', [16]],
  ['2221', '2720', [16]],
  ['34', '34', [15]],
  ['37', '37', [15]],
  ['62', '62', [16, 17, 18, 19]],
  ['2200', '2204', [16, 17, 18, 19]],
  ['6011', '6011', [16, 17, 18, 19]],
  ['644', '649', [16, 17, 18, 19]],
  ['65', '65', [16, 17, 18, 19]],
  ['3528', '3589', [16, 17, 18, 19]],
  ...['5018', '5020', '5038', '5893', '6304', '6759', '6761', '6762', '6763'].map((prefix) => /** @type {[string, string, number[]]} */ ([prefix, prefix, [13, 14, 15, 16, 17, 18, 19]])),
];

/** Whether a run of digits starts like a card network's numbers and has one of its lengths. @param {string} digits */
export const cardShaped = (digits) =>
  /^\d{13,19}$/.test(digits) && CARD_RANGES.some(([from, to, lengths]) => lengths.includes(digits.length) && digits.slice(0, from.length) >= from && digits.slice(0, from.length) <= to);

/** Digits a letter can be read as, and letters a digit can be read as, where the format allows only one kind. */
const DIGIT_FOR = /** @type {Record<string, string[]>} */ ({ O: ['0'], D: ['0'], Q: ['0'], I: ['1'], L: ['1'], T: ['1', '7'], Z: ['2'], S: ['5'], G: ['6'], B: ['8'], A: ['4'], E: ['3'] });
const LETTER_FOR = /** @type {Record<string, string[]>} */ ({ 0: ['O', 'D'], 1: ['I', 'T', 'L'], 2: ['Z'], 3: ['E'], 4: ['A'], 5: ['S'], 6: ['G', 'E'], 7: ['T'], 8: ['B'] });
/** Most candidate spellings tried for one value. */
export const MAX_CANDIDATES = 256;

/** @typedef {'iban' | 'card' | 'email' | 'phone' | 'url' | 'date' | 'amount' | 'personal' | 'company' | 'digits' | 'plate'} Kind */
/** @typedef {'verified' | 'repaired' | 'once' | 'failed' | 'format' | 'ambiguous'} Status */
/** @typedef {{ kind: Kind, start: number, end: number, read: string }} Candidate */
/** @typedef {{ kind: Kind, value: string, status: Status, start: number, end: number }} Found */

/** Whether a compact IBAN has its country's registered length and letters and digits where its format puts them. @param {string} iban */
export function ibanShaped(iban) {
  const format = IBAN_FORMATS.get(iban.slice(0, 2));
  if (!format || format.length !== iban.length) return false;
  return format.every((kind, i) => kind === 'any' ? /[A-Z0-9]/.test(iban[i]) : kind === 'digit' ? iban[i] >= '0' && iban[i] <= '9' : iban[i] >= 'A' && iban[i] <= 'Z');
}

/**
 * ISO 13616 check, for a registered country's IBAN of its format only: move the first four characters to the end,
 * letters to 10–35, remainder 1 when divided by 97.
 * @param {string} iban
 */
export function ibanChecks(iban) {
  if (!ibanShaped(iban)) return false;
  let rest = 0;
  for (const char of iban.slice(4) + iban.slice(0, 4)) {
    const value = char >= 'A' ? char.charCodeAt(0) - 55 : Number(char);
    rest = (value > 9 ? rest * 100 + value : rest * 10 + value) % 97;
  }
  return rest === 1;
}

/** The Luhn check of card numbers. @param {string} digits */
export function luhnChecks(digits) {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) digit = digit * 2 > 9 ? digit * 2 - 9 : digit * 2;
    sum += digit;
  }
  return sum % 10 === 0;
}

/**
 * Every spelling of a reading when each position may only be a letter, only a digit, or either.
 * @param {string} read  Capitals and digits.
 * @param {(index: number) => CharKind} kindAt
 * @returns {string[]}  The reading itself first when it fits. None when there would be more than MAX_CANDIDATES:
 *   "exactly one passes" can't be judged on part of the list (a cut list may hold one wrong spelling that passes and
 *   leave out the right one).
 */
export function spellings(read, kindAt) {
  /** @type {string[][]} */
  const choices = [];
  let count = 1;
  for (let i = 0; i < read.length; i += 1) {
    const char = read[i];
    const want = kindAt(i);
    const isDigit = char >= '0' && char <= '9';
    const options = want === 'any' || (want === 'digit') === isDigit ? [char] : (isDigit ? LETTER_FOR : DIGIT_FOR)[char] ?? [];
    count *= options.length;
    if (!count || count > MAX_CANDIDATES) return [];
    choices.push(options);
  }
  /** @type {string[]} */
  let out = [''];
  for (const options of choices) out = out.flatMap((start) => options.map((option) => start + option));
  return out;
}

/** Capitals and digits only. @param {string} text */
const compact = (text) => text.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** W as the engine sometimes reads it: two characters (VV, V/, \/). */
const W_READ = /VV|V\/|\\\//g;

/**
 * A reading with every combination of its W look-alikes put back as W, the reading itself first.
 * @param {string} reading  Capitals.
 */
function withW(reading) {
  const at = [...reading.matchAll(W_READ)];
  /** @type {string[]} */
  const out = [];
  for (let mask = 0; mask < 2 ** Math.min(at.length, 4); mask += 1) {
    let text = reading;
    for (let i = at.length - 1; i >= 0; i -= 1) {
      if (i < 4 && mask & (2 ** i)) text = text.slice(0, at[i].index) + 'W' + text.slice(at[i].index + at[i][0].length);
    }
    out.push(text);
  }
  return out;
}

/**
 * The IBAN spellings of one reading, with W look-alikes (withW) tried too.
 * @param {string} reading
 */
export function ibanSpellings(reading) {
  /** @type {string[]} */
  const out = [];
  for (const variant of withW(reading.toUpperCase())) for (const spelling of ibanSpellingsOf(variant)) if (!out.includes(spelling)) out.push(spelling);
  return out.length > MAX_CANDIDATES ? [] : out;
}

/**
 * A reading as compact capitals, without an "IBAN" label read onto it (a second reading of a padded crop can take in
 * the label beside the number).
 * @param {string} reading
 */
const ibanRead = (reading) => compact(reading).replace(/^IBAN(?=[A-Z0-9]{2}\d{2})/, '');

/**
 * The IBAN spellings of one reading, in its registered country's format. A Georgian-length reading (22) whose first
 * two characters look like G and E but were read with a digit (66, G6, 6E: seen in milestone 0) is taken to start
 * with GE, but only when a letter was read in its bank code too: a run of 22 digits is some other number. Other
 * countries' codes are never guessed, and a code the registry doesn't list is no IBAN.
 * @param {string} reading
 */
function ibanSpellingsOf(reading) {
  let read = ibanRead(reading);
  if (read.length === 22 && /^[G6C][E683F]/.test(read) && !/^[A-Z]{2}/.test(read) && /[A-Z]/.test(read.slice(4, 6))) read = `GE${read.slice(2)}`;
  const format = IBAN_FORMATS.get(read.slice(0, 2));
  if (!/^[A-Z]{2}/.test(read) || !format || format.length !== read.length) return [];
  return spellings(read, (i) => format[i]);
}

/** @param {string} reading */
export const cardSpellings = (reading) => {
  const read = compact(reading);
  return read.length >= 13 && read.length <= 19 ? spellings(read, () => 'digit') : [];
};

/** A card network's number that passes the Luhn check. @param {string} digits */
export const cardChecks = (digits) => cardShaped(digits) && luhnChecks(digits);

/**
 * What one or more readings of the same IBAN come to.
 * @param {string[]} readings  The first reading, then any second readings.
 * @returns {{ kind: 'iban', value: string, status: 'verified' | 'repaired' | 'failed' }}  A failed value is the first
 *   reading as read, the one that matches the text.
 */
export function judgeIban(readings) {
  const verified = new Set();
  /** @type {Set<string>} */
  const repaired = new Set();
  for (const reading of readings) {
    const read = ibanRead(reading);
    const passing = ibanSpellings(reading).filter(ibanChecks);
    if (passing.includes(read)) verified.add(read);
    else if (passing.length === 1) repaired.add(passing[0]);
  }
  if (verified.size === 1) return { kind: 'iban', value: [...verified][0], status: 'verified' };
  if (verified.size === 0 && repaired.size === 1) return { kind: 'iban', value: [...repaired][0], status: 'repaired' };
  return { kind: 'iban', value: compact(readings[0] ?? ''), status: 'failed' };
}

/**
 * What one or more readings of the same card number come to. Luhn lets one wrong number in ten through, so:
 * "verified" needs two readings that agree, one of them exactly as read; "once" is a number that passes exactly as
 * read in one reading only (the other, if any, passes nothing); "repaired" needs two readings that lead to the
 * same changed value. A reading whose digits no card network uses is no card: a number named by its digits when it
 * is all digits, else nothing (null).
 * @param {string[]} readings  The first reading, then any second readings.
 * @returns {{ kind: 'card' | 'digits', value: string, status: 'verified' | 'repaired' | 'once' | 'failed' | 'format' } | null}
 */
export function judgeCard(readings) {
  /** @type {Map<string, { exact: number, all: number }>} */
  const votes = new Map();
  let shaped = false;
  for (const reading of readings) {
    const read = compact(reading);
    const spelled = cardSpellings(reading);
    if (cardShaped(read) || spelled.some(cardShaped)) shaped = true;
    const passing = spelled.filter(cardChecks);
    const value = passing.includes(read) ? read : passing.length === 1 ? passing[0] : null;
    if (!value) continue;
    const vote = votes.get(value) ?? { exact: 0, all: 0 };
    vote.all += 1;
    if (value === read) vote.exact += 1;
    votes.set(value, vote);
  }
  const first = compact(readings[0] ?? '');
  if (!shaped) return /^\d{13,19}$/.test(first) ? { kind: 'digits', value: first, status: 'format' } : null;
  if (votes.size === 1) {
    const [[value, { exact, all }]] = [...votes];
    if (all >= 2 && exact >= 1) return { kind: 'card', value, status: 'verified' };
    if (all >= 2) return { kind: 'card', value, status: 'repaired' };
    if (exact === 1) return { kind: 'card', value, status: 'once' };
  }
  return { kind: 'card', value: first, status: 'failed' };
}

/**
 * The bank code of a Georgian IBAN, to name its bank: only for a value that checks out, and only when a reading had
 * its country and bank code as they are (a code guessed from look-alikes names a bank nobody read).
 * @param {{ value: string, status: string }} judged  judgeIban's answer.
 * @param {string[]} readings  The readings it was given.
 */
export function bankShown(judged, readings) {
  if (judged.status !== 'verified' && !(judged.status === 'repaired' && readings.some((reading) => ibanRead(reading).startsWith(judged.value.slice(0, 6))))) return null;
  return bankOf(judged.value);
}

/** An IBAN or card number in groups of four, as printed. @param {string} value */
export const groups = (value) => value.replace(/(.{4})(?=.)/g, '$1 ');

/** A card number with all but its last four characters hidden (a failed reading may hold letters). @param {string} value */
export const maskCard = (value) => groups(value.replace(/.(?=.{4})/g, '•'));

/**
 * Runs of Latin letters and digits that look like an IBAN or a card number, line by line: words of letters and
 * digits only, side by side, with the wordy ones at either end left out ("Card number 4111 …").
 * @param {string} text
 * @returns {Candidate[]}
 */
export function numberCandidates(text) {
  /** @type {Candidate[]} */
  const found = [];
  let offset = 0;
  for (const line of text.split('\n')) {
    /** @type {{ start: number, end: number, word: string }[]} */
    let run = [];
    const flush = () => {
      while (run.length && !/\d/.test(run[0].word)) run.shift();
      while (run.length && !/\d/.test(run[run.length - 1].word)) run.pop();
      if (run.length) {
        // Letters read onto a Georgian IBAN (the end of a label cut by the photo's edge, "ANKGE58…") are left out
        // when exactly a Georgian IBAN's 22 characters remain from GE on.
        const all = compact(run.map((part) => part.word).join(''));
        const at = all.search(/GE\d{2}/);
        if (at > 0 && all.length - at === 22 && /^[A-Z]+$/.test(all.slice(0, at)) && /^[A-Za-z0-9]+$/.test(run[0].word) && run[0].word.length > at) {
          run[0] = { start: run[0].start + at, end: run[0].end, word: run[0].word.slice(at) };
        }
        const read = run.map((part) => part.word).join(' ');
        const chars = compact(read);
        const digits = chars.replace(/\D/g, '').length;
        if (chars.length >= 13 && chars.length <= 34 && digits >= 8 && digits / chars.length >= 0.5) {
          const kind = /^[A-Z]{2}/.test(chars) || chars.length > 19 ? 'iban' : 'card';
          found.push({ kind, start: offset + run[0].start, end: offset + run[run.length - 1].end, read });
        }
      }
      run = [];
    };
    for (const match of line.matchAll(/\S+/g)) {
      const word = match[0];
      // A "V/" inside a word is how the engine reads some W (W_READ); any other sign ends the run.
      if (/^[A-Za-z0-9]+$/.test(word) || /^[A-Za-z0-9]*(?:V\/|\\\/)[A-Za-z0-9]*$/.test(word)) {
        // "IBAN" read onto the number itself (a Latin-only reading drops the colon and the space) is a label, not part.
        const label = /^IBAN(?=[A-Z]{2}\d{2})/i.test(word) ? 4 : 0;
        run.push({ start: match.index + label, end: match.index + word.length, word: word.slice(label) });
      } else flush();
    }
    flush();
    offset += line.length + 1;
  }
  return found;
}

// The local part starts where no local-part character stands before it, so a long word is scanned once, not once
// from each of its characters (quadratic).
const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const URL_LIKE = /\b(?:https?:\/\/|www\.)[^\s<>"„“”]+/g;
const PHONE = /(?<![\w+])(?:\+|00)?\d[\d ()-]{6,18}\d(?!\w)/g;

/**
 * A phone number's digits when it has a plausible format: Georgia's +995 with 9 more digits, a Georgian mobile
 * number of 9 digits starting with 5, or another country's + with 8 to 15 digits. Null otherwise.
 * @param {string} read
 */
export function phoneDigits(read) {
  const digits = read.replace(/\D/g, '');
  const international = read.startsWith('+') || read.startsWith('00');
  const plain = read.startsWith('00') ? digits.slice(2) : digits;
  if (international && plain.startsWith('995')) return plain.length === 12 ? `+${plain}` : null;
  if (international) return plain.length >= 8 && plain.length <= 15 ? `+${plain}` : null;
  if (digits.length === 9 && digits.startsWith('5') && /\d[ -]\d/.test(read)) return digits;
  return null;
}

/**
 * Georgian banks' IBAN codes (the two letters after GE and the check digits), as the National Bank of Georgia lists
 * them ("IBAN Bank Codes", read 2026-11-28; research log §10). The page names each in both languages.
 */
export const GE_BANKS = /** @type {const} */ (['NB', 'TR', 'BG', 'BS', 'BT', 'CR', 'HB', 'KS', 'LB', 'PC', 'TB', 'VT', 'ZB', 'PB', 'IS', 'CD', 'PS', 'HS', 'PV', 'MB', 'BC']);

/**
 * The bank code of a Georgian IBAN when the National Bank's table has it, else null.
 * @param {string} iban  Compact.
 * @returns {(typeof GE_BANKS)[number] | null}
 */
export function bankOf(iban) {
  const code = iban.slice(4, 6);
  return /^GE\d{2}[A-Z]{2}\d{16}$/.test(iban) && GE_BANKS.includes(/** @type {never} */ (code)) ? /** @type {(typeof GE_BANKS)[number]} */ (code) : null;
}

/** A number that may be a personal one, with all but its last four digits hidden. @param {string} value */
export const maskNumber = (value) => value.replace(/\d(?=\d{4})/g, '•');

/** Month names: Georgian stems (the endings change with the case) and English names or their first three letters. */
const MONTHS_KA = ['იანვ', 'თებერვ', 'მარტ', 'აპრილ', 'მაის', 'ივნის', 'ივლის', 'აგვისტო', 'სექტემბ', 'ოქტომბ', 'ნოემბ', 'დეკემბ'];
const MONTHS_EN = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_WORD = `(?:${MONTHS_KA.join('|')})[ა-ჰ]*|(?:${MONTHS_EN.join('|')})[a-z]*\\.?`;

/** @param {string} word  A month name as written. @returns {number}  1 to 12, or 0. */
function monthOf(word) {
  const lower = word.toLowerCase();
  const ka = MONTHS_KA.findIndex((stem) => lower.startsWith(stem));
  if (ka >= 0) return ka + 1;
  const en = MONTHS_EN.findIndex((stem) => lower.startsWith(stem));
  // "mar" must not match "მარ…" (handled above) and "may" is whole; English names are checked against the full name.
  const full = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  return en >= 0 && (full[en].startsWith(lower.replace(/\.$/, '')) || lower.replace(/\.$/, '') === MONTHS_EN[en]) ? en + 1 : 0;
}

/** Whether a day exists. @param {number} year @param {number} month @param {number} day */
function exists(year, month, day) {
  if (month < 1 || month > 12 || day < 1) return false;
  const full = year < 100 ? 2000 + year : year;
  return day <= new Date(Date.UTC(full, month, 0)).getUTCDate();
}

const NUMERIC_DATE = /(?<![\d.\/-])(\d{1,2})([./-])(\d{1,2})\2(\d{4}|\d{2})(?![\d]|[.\/-]\d)/g;
const ISO_DATE = /(?<![\d.\/-])(\d{4})-(\d{2})-(\d{2})(?![\d]|[.\/-]\d)/g;
const WORD_DATES = [
  { pattern: new RegExp(`(?<![\\d])(\\d{4})\\s+წლის\\s+(\\d{1,2})\\s+(${MONTH_WORD})`, 'gi'), year: 1, day: 2, month: 3 },
  { pattern: new RegExp(`(?<![\\d])(\\d{1,2})\\s+(${MONTH_WORD}),?\\s+(\\d{4})(?!\\d)`, 'gi'), day: 1, month: 2, year: 3 },
  { pattern: new RegExp(`(?<![\\p{L}])(${MONTH_WORD})\\s+(\\d{1,2}),?\\s+(\\d{4})(?!\\d)`, 'giu'), month: 1, day: 2, year: 3 },
];

/**
 * Dates as written: day, month and year in figures (25.12.2025, 2026-03-04, 4.4.26) or with the month's name in
 * Georgian or English. A date that cannot exist is skipped; one whose day and month could be either way round
 * (03/04/2026) is "ambiguous".
 * @param {string} text
 * @returns {Found[]}
 */
export function findDates(text) {
  /** @type {Found[]} */
  const out = [];
  /** @param {RegExpMatchArray & { index: number }} match @param {'format' | 'ambiguous'} status */
  const add = (match, status) => out.push({ kind: 'date', value: match[0], status, start: match.index, end: match.index + match[0].length });
  for (const match of text.matchAll(ISO_DATE)) if (exists(Number(match[1]), Number(match[2]), Number(match[3]))) add(match, 'format');
  for (const match of text.matchAll(NUMERIC_DATE)) {
    const [first, second, year] = [Number(match[1]), Number(match[3]), Number(match[4])];
    const dayFirst = exists(year, second, first);
    const monthFirst = exists(year, first, second);
    if (dayFirst || monthFirst) add(match, dayFirst && monthFirst && first !== second ? 'ambiguous' : 'format');
  }
  for (const { pattern, day, month, year } of WORD_DATES) {
    for (const match of text.matchAll(pattern)) {
      if (exists(Number(match[year]), monthOf(match[month]), Number(match[day]))) add(match, 'format');
    }
  }
  return out;
}

const AMOUNT_NUMBER = String.raw`(?:\d{1,3}(?:[   ,.]\d{3})+|\d+)(?:[.,]\d{1,2})?`;
const CURRENCY_BEFORE = String.raw`₾|\$|€|GEL|USD|EUR`;
const CURRENCY_AFTER = String.raw`₾|\$|€|GEL\b|USD\b|EUR\b|ლარ[ა-ჰ]*|ლ\.`;
const AMOUNT = new RegExp(String.raw`(?<![\d\p{L}.,])(?:(?:${CURRENCY_BEFORE})[  ]?${AMOUNT_NUMBER}(?![\d])|${AMOUNT_NUMBER}[  ]?(?:${CURRENCY_AFTER}))`, 'gu');

/**
 * Labels of an amount, in Georgian and English. The models have no ₾ (research log §10), so an amount right after such
 * a label counts without a currency. Labels that are only about money (თანხა, Amount) take whole numbers too; words
 * that also count other things (სულ, ჯამი, Total, Sum: "სულ 3 დღე", "Total 2 items") need kopecks or cents.
 */
const MONEY_LABEL = String.raw`თანხ[ა-ჰ]*|გადასახდელი|amount(?:\s+due)?`;
const SUM_LABEL = String.raw`სულ|ჯამ[ა-ჰ]*|total(?:\s+due)?|subtotal|sum`;
const LABEL_AFTER = String.raw`[  ]*[:：]?[  ]*`;
const NOT_MORE = String.raw`(?![.,]?\d)`;
/** Grouped, or at most 7 digits: a longer bare run is some other number (an 11-digit one stays masked). */
const LABELLED_NUMBER = String.raw`(?:\d{1,3}(?:[   ,.]\d{3})+|\d{1,7})`;
const LABELLED_AMOUNT = new RegExp(
  String.raw`(?<![\p{L}\d])(?:(?:${MONEY_LABEL})${LABEL_AFTER}(${LABELLED_NUMBER}(?:[.,]\d{1,2})?)|(?:${SUM_LABEL})${LABEL_AFTER}(${LABELLED_NUMBER}[.,]\d{2}))${NOT_MORE}`,
  'giu',
);

/**
 * Amounts with a currency before or after them: lari (₾, GEL, ლარი, ლ.), dollars ($, USD) and euros (€, EUR), as
 * written; and a number right after an amount's label (LABELLED_AMOUNT), without its label.
 * @param {string} text
 * @returns {Found[]}
 */
export function findAmounts(text) {
  /** @type {Found[]} */
  const out = [...text.matchAll(AMOUNT)].map((match) => ({ kind: /** @type {const} */ ('amount'), value: match[0], status: /** @type {const} */ ('format'), start: match.index, end: match.index + match[0].length }));
  for (const match of text.matchAll(LABELLED_AMOUNT)) {
    const value = /** @type {string} */ (match[1] ?? match[2]);
    const start = match.index + match[0].length - value.length;
    const end = start + value.length;
    if (!out.some((item) => item.start < end && item.end > start)) out.push({ kind: 'amount', value, status: 'format', start, end });
  }
  return out.sort((a, b) => a.start - b.start);
}

/** Labels of a personal number and of an identification code, in Georgian and English. */
const PERSONAL_LABEL = /(?:პირადი\s*(?:ნომერი|№|ნომ\.?|N\b)|პ\/ნ|პ\.\s?ნ\.|personal\s*(?:no\b\.?|number|id\b|№))[\s:.#№-]*$/iu;
const COMPANY_LABEL = /(?:საიდენტიფიკაციო\s*(?:კოდი|ნომერი)|საიდ\.\s*(?:კოდი|ნომ\.?)|ს\/კ|ს\.\s?კ\.|identification\s*(?:code|number|no\b\.?)|id\s*code|tax\s*(?:id|number)|TIN\b)[\s:.#№-]*$/iu;
const DIGIT_RUN = /(?<![\d.,\/-])(\d{11}|\d{9})(?!\d|[.,\/-]\d)/g;

/**
 * Numbers of 11 or 9 digits standing alone. An 11-digit one right after a personal number's label (on its line or at
 * the end of the line above) is a "personal" number, a 9-digit one after an identification code's label a "company"
 * code; any other is "digits", named by its form only.
 * @param {string} text
 * @returns {Found[]}
 */
export function findDigitRuns(text) {
  return [...text.matchAll(DIGIT_RUN)].map((match) => {
    const lineStart = text.lastIndexOf('\n', match.index - 1) + 1;
    const before = text.slice(Math.max(0, text.lastIndexOf('\n', lineStart - 2) + 1), match.index);
    const kind = match[1].length === 11 && PERSONAL_LABEL.test(before) ? 'personal' : match[1].length === 9 && COMPANY_LABEL.test(before) ? 'company' : 'digits';
    return { kind, value: match[1], status: 'format', start: match.index, end: match.index + match[1].length };
  });
}

/**
 * Number plates in the standard format of Georgian car plates: two Latin letters, three digits, two Latin letters
 * (Government decree №278 of 2014, annex 1; research log §10), with or without the dashes. Personalised plates and
 * other vehicles' formats are not looked for.
 */
const PLATE = /(?<![A-Za-z0-9-])[A-Z]{2}[-–— ]?\d{3}[-–— ]?[A-Z]{2}(?![A-Za-z0-9]|-\d)/g;

/** @param {string} text @returns {Found[]} */
export function findPlates(text) {
  return [...text.matchAll(PLATE)].map((match) => ({ kind: 'plate', value: match[0], status: 'format', start: match.index, end: match.index + match[0].length }));
}

/**
 * Every value found in a text, in reading order. IBANs and card numbers come back with their first reading only:
 * the page reads their place in the picture again and calls `judgeIban` or `judgeCard` with every reading.
 * @param {string} text
 * @returns {(Candidate | Found)[]}
 */
export function findValues(text) {
  /** @type {(Candidate | Found)[]} */
  const found = [];
  const taken = (/** @type {number} */ start, /** @type {number} */ end) => found.some((item) => item.start < end && item.end > start);
  for (const match of text.matchAll(EMAIL)) found.push({ kind: 'email', value: match[0], status: 'format', start: match.index, end: match.index + match[0].length });
  for (const match of text.matchAll(URL_LIKE)) {
    const value = match[0].replace(/[.,;:!?)\]}'»…]+$/, '');
    if (!taken(match.index, match.index + value.length)) found.push({ kind: 'url', value, status: 'format', start: match.index, end: match.index + value.length });
  }
  for (const candidate of numberCandidates(text)) if (!taken(candidate.start, candidate.end)) found.push(candidate);
  for (const item of [...findPlates(text), ...findDates(text), ...findAmounts(text)]) if (!taken(item.start, item.end)) found.push(item);
  for (const match of text.matchAll(PHONE)) {
    const end = match.index + match[0].length;
    const value = phoneDigits(match[0]);
    if (value && !taken(match.index, end)) found.push({ kind: 'phone', value: match[0].trim(), status: 'format', start: match.index, end });
  }
  for (const item of findDigitRuns(text)) if (!taken(item.start, item.end)) found.push(item);
  return found.sort((a, b) => a.start - b.start);
}
