// @ts-check
/**
 * @file Tests for the values image to text finds beyond IBANs and cards (ocr-find.mjs): dates, amounts, personal
 * numbers, identification codes, other 9- and 11-digit numbers, number plates and the bank of a Georgian IBAN; and the
 * repair of look-alikes that take more than one character (W read as VV or V/); and the truthfulness of the labels
 * (review 2026-11-28, R1–R3, R10–R13). Synthetic text and numbers only.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CARD_RANGES, GE_BANKS, IBAN_FORMATS, MAX_CANDIDATES, bankOf, bankShown, cardShaped, findAmounts, findValues, ibanChecks, ibanSpellings, judgeCard, judgeIban, luhnChecks, maskCard, maskNumber, numberCandidates, spellings } from '../src/client/ocr-find.mjs';

const EXAMPLE_IBAN = 'GE73LW0000000123456789';

/** The kind, the value as found (or as read, for numbers judged later) and the status of each value in a text. @param {string} text */
const found = (text) => findValues(text).map((item) => [item.kind, 'value' in item ? item.value : item.read, 'status' in item ? item.status : 'judge']);

describe('ocr-find: W read as two characters', () => {
  it('repairs VV and V/ for W in an IBAN, labelled repaired, when exactly one spelling passes', () => {
    assert.deepEqual(judgeIban(['GE73 LVV00 0000 0123 4567 89']), { kind: 'iban', value: EXAMPLE_IBAN, status: 'repaired' });
    assert.deepEqual(judgeIban(['GE73 LV/00 0000 0123 4567 89']), { kind: 'iban', value: EXAMPLE_IBAN, status: 'repaired' });
    assert.deepEqual(judgeIban(['GE73 LVVOO 0000 0123 4567 89']), { kind: 'iban', value: EXAMPLE_IBAN, status: 'repaired' }, 'with other look-alikes');
    assert.equal(judgeIban(['GE73 LVV00 0000 0123 4567 88']).status, 'failed', 'a wrong digit is still wrong');
  });

  it('keeps VV when VV is what passes, and never calls a changed value verified', () => {
    // A foreign IBAN may hold VV: it passes as read and stays.
    const vv = 'GB33VVXX12345698765432';
    const spelled = ibanSpellings(vv).filter((value) => value.length === vv.length);
    assert.ok(spelled.includes(vv));
    for (const reading of ['GE73 LVV00 0000 0123 4567 89', 'GE73 LV/00 0000 0123 4567 89']) assert.notEqual(judgeIban([reading]).status, 'verified');
  });

  it('finds an IBAN candidate across a "V/" inside a word, and only there', () => {
    assert.deepEqual(numberCandidates('IBAN GE73 LV/00 0000 0123 4567 89').map((item) => item.read), ['GE73 LV/00 0000 0123 4567 89']);
    assert.deepEqual(numberCandidates('03/04/2026 1234 5678 9012 3456'), [{ kind: 'card', start: 11, end: 30, read: '1234 5678 9012 3456' }], 'a date is not part of a number');
  });
});

describe('ocr-find: a label read together with the number', () => {
  it('leaves "IBAN" out of an IBAN it was read onto (Latin-only readings drop the space and the colon)', () => {
    assert.deepEqual(numberCandidates('IBANGE73LWO0 0000 0123 4567 89').map((item) => [item.read, item.start]), [['GE73LWO0 0000 0123 4567 89', 4]]);
    assert.deepEqual(judgeIban(['GE73LWO0 0000 0123 4567 89']), { kind: 'iban', value: EXAMPLE_IBAN, status: 'repaired' });
  });

  it('leaves out letters read onto a Georgian IBAN when exactly 22 characters from GE remain', () => {
    // "ANK" of a label "BANK" cut by the photo's edge, read onto the number without a space.
    assert.deepEqual(numberCandidates('ANKGE73LW00 0000 0123 4567 89').map((item) => [item.read, item.start]), [['GE73LW00 0000 0123 4567 89', 3]]);
    assert.deepEqual(numberCandidates('XYGE73LW00 0000 0123 4567 8').map((item) => item.read), ['XYGE73LW00 0000 0123 4567 8'], 'not when the rest is not 22');
  });
});

