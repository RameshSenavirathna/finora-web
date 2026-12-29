'use strict';

/**
 * Strict integer-cents monetary utilities.
 * Never uses floating-point arithmetic for balances or totals.
 *
 * Exchange rates are stored as integer "rate_micros":
 * 1 unit of foreign currency = (rate_micros / 1_000_000) units of target currency.
 * Example: 1 USD = 300.50 LKR -> rate_micros = 300_500_000.
 */

const AMOUNT_RE = /^(-)?(\d{1,12})(?:\.(\d{1,2}))?$/;
const RATE_RE = /^(\d{1,9})(?:\.(\d{1,6}))?$/;
const MAX_SAFE_CENTS = 9_000_000_000_000_00; // 9 trillion units (well inside MAX_SAFE_INTEGER)

function parseAmountToCents(input, { allowZero = false, allowNegative = false } = {}) {
  if (input === null || input === undefined) {
    throw new Error('Amount is required.');
  }

  let raw;
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) {
      throw new Error('Amount must be a finite number.');
    }
    raw = input.toFixed(2);
  } else {
    raw = String(input).trim().replaceAll(',', '').replace(/^(?:LKR|Rs\.?|USD|EUR|GBP|AUD|INR|SGD|AED)\s*/i, '');
  }

  const match = AMOUNT_RE.exec(raw);
  if (!match) {
    throw new Error('Invalid amount format. Use up to 2 decimal places (e.g., 1250.50).');
  }

  const isNeg = Boolean(match[1]);
  const whole = Number(match[2]);
  const fracStr = (match[3] || '').padEnd(2, '0');
  const frac = Number(fracStr);

  const absCents = whole * 100 + frac;
  if (absCents > MAX_SAFE_CENTS) {
    throw new Error('Amount exceeds maximum supported limit.');
  }

  const cents = isNeg && absCents > 0 ? -absCents : absCents;
  if (!allowNegative && cents < 0) {
    throw new Error('Amount cannot be negative.');
  }
  if (!allowZero && cents === 0) {
    throw new Error('Amount must be greater than zero.');
  }
  return cents;
}

function parseRateToMicros(input) {
  if (input === null || input === undefined) {
    throw new Error('Exchange rate is required.');
  }
  const raw = typeof input === 'number'
    ? (Number.isFinite(input) ? input.toFixed(6) : '')
    : String(input).trim().replaceAll(',', '');

  const match = RATE_RE.exec(raw);
  if (!match) {
    throw new Error('Invalid exchange rate. Use a positive number with up to 6 decimal places.');
  }
  const whole = BigInt(match[1]);
  const frac = BigInt((match[2] || '').padEnd(6, '0'));
  const micros = Number(whole * 1_000_000n + frac);
  if (!Number.isSafeInteger(micros) || micros <= 0) {
    throw new Error('Exchange rate must be greater than zero.');
  }
  return micros;
}

/**
 * Convert cents using integer BigInt arithmetic with half-away-from-zero rounding.
 */
function convertCentsWithRateMicros(cents, rateMicros) {
  if (!Number.isSafeInteger(cents)) {
    throw new Error('cents must be a safe integer.');
  }
  if (!Number.isSafeInteger(rateMicros) || rateMicros <= 0) {
    throw new Error('rateMicros must be a positive safe integer.');
  }
  const num = BigInt(cents) * BigInt(rateMicros);
  const denom = 1_000_000n;
  const isNeg = num < 0n;
  const absNum = isNeg ? -num : num;
  const rounded = (absNum + denom / 2n) / denom;
  return Number(isNeg ? -rounded : rounded);
}

function formatCentsPlain(cents) {
  const safe = Number.isSafeInteger(cents) ? cents : Math.trunc(Number(cents) || 0);
  const isNeg = safe < 0;
  const abs = Math.abs(safe);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  return `${isNeg ? '-' : ''}${whole}.${frac}`;
}

function formatCentsDisplay(cents, currency = 'LKR') {
  const safe = Number.isSafeInteger(cents) ? cents : Math.trunc(Number(cents) || 0);
  const isNeg = safe < 0;
  const abs = Math.abs(safe);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  const grouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const prefix = currency === 'LKR' ? 'Rs.' : currency;
  return `${isNeg ? '-' : ''}${prefix} ${grouped}.${frac}`;
}

function assertIntegerCents(val, label = 'amount_cents') {
  if (!Number.isSafeInteger(val)) {
    throw new Error(`${label} must be an integer number of cents.`);
  }
  return val;
}

module.exports = {
  parseAmountToCents,
  parseRateToMicros,
  convertCentsWithRateMicros,
  formatCentsPlain,
  formatCentsDisplay,
  assertIntegerCents,
};
