'use strict';

const crypto = require('node:crypto');
const { parseAmountToCents } = require('./money');
const { todayISO } = require('./finance');

/**
 * Configurable Sri Lankan bank SMS parser.
 * - Filters out OTPs / security verification codes before storing.
 * - Extracts bank, amount (integer cents), currency, merchant, date, reference, type.
 * - Never silently discards unknown messages — sends them to pending_review.
 */

const BANK_RULES = [
  { name: 'Bank of Ceylon (BOC)', pattern: /\b(boc|bank of ceylon)\b/i },
  { name: "People's Bank", pattern: /\b(people'?s bank|peoplesbank)\b/i },
  { name: 'Commercial Bank', pattern: /\b(commercial bank|combank|com bank)\b/i },
  { name: 'Hatton National Bank (HNB)', pattern: /\b(hnb|hatton national)\b/i },
  { name: 'Sampath Bank', pattern: /\b(sampath|vishwa)\b/i },
  { name: 'National Savings Bank (NSB)', pattern: /\b(nsb|national savings)\b/i },
  { name: 'Seylan Bank', pattern: /\b(seylan)\b/i },
  { name: 'NDB Bank', pattern: /\b(ndb|national development)\b/i },
  { name: 'DFCC Bank', pattern: /\b(dfcc)\b/i },
  { name: 'Nations Trust Bank', pattern: /\b(ntb|nations trust|amex)\b/i },
  { name: 'HSBC Sri Lanka', pattern: /\b(hsbc)\b/i },
  { name: 'Standard Chartered', pattern: /\b(standard chartered|scb)\b/i },
  { name: 'Union Bank', pattern: /\b(union bank)\b/i },
  { name: 'Cargills Bank', pattern: /\b(cargills bank)\b/i },
  { name: 'Amana Bank', pattern: /\b(amana bank|amana)\b/i },
  { name: 'FriMi', pattern: /\b(frimi)\b/i },
  { name: 'Dialog Finance (Genie)', pattern: /\b(genie|dialog finance)\b/i },
];

const OTP_PATTERN = /\b(otp|one[\s-]?time password|verification code|security code|do not share|pin is|passcode)\b/i;

const AMOUNT_PATTERNS = [
  /\b(LKR|Rs\.?|USD|EUR|GBP|AUD|INR|SGD|AED)\s*([0-9][0-9,]*(?:\.\d{1,2})?)/i,
  /([0-9][0-9,]*(?:\.\d{1,2})?)\s*(LKR|Rs\.?|USD|EUR|GBP|AUD|INR)/i,
];

const REF_PATTERNS = [
  /\b(?:ref(?:erence)?(?:\s*no\.?)?|txn(?:\s*id)?|rrn|trace)\s*[:#-]?\s*([A-Z0-9-]{4,32})/i,
];

const MERCHANT_PATTERNS = [
  /\bat\s+([A-Za-z0-9 &'.\-/]{2,45}?)(?:\s+on\s+|\s+ref\b|\s+avl\b|\s+bal\b|\.|$)/i,
  /\bto\s+([A-Za-z0-9 &'.\-/]{2,45}?)(?:\s+on\s+|\s+ref\b|\s+avl\b|\s+bal\b|\.|$)/i,
  /\bfrom\s+([A-Za-z0-9 &'.\-/]{2,45}?)(?:\s+on\s+|\s+ref\b|\s+avl\b|\s+bal\b|\.|$)/i,
  /\bmerchant\s*[:\-]\s*([A-Za-z0-9 &'.\-/]{2,45}?)(?:\s+on\s+|\.|$)/i,
];

const DATE_PATTERNS = [
  /\b(\d{4})-(\d{2})-(\d{2})\b/,
  /\b(\d{2})\/(\d{2})\/(\d{4})\b/,
  /\b(\d{2})-(\d{2})-(\d{4})\b/,
];

function normalizeCurrency(raw) {
  if (!raw) return 'LKR';
  const up = raw.toUpperCase().replace('.', '');
  if (up === 'RS' || up === 'LKR') return 'LKR';
  return up;
}

function extractDate(text) {
  let m = DATE_PATTERNS[0].exec(text);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = DATE_PATTERNS[1].exec(text) || DATE_PATTERNS[2].exec(text);
  if (m) {
    const d = Number(m[1]);
    const mo = Number(m[2]);
    const y = Number(m[3]);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }
  return todayISO();
}

function detectTxType(text) {
  if (/\b(refund|reversed|reversal|cashback)\b/i.test(text)) return 'refund';
  if (/\b(credited|credit alert|received|salary|deposit(?:ed)?|interest)\b/i.test(text) && !/\bcredit card\b/i.test(text)) {
    return 'income';
  }
  if (/\b(transfer(?:red)? to your|own account|self transfer)\b/i.test(text)) return 'transfer';
  if (/\b(debited|debit|spent|paid|payment|purchase|pos|withdrawn|withdrawal|atm|charged|txn|sent)\b/i.test(text)) {
    return 'expense';
  }
  if (/\bcredited\b/i.test(text)) return 'income';
  return null;
}

function sanitizeMessage(text) {
  return String(text || '')
    .trim()
    .replace(/\b\d{4,8}\b(?=\s*(?:is your|as your|otp|code))/gi, '[REDACTED]')
    .slice(0, 1000);
}

function parseBankSms(rawText, bankHint = null) {
  const clean = String(rawText || '').trim();
  if (!clean) {
    return {
      blocked: true,
      reason: 'Empty message.',
      confidence: 0,
    };
  }

  if (OTP_PATTERN.test(clean) && !/\b(debited|credited|purchase|paid|withdrawn|spent|pos|transfer)\b/i.test(clean)) {
    return {
      blocked: true,
      is_otp: true,
      reason: 'OTP / verification message detected and blocked for your privacy. FINORA never stores OTPs.',
      confidence: 0,
    };
  }

  let bankName = bankHint ? String(bankHint).trim() : null;
  if (!bankName) {
    const matched = BANK_RULES.find((r) => r.pattern.test(clean));
    if (matched) bankName = matched.name;
  }

  let currency = 'LKR';
  let amountCents = null;
  let amountMatched = false;

  for (const pat of AMOUNT_PATTERNS) {
    const m = pat.exec(clean);
    if (m) {
      const isFirstCurrency = /^[A-Za-z]/.test(m[1]);
      const curRaw = isFirstCurrency ? m[1] : m[2];
      const numRaw = isFirstCurrency ? m[2] : m[1];
      try {
        amountCents = parseAmountToCents(numRaw);
        currency = normalizeCurrency(curRaw);
        amountMatched = true;
        break;
      } catch {
        // continue checking other patterns
      }
    }
  }

  const txType = detectTxType(clean);
  let ref = null;
  for (const pat of REF_PATTERNS) {
    const m = pat.exec(clean);
    if (m) {
      ref = m[1];
      break;
    }
  }

  let merchant = null;
  for (const pat of MERCHANT_PATTERNS) {
    const m = pat.exec(clean);
    if (m) {
      merchant = m[1].trim().replace(/\s+/g, ' ');
      break;
    }
  }

  const txDate = extractDate(clean);

  // Confidence score (0-100)
  let confidence = 0;
  if (bankName) confidence += 25;
  if (amountMatched) confidence += 35;
  if (txType) confidence += 20;
  if (merchant) confidence += 10;
  if (ref) confidence += 10;

  const messageHash = crypto.createHash('sha256').update(clean.toLowerCase().replace(/\s+/g, ' ')).digest('hex');

  return {
    blocked: false,
    is_otp: false,
    raw_text_sanitized: sanitizeMessage(clean),
    message_hash: messageHash,
    bank_name: bankName || 'Unknown Bank',
    tx_type: txType || 'expense',
    amount_cents: amountCents,
    currency,
    merchant: merchant || '',
    tx_date: txDate,
    reference_number: ref || '',
    confidence,
    needs_review: confidence < 60 || !amountMatched || !txType,
    reason: !amountMatched
      ? 'Could not confidently extract transaction amount.'
      : !txType
        ? 'Could not determine if this is income, expense, or transfer.'
        : confidence < 60
          ? 'Low parsing confidence — please review before saving.'
          : null,
  };
}

function suggestCategoryId(db, userId, merchantText, kind = 'expense') {
  if (!merchantText) return null;
  const hay = String(merchantText).toLowerCase();
  const rules = db.prepare(`
    SELECT r.merchant_key, r.category_id
    FROM merchant_rules r
    JOIN categories c ON c.id = r.category_id
    WHERE r.user_id = ? AND c.kind = ?
    ORDER BY LENGTH(r.merchant_key) DESC
  `).all(userId, kind);

  for (const r of rules) {
    if (hay.includes(r.merchant_key.toLowerCase())) {
      return r.category_id;
    }
  }
  return null;
}

function detectDuplicate(db, userId, parsed) {
  const byHash = db.prepare(`
    SELECT id FROM sms_ingestion_events
    WHERE user_id = ? AND message_hash = ? AND status = 'imported'
    LIMIT 1
  `).get(userId, parsed.message_hash);
  if (byHash) return { duplicate: true, reason: 'Identical SMS already imported.' };

  if (parsed.reference_number) {
    const byRef = db.prepare(`
      SELECT id FROM transactions
      WHERE user_id = ? AND reference_number = ?
      LIMIT 1
    `).get(userId, parsed.reference_number);
    if (byRef) return { duplicate: true, reason: `Transaction with reference "${parsed.reference_number}" already exists.` };
  }

  if (parsed.amount_cents && parsed.tx_date && parsed.merchant) {
    const byTuple = db.prepare(`
      SELECT id FROM transactions
      WHERE user_id = ? AND amount_cents = ? AND tx_date = ? AND LOWER(COALESCE(merchant, '')) = LOWER(?)
      LIMIT 1
    `).get(userId, parsed.amount_cents, parsed.tx_date, parsed.merchant);
    if (byTuple) return { duplicate: true, reason: 'Matching amount, date, and merchant already exists.' };
  }

  return { duplicate: false, reason: null };
}

module.exports = {
  BANK_RULES,
  parseBankSms,
  suggestCategoryId,
  detectDuplicate,
};