describe('ocr-find: the bank of a Georgian IBAN', () => {
  it('names the bank by its code from the National Bank of Georgia’s table', () => {
    assert.equal(bankOf('GE29TB0000000000000000'), 'TB');
    assert.equal(bankOf('GE29NB0000000000000000'), 'NB');
    assert.equal(bankOf(EXAMPLE_IBAN), null, 'LW is no bank’s code');
    assert.equal(bankOf('GB33BG0000000000000000'), null, 'only Georgian IBANs');
    assert.equal(bankOf('GE29TB00'), null);
    assert.equal(GE_BANKS.length, 21);
    assert.equal(new Set(GE_BANKS).size, GE_BANKS.length);
  });
});

describe('ocr-find: dates', () => {
  it('finds dates as written, and flags the ones whose day and month could be swapped', () => {
    assert.deepEqual(found('გაცემის თარიღი: 25.12.2025, ვადა 2026-03-04\nDue 03/04/2026 or 4.4.26'), [
      ['date', '25.12.2025', 'format'],
      ['date', '2026-03-04', 'format'],
      ['date', '03/04/2026', 'ambiguous'],
      ['date', '4.4.26', 'format'],
    ]);
  });

  it('finds dates with month names in Georgian and English', () => {
    assert.deepEqual(found('2026 წლის 3 დეკემბერი, 12 მარტს 2025, 7 May 2024, March 12, 2025'), [
      ['date', '2026 წლის 3 დეკემბერი', 'format'],
      ['date', '12 მარტს 2025', 'format'],
      ['date', '7 May 2024', 'format'],
      ['date', 'March 12, 2025', 'format'],
    ]);
  });

  it('skips impossible dates, times and parts of longer numbers', () => {
    assert.deepEqual(found('32.01.2025 29.02.2025 15:30 1.2.3.4 12.10.2025.5'), []);
    assert.deepEqual(found('29.02.2024'), [['date', '29.02.2024', 'format']], 'a leap day');
  });
});

describe('ocr-find: amounts', () => {
  it('takes a number right after an amount’s label as an amount, without a currency (the models have no ₾)', () => {
    assert.deepEqual(found('დანიშნულება: ხელშეკრულება, თანხა 1 250,00 Ü\nTotal: 12.50\nAmount 500\nსულ: 45,90'), [
      ['amount', '1 250,00', 'format'],
      ['amount', '12.50', 'format'],
      ['amount', '500', 'format'],
      ['amount', '45,90', 'format'],
    ]);
    assert.deepEqual(findAmounts('Amount: 500 USD').map((item) => item.value), ['500 USD'], 'a currency beside it: once, with the currency');
  });

  it('keeps labelled amounts high-precision: no counts, no parts of words or dates, no long numbers', () => {
    // "სულ" and "Total" also count days and items: with them, only an amount with tetri or cents counts.
    for (const text of ['სულ 3 დღე', 'Total 2 items', 'გამოსულ 12.50', 'Sum 12.10.2025', 'თანხის ოდენობა 300', 'Amount 12345678']) {
      assert.deepEqual(findAmounts(text), [], text);
    }
    assert.deepEqual(found('თანხა 11111111111'), [['digits', '11111111111', 'format']], 'an 11-digit number stays a masked number');
  });

  it('finds amounts with lari, dollars and euros, symbol or code, either side', () => {
    assert.deepEqual(found('სულ: 1 250.50 ₾, ₾12, 30 ლარი, 5,00 ლ.\nTotal GEL 99.90; $ 12.99, 12,99 €, 100 USD, EUR 7'), [
      ['amount', '1 250.50 ₾', 'format'],
      ['amount', '₾12', 'format'],
      ['amount', '30 ლარი', 'format'],
      ['amount', '5,00 ლ.', 'format'],
      ['amount', 'GEL 99.90', 'format'],
      ['amount', '$ 12.99', 'format'],
      ['amount', '12,99 €', 'format'],
      ['amount', '100 USD', 'format'],
      ['amount', 'EUR 7', 'format'],
    ]);
  });

  it('takes a large amount as an amount, not a phone number', () => {
    assert.deepEqual(found('500 000 000 ₾'), [['amount', '500 000 000 ₾', 'format']]);
  });
});

describe('ocr-find: 9- and 11-digit numbers', () => {
  it('calls an 11-digit number a personal number only beside its label, on its line or the line above', () => {
    assert.deepEqual(found('პირადი ნომერი: 11111111111'), [['personal', '11111111111', 'format']]);
    assert.deepEqual(found('Personal No.\n11111111111'), [['personal', '11111111111', 'format']]);
    assert.deepEqual(found('პ/ნ 11111111111'), [['personal', '11111111111', 'format']]);
    assert.deepEqual(found('შეკვეთა 11111111111'), [['digits', '11111111111', 'format']], 'by its form only');
  });

  it('calls a 9-digit number an identification code only beside its label', () => {
    assert.deepEqual(found('ს/კ 400000000'), [['company', '400000000', 'format']]);
    assert.deepEqual(found('საიდენტიფიკაციო კოდი: 200000000'), [['company', '200000000', 'format']]);
    assert.deepEqual(found('Identification code 400000000'), [['company', '400000000', 'format']]);
    assert.deepEqual(found('ინვოისი 400000000'), [['digits', '400000000', 'format']]);
    assert.deepEqual(found('პირადი ნომერი: 400000000'), [['digits', '400000000', 'format']], 'a label for the other kind does not count');
  });

  it('leaves alone digits inside longer numbers, IBANs, phones and decimals', () => {
    assert.deepEqual(found('1234567890\n123456789012\n1234567890.12\n12345678901.5'), []);
    assert.deepEqual(found('+995 555 000 000'), [['phone', '+995 555 000 000', 'format']]);
    assert.deepEqual(found('IBAN GE73LW0000000123456789').map(([kind]) => kind), ['iban']);
  });

  it('hides all but the last four digits of a number that may be a personal one', () => {
    assert.equal(maskNumber('00000001234'), '•••••••1234');
  });
});

describe('ocr-find: number plates', () => {
  it('finds plates in the standard car format, two letters, three digits, two letters', () => {
    assert.deepEqual(found('მანქანა AB-123-CD, TB 777 BG და AA123AA'), [
      ['plate', 'AB-123-CD', 'format'],
      ['plate', 'TB 777 BG', 'format'],
      ['plate', 'AA123AA', 'format'],
    ]);
    assert.deepEqual(found('AB-1234-CD ab-123-cd XAB-123-CD'), []);
  });
});

describe('ocr-find: no value is found twice', () => {
  it('lets each part of the text belong to one value', () => {
    const values = findValues('25.12.2025 1 250 ₾ ს/კ 400000000 AB-123-CD info@example.ge GE73LW0000000123456789');
    const spans = values.map((item) => [item.start, item.end]).sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < spans.length; i += 1) assert.ok(spans[i][0] >= spans[i - 1][1], JSON.stringify(spans));
    assert.deepEqual(values.map((item) => item.kind), ['date', 'amount', 'company', 'plate', 'email', 'iban']);
  });
});

/** A valid IBAN of a registered format, check digits computed: synthetic. @param {string} country @param {string} bban */
function makeIban(country, bban) {
  for (let check = 2; check < 99; check += 1) {
    const iban = `${country}${String(check).padStart(2, '0')}${bban}`;
    if (ibanChecks(iban)) return iban;
  }
  throw new Error(`no check digits for ${country} ${bban}`);
}

describe('ocr-find: an IBAN is checked against its country’s registered format (R2)', () => {
  it('knows every country of the ISO 13616 registry, with lengths from 15 to 33', () => {
    assert.equal(IBAN_FORMATS.size, 89);
    assert.equal(IBAN_FORMATS.get('GE')?.length, 22);
    assert.equal(IBAN_FORMATS.get('DE')?.length, 22);
    assert.equal(IBAN_FORMATS.get('NO')?.length, 15);
    assert.equal(IBAN_FORMATS.get('RU')?.length, 33);
    assert.deepEqual(IBAN_FORMATS.get('GB')?.slice(4, 9), ['letter', 'letter', 'letter', 'letter', 'digit']);
  });

  it('never verifies a country code the registry doesn’t list, a wrong length or a letter where the format has a digit', () => {
    assert.equal(judgeIban(['XX86ABCDEFGHIJK']).status, 'failed', 'XX is no country in the registry');
    const de = makeIban('DE', '123456781234567890');
    assert.equal(judgeIban([de]).status, 'verified');
    for (let at = 4; at < de.length; at += 1) {
      assert.notEqual(judgeIban([de.slice(0, at) + de.slice(at + 1)]).status, 'verified', `dropped at ${at}`);
      assert.notEqual(judgeIban([de.slice(0, at) + '7' + de.slice(at)]).status, 'verified', `added at ${at}`);
    }
    // A German BBAN is all digits: an O for a 0 is a look-alike to repair, never part of a value that passes as read.
    const withO = de.replace(/0/, 'O');
    assert.equal(ibanChecks(withO), false);
    assert.deepEqual(judgeIban([withO]), { kind: 'iban', value: de, status: 'repaired' });
  });

  it('keeps passing published examples of other countries', () => {
    for (const iban of ['GB82WEST12345698765432', 'DE89370400440532013000', 'FR1420041010050500013M02606', 'NO9386011117947']) assert.equal(judgeIban([iban]).status, 'verified', iban);
  });
});

describe('ocr-find: a run of digits is not turned into a Georgian IBAN (R3)', () => {
  it('needs a letter read in the bank code before taking 66… for GE', () => {
    // A reference number of 22 digits starting 66: mod 97 passed one of its spellings about once in 97.
    for (let i = 0; i < 300; i += 1) {
      const digits = `66${String(i).padStart(4, '0')}${'0123456789012345'}`;
      assert.equal(judgeIban([digits, digits]).status, 'failed', digits);
    }
    assert.deepEqual(judgeIban(['6673 LW00 0000 0123 4567 89']), { kind: 'iban', value: EXAMPLE_IBAN, status: 'repaired' }, 'letters in the bank code: GE read as 66');
  });

  it('names the bank only when the country and bank code were read as they are', () => {
    const tb = makeIban('GE', 'TB0000000000000001');
    assert.equal(bankShown(judgeIban([tb]), [tb]), 'TB', 'verified');
    const zeroRead = tb.slice(0, 6) + 'O' + tb.slice(7);
    assert.equal(bankShown(judgeIban([zeroRead]), [zeroRead]), 'TB', 'repaired in the account digits only');
    const guessedCode = tb.slice(0, 4) + '7B' + tb.slice(6);
    assert.equal(judgeIban([guessedCode]).status, 'repaired');
    assert.equal(bankShown(judgeIban([guessedCode]), [guessedCode]), null, 'the bank code itself was guessed');
    assert.equal(bankShown({ value: tb, status: 'failed' }, [tb]), null);
  });
});

/** A valid card number of a network, synthetic: `prefix`, digits, then the Luhn digit. @param {string} prefix @param {number} length */
function makeCard(prefix, length) {
  const body = prefix + '0'.repeat(length - prefix.length - 2) + '1';
  for (let digit = 0; digit < 10; digit += 1) if (luhnChecks(body + digit)) return body + digit;
  throw new Error('no Luhn digit');
}

describe('ocr-find: a card number needs a network’s digits and two readings (R1)', () => {
  it('calls a run a card number only for a network’s first digits at one of its lengths', () => {
    assert.ok(cardShaped(makeCard('4', 16)) && cardShaped(makeCard('51', 16)) && cardShaped(makeCard('2221', 16)) && cardShaped(makeCard('37', 15)));
    assert.equal(cardShaped(makeCard('4', 15)), false, 'Visa has no 15-digit numbers: a 16-digit one with a digit dropped');
    assert.equal(cardShaped(makeCard('37', 16)), false);
    assert.equal(cardShaped(makeCard('9', 16)), false, 'no network starts with 9');
    assert.ok(CARD_RANGES.every(([from, to, lengths]) => from.length === to.length && from <= to && lengths.every((n) => n >= 13 && n <= 19)));
  });

  it('is "verified" only when two readings agree, "once" in one reading, and a number of no network is named by its digits', () => {
    const card = '4111111111111111';
    assert.deepEqual(judgeCard([card, card]), { kind: 'card', value: card, status: 'verified' });
    assert.deepEqual(judgeCard([card]), { kind: 'card', value: card, status: 'once' }, 'Luhn lets one wrong number in ten through');
    assert.deepEqual(judgeCard([card, 'GARBLED']), { kind: 'card', value: card, status: 'once' });
    assert.deepEqual(judgeCard([card, '4111111111111129']), { kind: 'card', value: card, status: 'failed' }, 'two readings that pass with different numbers');
    const reference = '9876543210987654';
    assert.deepEqual(judgeCard([reference, reference]), { kind: 'digits', value: reference, status: 'format' });
    assert.equal(judgeCard(['1ZA6DTB766873583']), null, 'letters and digits no network uses: no value');
  });

  it('never labels a 16-digit card read with a digit dropped as verified, repaired or once', () => {
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) % 10;
    let labelled = 0;
    for (let i = 0; i < 2000; i += 1) {
      const body = `4${Array.from({ length: 14 }, random).join('')}`;
      const card = body + [...'0123456789'].find((digit) => luhnChecks(body + digit));
      const at = 1 + (i % 15);
      const dropped = card.slice(0, at) + card.slice(at + 1);
      const judged = judgeCard([dropped, dropped]);
      if (judged && ['verified', 'repaired', 'once'].includes(judged.status)) labelled += 1;
    }
    assert.equal(labelled, 0);
  });
});

describe('ocr-find: what a failed value shows (R10), masking (R11) and a cut list of spellings (R12)', () => {
  it('shows a failed value as first read, never empty and never with the label of a second reading', () => {
    assert.deepEqual(judgeCard(['4111 1111 1111 1112', '']), { kind: 'card', value: '4111111111111112', status: 'failed' });
    assert.deepEqual(judgeIban(['GE73 LW00 0000 0123 4567 88', 'IBANGE73LW0000000123456788']), { kind: 'iban', value: 'GE73LW0000000123456788', status: 'failed' });
    assert.deepEqual(judgeIban(['GE73 LWOO 0000 0123 4567 89', 'IBANGE73LW0000000123456789']), { kind: 'iban', value: EXAMPLE_IBAN, status: 'verified' }, 'a label read onto the second reading is left out');
  });

  it('masks every character but the last four, letters too', () => {
    assert.equal(maskCard('41111112O1111111'), '•••• •••• •••• 1111');
    assert.equal(maskCard('4111111111111111'), '•••• •••• •••• 1111');
  });

  it('repairs nothing when the spellings would be more than MAX_CANDIDATES (a cut list may miss the true value)', () => {
    assert.deepEqual(spellings('TTTTTTTTT', () => 'digit'), [], '2^9 spellings');
    assert.equal(spellings('TTTTTTTT', () => 'digit').length, MAX_CANDIDATES, '2^8 is still judged');
    assert.equal(judgeIban(['GE05TBTTTTTTTTT1157239']).status, 'failed');
  });
});

describe('ocr-find: speed on long words (R13)', () => {
  it('finds an email in a long word in one pass, not one per character', () => {
    const word = 'a'.repeat(50_000);
    const started = performance.now();
    assert.deepEqual(findValues(`${word} ${word}@example.org`).map((item) => item.kind), ['email']);
    // Measured on the Mac: 3.9 s before the fix, a few milliseconds after. Generous for CI (about 3x slower).
    assert.ok(performance.now() - started < 1000, `${Math.round(performance.now() - started)} ms`);
  });
});
