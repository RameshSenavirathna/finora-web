'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');
const {
  ROOT_DIR,
  CONFIG,
  SUPPORTED_CURRENCIES,
  CURRENCY_CODES,
  ACCOUNT_TYPES,
  ACCOUNT_TYPE_MAP,
  SRI_LANKAN_BANKS,
} = require('./config');
const {
  parseAmountToCents,
  parseRateToMicros,
  formatCentsPlain,
} = require('./money');
const {
  openDatabase,
  seedUserDefaults,
  logAudit,
  withTransaction,
} = require('./db');
const {
  hashPassword,
  verifyPassword,
  createSession,
  getSessionUser,
  deleteSession,
  purgeExpiredSessions,
  parseCookies,
  buildSessionCookie,
  buildClearSessionCookie,
  createRateLimiter,
} = require('./auth');
const {
  parseISODate,
  todayISO,
  computeAccountBalances,
  computeBudgetsStatus,
  computeGoalsProgress,
  computeDashboard,
} = require('./finance');
const {
  parseBankSms,
  suggestCategoryId,
  detectDuplicate,
} = require('./smsParser');
const {
  UPDATE_MESSAGES,
  generateWeeklyReportForUser,
  replyAsMissFinoraAsync,
} = require('./assistant');
const { getSmtpConfig } = require('./mailer');
const { getPublicAiStatus } = require('./aiProvider');

const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self';"
  );
}

function sendJson(res, status, data, extraHeaders = {}) {
  setSecurityHeaders(res);
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, status, message, details = undefined) {
  sendJson(res, status, details ? { error: message, details } : { error: message });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > CONFIG.MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (total === 0) return resolve({});
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        const parsed = JSON.parse(text);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(Object.assign(new Error('JSON body must be an object.'), { status: 400 }));
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('Invalid JSON payload.'), { status: 400 }));
      }
    });
    req.on('error', () => reject(Object.assign(new Error('Failed to read request.'), { status: 400 })));
  });
}

function sanitizeUser(u) {
  return {
    id: u.id,
    email: u.email,
    display_name: u.display_name,
    preferred_currency: u.preferred_currency,
    country: u.country,
    timezone: u.timezone,
    monthly_income_cents: u.monthly_income_cents,
    salary_day: u.salary_day,
    theme: u.theme,
    privacy_mode: Boolean(u.privacy_mode),
    onboarding_completed: Boolean(u.onboarding_completed),
    tour_completed: Boolean(u.tour_completed),
    weekly_report_enabled: u.weekly_report_enabled === undefined ? true : Boolean(u.weekly_report_enabled),
    email_reports_enabled: Boolean(u.email_reports_enabled),
    created_at: u.created_at,
  };
}

function csvCell(val) {
  const s = val === null || val === undefined ? '' : String(val);
  // Mitigate spreadsheet formula injection.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

function parsePositiveInt(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

function assertOwnedAccount(db, userId, accountId, label = 'account') {
  const id = parsePositiveInt(accountId);
  if (!id) throw Object.assign(new Error(`Valid ${label} is required.`), { status: 400 });
  const row = db.prepare('SELECT id, currency, account_type, name FROM accounts WHERE id = ? AND user_id = ?').get(id, userId);
  if (!row) throw Object.assign(new Error(`Selected ${label} was not found.`), { status: 404 });
  return row;
}

function assertOwnedCategory(db, userId, categoryId) {
  if (categoryId === null || categoryId === undefined || categoryId === '') return null;
  const id = parsePositiveInt(categoryId);
  if (!id) throw Object.assign(new Error('Invalid category ID.'), { status: 400 });
  const row = db.prepare('SELECT id, kind, name FROM categories WHERE id = ? AND user_id = ?').get(id, userId);
  if (!row) throw Object.assign(new Error('Selected category was not found.'), { status: 404 });
  return row;
}

/**
 * Shared validator used by BOTH POST (create) and PUT (edit) transactions.
 */
function validateTransactionPayload(db, userId, body) {
  const txType = String(body.tx_type || '').trim().toLowerCase();
  if (!['income', 'expense', 'transfer', 'refund'].includes(txType)) {
    throw Object.assign(new Error('Transaction type must be income, expense, transfer, or refund.'), { status: 400 });
  }

  let amountCents;
  if (body.amount_cents !== undefined && body.amount_cents !== null && body.amount === undefined) {
    if (!Number.isSafeInteger(body.amount_cents) || body.amount_cents <= 0) {
      throw Object.assign(new Error('Amount must be a positive integer number of cents.'), { status: 400 });
    }
    amountCents = body.amount_cents;
  } else {
    try {
      amountCents = parseAmountToCents(body.amount);
    } catch (err) {
      throw Object.assign(new Error(err.message), { status: 400 });
    }
  }

  const txDate = String(body.tx_date || '').trim();
  if (!parseISODate(txDate)) {
    throw Object.assign(new Error('Valid transaction date (YYYY-MM-DD) is required.'), { status: 400 });
  }

  const txTimeRaw = body.tx_time ? String(body.tx_time).trim() : null;
  if (txTimeRaw && !/^\d{2}:\d{2}(:\d{2})?$/.test(txTimeRaw)) {
    throw Object.assign(new Error('Time must be in HH:MM format.'), { status: 400 });
  }

  const account = assertOwnedAccount(db, userId, body.account_id, 'account');
  let toAccount = null;
  let category = null;

  if (txType === 'transfer') {
    if (!body.to_account_id) {
      throw Object.assign(new Error('Destination account is required for transfers.'), { status: 400 });
    }
    toAccount = assertOwnedAccount(db, userId, body.to_account_id, 'destination account');
    if (toAccount.id === account.id) {
      throw Object.assign(new Error('Source and destination accounts must be different.'), { status: 400 });
    }
    if (toAccount.currency !== account.currency) {
      throw Object.assign(new Error('Cross-currency transfers require matching account currencies in this version.'), { status: 400 });
    }
  } else {
    category = assertOwnedCategory(db, userId, body.category_id);
    if (category) {
      const expectedKind = txType === 'income' ? 'income' : 'expense';
      if (category.kind !== expectedKind) {
        throw Object.assign(new Error(`Category "${category.name}" is for ${category.kind}, not ${txType}.`), { status: 400 });
      }
    }
  }

  const currency = body.currency ? String(body.currency).trim().toUpperCase() : account.currency;
  if (!CURRENCY_CODES.has(currency)) {
    throw Object.assign(new Error('Unsupported currency code.'), { status: 400 });
  }

  const merchant = body.merchant ? String(body.merchant).trim().slice(0, 120) : '';
  const description = body.description ? String(body.description).trim().slice(0, 240) : '';
  const referenceNumber = body.reference_number ? String(body.reference_number).trim().slice(0, 64) : null;
  const notes = body.notes ? String(body.notes).trim().slice(0, 500) : null;
  const tags = body.tags ? String(body.tags).trim().slice(0, 200) : null;
  const recon = body.reconciliation_status ? String(body.reconciliation_status).trim() : 'cleared';
  if (!['pending', 'cleared', 'reconciled'].includes(recon)) {
    throw Object.assign(new Error('Invalid reconciliation status.'), { status: 400 });
  }

  const source = body.source && ['manual', 'sms', 'csv', 'split'].includes(body.source) ? body.source : 'manual';

  // Optional splits validation
  let splits = null;
  if (Array.isArray(body.splits) && body.splits.length > 0) {
    if (txType !== 'expense') {
      throw Object.assign(new Error('Transaction splitting is supported for expenses.'), { status: 400 });
    }
    let splitSum = 0;
    splits = body.splits.map((s) => {
      let sCents;
      if (s.amount_cents !== undefined && s.amount === undefined) {
        if (!Number.isSafeInteger(s.amount_cents) || s.amount_cents <= 0) {
          throw Object.assign(new Error('Each split amount must be positive.'), { status: 400 });
        }
        sCents = s.amount_cents;
      } else {
        try {
          sCents = parseAmountToCents(s.amount);
        } catch (err) {
          throw Object.assign(new Error(`Split item: ${err.message}`), { status: 400 });
        }
      }
      const sCat = assertOwnedCategory(db, userId, s.category_id);
      if (sCat && sCat.kind !== 'expense') {
        throw Object.assign(new Error(`Split category "${sCat.name}" must be an expense category.`), { status: 400 });
      }
      splitSum += sCents;
      return {
        category_id: sCat ? sCat.id : null,
        amount_cents: sCents,
        description: s.description ? String(s.description).trim().slice(0, 120) : '',
      };
    });
    if (splitSum !== amountCents) {
      throw Object.assign(
        new Error(`Split total (${formatCentsPlain(splitSum)}) must equal transaction amount (${formatCentsPlain(amountCents)}).`),
        { status: 400 }
      );
    }
  }

  return {
    tx_type: txType,
    amount_cents: amountCents,
    currency,
    tx_date: txDate,
    tx_time: txTimeRaw,
    account_id: account.id,
    to_account_id: toAccount ? toAccount.id : null,
    category_id: category ? category.id : null,
    merchant,
    description,
    reference_number: referenceNumber,
    notes,
    tags,
    reconciliation_status: recon,
    source,
    splits,
  };
}

function getTransactionWithDetails(db, userId, txId) {
  const tx = db.prepare(`
    SELECT t.*,
           a.name AS account_name, a.currency AS account_currency, a.account_type,
           ta.name AS to_account_name,
           c.name AS category_name, c.icon AS category_icon
    FROM transactions t
    JOIN accounts a ON a.id = t.account_id
    LEFT JOIN accounts ta ON ta.id = t.to_account_id
    LEFT JOIN categories c ON c.id = t.category_id
    WHERE t.id = ? AND t.user_id = ?
  `).get(txId, userId);
  if (!tx) return null;
  const splits = db.prepare(`
    SELECT s.id, s.category_id, s.amount_cents, s.description,
           c.name AS category_name, c.icon AS category_icon
    FROM transaction_splits s
    LEFT JOIN categories c ON c.id = s.category_id
    WHERE s.transaction_id = ? AND s.user_id = ?
    ORDER BY s.id ASC
  `).all(txId, userId);
  return { ...tx, splits };
}

function maybeLearnMerchantRule(db, userId, merchant, categoryId) {
  if (!merchant || !categoryId) return;
  const key = merchant.trim().toLowerCase().slice(0, 80);
  if (key.length < 3) return;
  db.prepare(`
    INSERT INTO merchant_rules (user_id, merchant_key, category_id, updated_at)
    VALUES (?, ?, ?, datetime('now'))
    ON CONFLICT(user_id, merchant_key)
    DO UPDATE SET category_id = excluded.category_id, updated_at = datetime('now')
  `).run(userId, key, categoryId);
}

function createApp(options = {}) {
  const db = options.db || openDatabase(options.dbPath || CONFIG.DB_PATH);
  const authRateLimit = createRateLimiter({
    windowMs: CONFIG.RATE_LIMIT_WINDOW_MS,
    max: options.rateLimitMaxAuth || CONFIG.RATE_LIMIT_MAX_AUTH,
  });

  function serveStatic(req, res, pathname) {
    let rel = pathname === '/' ? '/index.html' : pathname;
    if (rel.includes('\0') || rel.includes('..')) {
      return sendError(res, 400, 'Bad path.');
    }
    const filePath = path.resolve(PUBLIC_DIR, `.${rel}`);
    if (!filePath.startsWith(PUBLIC_DIR)) {
      return sendError(res, 403, 'Forbidden.');
    }
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      const indexFile = path.join(PUBLIC_DIR, 'index.html');
      if (fs.existsSync(indexFile) && !pathname.startsWith('/api/')) {
        setSecurityHeaders(res);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        fs.createReadStream(indexFile).pipe(res);
        return;
      }
      return sendError(res, 404, 'Not found.');
    }
    const ext = path.extname(filePath).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    setSecurityHeaders(res);
    res.writeHead(200, {
      'Content-Type': mime,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
    });
    fs.createReadStream(filePath).pipe(res);
  }

  async function handleApi(req, res, url) {
    const pathname = url.pathname;
    const method = req.method.toUpperCase();
    const clientIp = req.socket.remoteAddress || 'local';
    const cookies = parseCookies(req.headers.cookie || '');
    const sid = cookies[CONFIG.SESSION_COOKIE];

    // Public metadata
    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { status: 'ok', app: 'FINORA', timezone: CONFIG.DEFAULT_TIMEZONE });
    }

    if (method === 'GET' && pathname === '/api/meta') {
      return sendJson(res, 200, {
        currencies: SUPPORTED_CURRENCIES,
        account_types: ACCOUNT_TYPES,
        banks: SRI_LANKAN_BANKS,
      });
    }

    // Auth routes
    if (method === 'POST' && pathname === '/api/auth/register') {
      const rl = authRateLimit(`reg:${clientIp}`);
      if (!rl.allowed) return sendError(res, 429, `Too many requests. Try again in ${rl.retryAfterSec}s.`);

      const body = await readJsonBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      const displayName = String(body.display_name || '').trim().slice(0, 80);

      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return sendError(res, 400, 'Please enter a valid email address.');
      }
      if (password.length < 8) {
        return sendError(res, 400, 'Password must be at least 8 characters long.');
      }
      if (!displayName) {
        return sendError(res, 400, 'Display name is required.');
      }

      const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
      if (existing) return sendError(res, 409, 'An account with this email already exists.');

      const passwordHash = hashPassword(password);
      const userId = withTransaction(db, () => {
        const info = db.prepare(`
          INSERT INTO users (email, password_hash, display_name, preferred_currency, country, timezone, theme)
          VALUES (?, ?, ?, 'LKR', 'LK', 'Asia/Colombo', 'dark')
        `).run(email, passwordHash, displayName);
        const uid = Number(info.lastInsertRowid);
        seedUserDefaults(db, uid);
        logAudit(db, uid, 'user.register', 'user', uid);
        return uid;
      });

      const session = createSession(db, userId);
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
      return sendJson(res, 201, { user: sanitizeUser(user) }, { 'Set-Cookie': buildSessionCookie(session.token) });
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      const rl = authRateLimit(`login:${clientIp}`);
      if (!rl.allowed) return sendError(res, 429, `Too many attempts. Try again in ${rl.retryAfterSec}s.`);

      const body = await readJsonBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!email || !password) return sendError(res, 400, 'Email and password are required.');

      const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      if (!user || !verifyPassword(password, user.password_hash)) {
        return sendError(res, 401, 'Invalid email or password.');
      }

      purgeExpiredSessions(db);
      const session = createSession(db, user.id);
      logAudit(db, user.id, 'user.login', 'user', user.id);
      return sendJson(res, 200, { user: sanitizeUser(user) }, { 'Set-Cookie': buildSessionCookie(session.token) });
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      if (sid) deleteSession(db, sid);
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildClearSessionCookie() });
    }

    // Require authentication for all remaining API endpoints
    const user = getSessionUser(db, sid);
    if (!user) return sendError(res, 401, 'Please sign in to continue.');

    // User profile & preferences
    if (method === 'GET' && pathname === '/api/me') {
      return sendJson(res, 200, { user: sanitizeUser(user) });
    }

    if (method === 'PATCH' && pathname === '/api/me') {
      const body = await readJsonBody(req);
      const updates = [];
      const params = [];

      if (body.display_name !== undefined) {
        const name = String(body.display_name).trim().slice(0, 80);
        if (!name) return sendError(res, 400, 'Display name cannot be empty.');
        updates.push('display_name = ?');
        params.push(name);
      }
      if (body.preferred_currency !== undefined) {
        const cur = String(body.preferred_currency).trim().toUpperCase();
        if (!CURRENCY_CODES.has(cur)) return sendError(res, 400, 'Unsupported currency.');
        updates.push('preferred_currency = ?');
        params.push(cur);
      }
      if (body.monthly_income !== undefined) {
        try {
          const cents = parseAmountToCents(body.monthly_income, { allowZero: true });
          updates.push('monthly_income_cents = ?');
          params.push(cents);
        } catch (err) {
          return sendError(res, 400, err.message);
        }
      }
      if (body.salary_day !== undefined) {
        if (body.salary_day === null || body.salary_day === '') {
          updates.push('salary_day = NULL');
        } else {
          const d = Number(body.salary_day);
          if (!Number.isInteger(d) || d < 1 || d > 31) return sendError(res, 400, 'Salary day must be between 1 and 31.');
          updates.push('salary_day = ?');
          params.push(d);
        }
      }
      if (body.theme !== undefined) {
        if (!['dark', 'light'].includes(body.theme)) return sendError(res, 400, 'Theme must be dark or light.');
        updates.push('theme = ?');
        params.push(body.theme);
      }
      if (body.privacy_mode !== undefined) {
        updates.push('privacy_mode = ?');
        params.push(body.privacy_mode ? 1 : 0);
      }
      if (body.onboarding_completed !== undefined) {
        updates.push('onboarding_completed = ?');
        params.push(body.onboarding_completed ? 1 : 0);
      }
      if (body.tour_completed !== undefined) {
        updates.push('tour_completed = ?');
        params.push(body.tour_completed ? 1 : 0);
      }
      if (body.weekly_report_enabled !== undefined) {
        updates.push('weekly_report_enabled = ?');
        params.push(body.weekly_report_enabled ? 1 : 0);
      }
      if (body.email_reports_enabled !== undefined) {
        updates.push('email_reports_enabled = ?');
        params.push(body.email_reports_enabled ? 1 : 0);
      }

      if (updates.length > 0) {
        updates.push("updated_at = datetime('now')");
        params.push(user.id);
        db.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).run(...params);
        logAudit(db, user.id, 'user.update_profile', 'user', user.id);
      }

      const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
      return sendJson(res, 200, { user: sanitizeUser(fresh) });
    }

    if (method === 'DELETE' && pathname === '/api/me') {
      const body = await readJsonBody(req);
      const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(user.id);
      if (!row || !verifyPassword(String(body.password || ''), row.password_hash)) {
        return sendError(res, 403, 'Password confirmation is required to delete your account.');
      }
      db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildClearSessionCookie() });
    }

    // Dashboard
    if (method === 'GET' && pathname === '/api/dashboard') {
      const period = url.searchParams.get('period') || 'this_month';
      const start = url.searchParams.get('start') || null;
      const end = url.searchParams.get('end') || null;
      const data = computeDashboard(db, user.id, {
        period,
        start,
        end,
        baseCurrency: user.preferred_currency,
      });
      return sendJson(res, 200, data);
    }

    // Accounts
    if (method === 'GET' && pathname === '/api/accounts') {
      const includeArchived = url.searchParams.get('include_archived') === '1';
      const resData = computeAccountBalances(db, user.id, {
        includeArchived,
        baseCurrency: user.preferred_currency,
      });
      return sendJson(res, 200, resData);
    }

    if (method === 'POST' && pathname === '/api/accounts') {
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim().slice(0, 80);
      if (!name) return sendError(res, 400, 'Account name is required.');
      const accountType = String(body.account_type || 'savings').trim();
      if (!ACCOUNT_TYPE_MAP.has(accountType)) return sendError(res, 400, 'Invalid account type.');
      const bankName = String(body.bank_name || (accountType === 'cash' ? 'Cash / Hand' : 'Other')).trim().slice(0, 80);
      const currency = String(body.currency || user.preferred_currency).trim().toUpperCase();
      if (!CURRENCY_CODES.has(currency)) return sendError(res, 400, 'Unsupported currency.');
      const maskedId = body.masked_identifier ? String(body.masked_identifier).trim().slice(0, 24) : null;

      let openingCents = 0;
      try {
        if (body.opening_balance !== undefined && body.opening_balance !== '') {
          openingCents = parseAmountToCents(body.opening_balance, { allowZero: true, allowNegative: true });
        }
      } catch (err) {
        return sendError(res, 400, err.message);
      }

      let creditLimitCents = null;
      if (accountType === 'credit_card' && body.credit_limit !== undefined && body.credit_limit !== '') {
        try {
          creditLimitCents = parseAmountToCents(body.credit_limit, { allowZero: true });
        } catch (err) {
          return sendError(res, 400, `Credit limit: ${err.message}`);
        }
      }

      const info = db.prepare(`
        INSERT INTO accounts (user_id, name, bank_name, account_type, currency, masked_identifier, opening_balance_cents, credit_limit_cents)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(user.id, name, bankName, accountType, currency, maskedId, openingCents, creditLimitCents);

      const id = Number(info.lastInsertRowid);
      logAudit(db, user.id, 'account.create', 'account', id, { name, accountType });
      const { accounts } = computeAccountBalances(db, user.id, { includeArchived: true, baseCurrency: user.preferred_currency });
      return sendJson(res, 201, { account: accounts.find((a) => a.id === id) });
    }

    const accMatch = /^\/api\/accounts\/(\d+)$/.exec(pathname);
    if (accMatch) {
      const accId = Number(accMatch[1]);
      const existing = db.prepare('SELECT * FROM accounts WHERE id = ? AND user_id = ?').get(accId, user.id);
      if (!existing) return sendError(res, 404, 'Account not found.');

      if (method === 'PUT' || method === 'PATCH') {
        const body = await readJsonBody(req);
        const name = body.name !== undefined ? String(body.name).trim().slice(0, 80) : existing.name;
        if (!name) return sendError(res, 400, 'Account name cannot be empty.');
        const bankName = body.bank_name !== undefined ? String(body.bank_name).trim().slice(0, 80) : existing.bank_name;
        const maskedId = body.masked_identifier !== undefined
          ? (body.masked_identifier ? String(body.masked_identifier).trim().slice(0, 24) : null)
          : existing.masked_identifier;
        let openingCents = existing.opening_balance_cents;
        if (body.opening_balance !== undefined && body.opening_balance !== '') {
          try {
            openingCents = parseAmountToCents(body.opening_balance, { allowZero: true, allowNegative: true });
          } catch (err) {
            return sendError(res, 400, err.message);
          }
        }
        let creditLimitCents = existing.credit_limit_cents;
        if (body.credit_limit !== undefined) {
          if (body.credit_limit === '' || body.credit_limit === null) creditLimitCents = null;
          else {
            try {
              creditLimitCents = parseAmountToCents(body.credit_limit, { allowZero: true });
            } catch (err) {
              return sendError(res, 400, `Credit limit: ${err.message}`);
            }
          }
        }
        const isArchived = body.is_archived !== undefined ? (body.is_archived ? 1 : 0) : existing.is_archived;

        db.prepare(`
          UPDATE accounts
          SET name = ?, bank_name = ?, masked_identifier = ?, opening_balance_cents = ?,
              credit_limit_cents = ?, is_archived = ?, updated_at = datetime('now')
          WHERE id = ? AND user_id = ?
        `).run(name, bankName, maskedId, openingCents, creditLimitCents, isArchived, accId, user.id);

        logAudit(db, user.id, 'account.update', 'account', accId, { name, isArchived });
        const { accounts } = computeAccountBalances(db, user.id, { includeArchived: true, baseCurrency: user.preferred_currency });
        return sendJson(res, 200, { account: accounts.find((a) => a.id === accId) });
      }

      if (method === 'DELETE') {
        const txCount = db.prepare(`
          SELECT COUNT(*) AS cnt FROM transactions WHERE user_id = ? AND (account_id = ? OR to_account_id = ?)
        `).get(user.id, accId, accId).cnt;
        if (txCount > 0) {
          db.prepare("UPDATE accounts SET is_archived = 1, updated_at = datetime('now') WHERE id = ? AND user_id = ?").run(accId, user.id);
          logAudit(db, user.id, 'account.archive', 'account', accId, { txCount });
          return sendJson(res, 200, { ok: true, archived: true, message: 'Account has transactions, so it was archived instead of deleted.' });
        }
        db.prepare('DELETE FROM accounts WHERE id = ? AND user_id = ?').run(accId, user.id);
        logAudit(db, user.id, 'account.delete', 'account', accId);
        return sendJson(res, 200, { ok: true, archived: false });
      }
    }

    // Categories
    if (method === 'GET' && pathname === '/api/categories') {
      const kind = url.searchParams.get('kind');
      const rows = kind && ['income', 'expense'].includes(kind)
        ? db.prepare('SELECT * FROM categories WHERE user_id = ? AND kind = ? ORDER BY group_name ASC, name ASC').all(user.id, kind)
        : db.prepare('SELECT * FROM categories WHERE user_id = ? ORDER BY kind ASC, group_name ASC, name ASC').all(user.id);
      return sendJson(res, 200, { categories: rows });
    }

    if (method === 'POST' && pathname === '/api/categories') {
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim().slice(0, 60);
      const kind = String(body.kind || 'expense').trim();
      const groupName = String(body.group_name || 'Custom').trim().slice(0, 40);
      const icon = String(body.icon || '📦').trim().slice(0, 8);
      if (!name) return sendError(res, 400, 'Category name is required.');
      if (!['income', 'expense'].includes(kind)) return sendError(res, 400, 'Kind must be income or expense.');
      try {
        const info = db.prepare(`
          INSERT INTO categories (user_id, name, kind, group_name, icon, is_system)
          VALUES (?, ?, ?, ?, ?, 0)
        `).run(user.id, name, kind, groupName, icon);
        const row = db.prepare('SELECT * FROM categories WHERE id = ?').get(Number(info.lastInsertRowid));
        return sendJson(res, 201, { category: row });
      } catch (err) {
        if (String(err.message).includes('UNIQUE')) {
          return sendError(res, 409, 'A category with that name already exists.');
        }
        throw err;
      }
    }

    // Transactions list / search / filter / pagination
    if (method === 'GET' && pathname === '/api/transactions') {
      const where = ['t.user_id = ?'];
      const params = [user.id];

      const txType = url.searchParams.get('type');
      if (txType && ['income', 'expense', 'transfer', 'refund'].includes(txType)) {
        where.push('t.tx_type = ?');
        params.push(txType);
      }
      const accountId = parsePositiveInt(url.searchParams.get('account_id'));
      if (accountId) {
        where.push('(t.account_id = ? OR t.to_account_id = ?)');
        params.push(accountId, accountId);
      }
      const categoryId = url.searchParams.get('category_id');
      if (categoryId === 'uncategorized') {
        where.push('t.category_id IS NULL AND t.tx_type = \'expense\'');
      } else if (parsePositiveInt(categoryId)) {
        where.push('t.category_id = ?');
        params.push(Number(categoryId));
      }
      const startDate = url.searchParams.get('start');
      if (startDate && parseISODate(startDate)) {
        where.push('t.tx_date >= ?');
        params.push(startDate);
      }
      const endDate = url.searchParams.get('end');
      if (endDate && parseISODate(endDate)) {
        where.push('t.tx_date <= ?');
        params.push(endDate);
      }
      const q = (url.searchParams.get('q') || '').trim();
      if (q) {
        where.push('(LOWER(COALESCE(t.merchant, \'\')) LIKE ? OR LOWER(t.description) LIKE ? OR LOWER(COALESCE(t.notes, \'\')) LIKE ? OR LOWER(COALESCE(t.reference_number, \'\')) LIKE ? OR LOWER(COALESCE(t.tags, \'\')) LIKE ?)');
        const like = `%${q.toLowerCase()}%`;
        params.push(like, like, like, like, like);
      }
      const minAmt = url.searchParams.get('min_amount');
      if (minAmt) {
        try {
          where.push('t.amount_cents >= ?');
          params.push(parseAmountToCents(minAmt, { allowZero: true }));
        } catch { /* ignore invalid filter */ }
      }
      const maxAmt = url.searchParams.get('max_amount');
      if (maxAmt) {
        try {
          where.push('t.amount_cents <= ?');
          params.push(parseAmountToCents(maxAmt, { allowZero: true }));
        } catch { /* ignore invalid filter */ }
      }

      const sortMap = {
        date_desc: 't.tx_date DESC, t.id DESC',
        date_asc: 't.tx_date ASC, t.id ASC',
        amount_desc: 't.amount_cents DESC, t.id DESC',
        amount_asc: 't.amount_cents ASC, t.id ASC',
      };
      const orderBy = sortMap[url.searchParams.get('sort')] || sortMap.date_desc;

      const page = Math.max(1, parsePositiveInt(url.searchParams.get('page')) || 1);
      const limit = Math.min(100, Math.max(1, parsePositiveInt(url.searchParams.get('limit')) || 25));
      const offset = (page - 1) * limit;

      const whereSql = where.join(' AND ');
      const total = db.prepare(`SELECT COUNT(*) AS cnt FROM transactions t WHERE ${whereSql}`).get(...params).cnt;
      const rows = db.prepare(`
        SELECT t.*,
               a.name AS account_name, ta.name AS to_account_name,
               c.name AS category_name, c.icon AS category_icon,
               (SELECT COUNT(*) FROM transaction_splits s WHERE s.transaction_id = t.id) AS split_count
        FROM transactions t
        JOIN accounts a ON a.id = t.account_id
        LEFT JOIN accounts ta ON ta.id = t.to_account_id
        LEFT JOIN categories c ON c.id = t.category_id
        WHERE ${whereSql}
        ORDER BY ${orderBy}
        LIMIT ? OFFSET ?
      `).all(...params, limit, offset);

      return sendJson(res, 200, {
        transactions: rows,
        pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
      });
    }

    // Export transactions as CSV
    if (method === 'GET' && pathname === '/api/transactions/export.csv') {
      const rows = db.prepare(`
        SELECT t.id, t.tx_date, t.tx_time, t.tx_type, t.amount_cents, t.currency,
               t.merchant, t.description, a.name AS account_name, ta.name AS to_account_name,
               c.name AS category_name, t.reference_number, t.notes, t.tags, t.source, t.reconciliation_status
        FROM transactions t
        JOIN accounts a ON a.id = t.account_id
        LEFT JOIN accounts ta ON ta.id = t.to_account_id
        LEFT JOIN categories c ON c.id = t.category_id
        WHERE t.user_id = ?
        ORDER BY t.tx_date DESC, t.id DESC
      `).all(user.id);

      const header = ['ID', 'Date', 'Time', 'Type', 'Amount', 'Currency', 'Account', 'To Account', 'Category', 'Merchant', 'Description', 'Reference', 'Tags', 'Notes', 'Source', 'Status'];
      const lines = [header.join(',')];
      for (const r of rows) {
        lines.push([
          r.id, r.tx_date, r.tx_time || '', r.tx_type, formatCentsPlain(r.amount_cents), r.currency,
          r.account_name, r.to_account_name || '', r.category_name || '', r.merchant || '',
          r.description || '', r.reference_number || '', r.tags || '', r.notes || '', r.source, r.reconciliation_status,
        ].map(csvCell).join(','));
      }
      setSecurityHeaders(res);
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="finora-transactions-${todayISO()}.csv"`,
        'Cache-Control': 'no-store',
      });
      res.end(lines.join('\r\n'));
      return;
    }

    // Create transaction
    if (method === 'POST' && pathname === '/api/transactions') {
      const body = await readJsonBody(req);
      let validated;
      try {
        validated = validateTransactionPayload(db, user.id, body);
      } catch (err) {
        return sendError(res, err.status || 400, err.message);
      }

      const txId = withTransaction(db, () => {
        const info = db.prepare(`
          INSERT INTO transactions (
            user_id, tx_type, amount_cents, currency, tx_date, tx_time,
            account_id, to_account_id, category_id, merchant, description,
            reference_number, notes, tags, source, reconciliation_status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          user.id, validated.tx_type, validated.amount_cents, validated.currency,
          validated.tx_date, validated.tx_time, validated.account_id, validated.to_account_id,
          validated.category_id, validated.merchant, validated.description,
          validated.reference_number, validated.notes, validated.tags,
          validated.source, validated.reconciliation_status
        );
        const id = Number(info.lastInsertRowid);
        if (validated.splits) {
          const insSplit = db.prepare(`
            INSERT INTO transaction_splits (user_id, transaction_id, category_id, amount_cents, description)
            VALUES (?, ?, ?, ?, ?)
          `);
          for (const s of validated.splits) {
            insSplit.run(user.id, id, s.category_id, s.amount_cents, s.description);
          }
        }
        if (body.remember_merchant && validated.merchant && validated.category_id) {
          maybeLearnMerchantRule(db, user.id, validated.merchant, validated.category_id);
        }
        logAudit(db, user.id, 'transaction.create', 'transaction', id, {
          tx_type: validated.tx_type,
          amount_cents: validated.amount_cents,
        });
        return id;
      });

      return sendJson(res, 201, { transaction: getTransactionWithDetails(db, user.id, txId) });
    }

    // Duplicate transaction
    const dupMatch = /^\/api\/transactions\/(\d+)\/duplicate$/.exec(pathname);
    if (dupMatch && method === 'POST') {
      const txId = Number(dupMatch[1]);
      const existing = getTransactionWithDetails(db, user.id, txId);
      if (!existing) return sendError(res, 404, 'Transaction not found.');

      const newId = withTransaction(db, () => {
        const info = db.prepare(`
          INSERT INTO transactions (
            user_id, tx_type, amount_cents, currency, tx_date, tx_time,
            account_id, to_account_id, category_id, merchant, description,
            reference_number, notes, tags, source, reconciliation_status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 'manual', 'cleared')
        `).run(
          user.id, existing.tx_type, existing.amount_cents, existing.currency,
          todayISO(), existing.tx_time, existing.account_id, existing.to_account_id,
          existing.category_id, existing.merchant, existing.description,
          existing.notes, existing.tags
        );
        const id = Number(info.lastInsertRowid);
        if (existing.splits && existing.splits.length > 0) {
          const insSplit = db.prepare(`
            INSERT INTO transaction_splits (user_id, transaction_id, category_id, amount_cents, description)
            VALUES (?, ?, ?, ?, ?)
          `);
          for (const s of existing.splits) {
            insSplit.run(user.id, id, s.category_id, s.amount_cents, s.description);
          }
        }
        logAudit(db, user.id, 'transaction.duplicate', 'transaction', id, { from: txId });
        return id;
      });
      return sendJson(res, 201, { transaction: getTransactionWithDetails(db, user.id, newId) });
    }

    // Single transaction GET / PUT / DELETE
    const txMatch = /^\/api\/transactions\/(\d+)$/.exec(pathname);
    if (txMatch) {
      const txId = Number(txMatch[1]);
      const existing = getTransactionWithDetails(db, user.id, txId);
      if (!existing) return sendError(res, 404, 'Transaction not found.');

      if (method === 'GET') {
        return sendJson(res, 200, { transaction: existing });
      }

      if (method === 'PUT' || method === 'PATCH') {
        const body = await readJsonBody(req);
        let validated;
        try {
          validated = validateTransactionPayload(db, user.id, {
            ...existing,
            ...body,
            // Preserve existing amount_cents if caller didn't send amount or amount_cents
            amount: body.amount !== undefined ? body.amount : undefined,
            amount_cents: body.amount !== undefined ? undefined : (body.amount_cents !== undefined ? body.amount_cents : existing.amount_cents),
          });
        } catch (err) {
          return sendError(res, err.status || 400, err.message);
        }

        withTransaction(db, () => {
          db.prepare(`
            UPDATE transactions
            SET tx_type = ?, amount_cents = ?, currency = ?, tx_date = ?, tx_time = ?,
                account_id = ?, to_account_id = ?, category_id = ?, merchant = ?,
                description = ?, reference_number = ?, notes = ?, tags = ?,
                reconciliation_status = ?, updated_at = datetime('now')
            WHERE id = ? AND user_id = ?
          `).run(
            validated.tx_type, validated.amount_cents, validated.currency,
            validated.tx_date, validated.tx_time, validated.account_id,
            validated.to_account_id, validated.category_id, validated.merchant,
            validated.description, validated.reference_number, validated.notes,
            validated.tags, validated.reconciliation_status, txId, user.id
          );

          if (body.splits !== undefined) {
            db.prepare('DELETE FROM transaction_splits WHERE transaction_id = ? AND user_id = ?').run(txId, user.id);
            if (validated.splits && validated.splits.length > 0) {
              const insSplit = db.prepare(`
                INSERT INTO transaction_splits (user_id, transaction_id, category_id, amount_cents, description)
                VALUES (?, ?, ?, ?, ?)
              `);
              for (const s of validated.splits) {
                insSplit.run(user.id, txId, s.category_id, s.amount_cents, s.description);
              }
            }
          }

          if (body.remember_merchant && validated.merchant && validated.category_id) {
            maybeLearnMerchantRule(db, user.id, validated.merchant, validated.category_id);
          }

          logAudit(db, user.id, 'transaction.update', 'transaction', txId, {
            tx_type: validated.tx_type,
            amount_cents: validated.amount_cents,
          });
        });

        return sendJson(res, 200, { transaction: getTransactionWithDetails(db, user.id, txId) });
      }

      if (method === 'DELETE') {
        db.prepare('DELETE FROM transactions WHERE id = ? AND user_id = ?').run(txId, user.id);
        logAudit(db, user.id, 'transaction.delete', 'transaction', txId, {
          tx_type: existing.tx_type,
          amount_cents: existing.amount_cents,
        });
        return sendJson(res, 200, { ok: true });
      }
    }

    // Budgets
    if (method === 'GET' && pathname === '/api/budgets') {
      return sendJson(res, 200, { budgets: computeBudgetsStatus(db, user.id, user.preferred_currency) });
    }

    if (method === 'POST' && pathname === '/api/budgets') {
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim().slice(0, 80);
      if (!name) return sendError(res, 400, 'Budget name is required.');
      const periodType = ['weekly', 'monthly', 'annual'].includes(body.period_type) ? body.period_type : 'monthly';
      const currency = String(body.currency || user.preferred_currency).trim().toUpperCase();
      if (!CURRENCY_CODES.has(currency)) return sendError(res, 400, 'Unsupported currency.');
      let amountCents;
      try {
        amountCents = parseAmountToCents(body.amount);
      } catch (err) {
        return sendError(res, 400, err.message);
      }
      let categoryId = null;
      if (body.category_id) {
        const cat = assertOwnedCategory(db, user.id, body.category_id);
        if (cat.kind !== 'expense') return sendError(res, 400, 'Budgets can only target expense categories.');
        categoryId = cat.id;
      }
      const rollover = body.rollover ? 1 : 0;
      const info = db.prepare(`
        INSERT INTO budgets (user_id, name, period_type, category_id, amount_cents, currency, rollover)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(user.id, name, periodType, categoryId, amountCents, currency, rollover);
      const id = Number(info.lastInsertRowid);
      logAudit(db, user.id, 'budget.create', 'budget', id, { name, amount_cents: amountCents });
      const budgets = computeBudgetsStatus(db, user.id, user.preferred_currency);
      return sendJson(res, 201, { budget: budgets.find((b) => b.id === id) });
    }

    const budgetMatch = /^\/api\/budgets\/(\d+)$/.exec(pathname);
    if (budgetMatch) {
      const bid = Number(budgetMatch[1]);
      const existing = db.prepare('SELECT * FROM budgets WHERE id = ? AND user_id = ?').get(bid, user.id);
      if (!existing) return sendError(res, 404, 'Budget not found.');
      if (method === 'PUT' || method === 'PATCH') {
        const body = await readJsonBody(req);
        const name = body.name !== undefined ? String(body.name).trim().slice(0, 80) : existing.name;
        if (!name) return sendError(res, 400, 'Budget name cannot be empty.');
        const periodType = body.period_type && ['weekly', 'monthly', 'annual'].includes(body.period_type) ? body.period_type : existing.period_type;
        let amountCents = existing.amount_cents;
        if (body.amount !== undefined) {
          try { amountCents = parseAmountToCents(body.amount); } catch (err) { return sendError(res, 400, err.message); }
        }
        let categoryId = existing.category_id;
        if (body.category_id !== undefined) {
          if (!body.category_id) categoryId = null;
          else {
            const cat = assertOwnedCategory(db, user.id, body.category_id);
            if (cat.kind !== 'expense') return sendError(res, 400, 'Budgets can only target expense categories.');
            categoryId = cat.id;
          }
        }
        db.prepare(`
          UPDATE budgets SET name = ?, period_type = ?, category_id = ?, amount_cents = ?, updated_at = datetime('now')
          WHERE id = ? AND user_id = ?
        `).run(name, periodType, categoryId, amountCents, bid, user.id);
        const budgets = computeBudgetsStatus(db, user.id, user.preferred_currency);
        return sendJson(res, 200, { budget: budgets.find((b) => b.id === bid) });
      }
      if (method === 'DELETE') {
        db.prepare('DELETE FROM budgets WHERE id = ? AND user_id = ?').run(bid, user.id);
        logAudit(db, user.id, 'budget.delete', 'budget', bid);
        return sendJson(res, 200, { ok: true });
      }
    }

    // Goals
    if (method === 'GET' && pathname === '/api/goals') {
      return sendJson(res, 200, { goals: computeGoalsProgress(db, user.id, user.preferred_currency) });
    }

    if (method === 'POST' && pathname === '/api/goals') {
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim().slice(0, 80);
      if (!name) return sendError(res, 400, 'Goal name is required.');
      let targetCents;
      let savedCents = 0;
      let monthlyCents = 0;
      try {
        targetCents = parseAmountToCents(body.target_amount);
        if (body.manual_saved !== undefined && body.manual_saved !== '') {
          savedCents = parseAmountToCents(body.manual_saved, { allowZero: true });
        }
        if (body.monthly_contribution !== undefined && body.monthly_contribution !== '') {
          monthlyCents = parseAmountToCents(body.monthly_contribution, { allowZero: true });
        }
      } catch (err) {
        return sendError(res, 400, err.message);
      }
      const currency = String(body.currency || user.preferred_currency).trim().toUpperCase();
      if (!CURRENCY_CODES.has(currency)) return sendError(res, 400, 'Unsupported currency.');
      let linkedAccountId = null;
      if (body.linked_account_id) {
        const acc = assertOwnedAccount(db, user.id, body.linked_account_id, 'linked account');
        linkedAccountId = acc.id;
      }
      const targetDate = body.target_date ? String(body.target_date).trim() : null;
      if (targetDate && !parseISODate(targetDate)) return sendError(res, 400, 'Target date must be YYYY-MM-DD.');

      const info = db.prepare(`
        INSERT INTO financial_goals (user_id, name, target_amount_cents, manual_saved_cents, linked_account_id, target_date, monthly_contribution_cents, currency)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(user.id, name, targetCents, savedCents, linkedAccountId, targetDate, monthlyCents, currency);
      const id = Number(info.lastInsertRowid);
      logAudit(db, user.id, 'goal.create', 'goal', id, { name });
      const goals = computeGoalsProgress(db, user.id, user.preferred_currency);
      return sendJson(res, 201, { goal: goals.find((g) => g.id === id) });
    }

    const goalMatch = /^\/api\/goals\/(\d+)$/.exec(pathname);
    if (goalMatch) {
      const gid = Number(goalMatch[1]);
      const existing = db.prepare('SELECT * FROM financial_goals WHERE id = ? AND user_id = ?').get(gid, user.id);
      if (!existing) return sendError(res, 404, 'Goal not found.');
      if (method === 'PUT' || method === 'PATCH') {
        const body = await readJsonBody(req);
        const name = body.name !== undefined ? String(body.name).trim().slice(0, 80) : existing.name;
        if (!name) return sendError(res, 400, 'Goal name cannot be empty.');
        let targetCents = existing.target_amount_cents;
        let savedCents = existing.manual_saved_cents;
        let monthlyCents = existing.monthly_contribution_cents;
        try {
          if (body.target_amount !== undefined) targetCents = parseAmountToCents(body.target_amount);
          if (body.manual_saved !== undefined && body.manual_saved !== '') savedCents = parseAmountToCents(body.manual_saved, { allowZero: true });
          if (body.add_contribution !== undefined && body.add_contribution !== '') {
            savedCents += parseAmountToCents(body.add_contribution);
          }
          if (body.monthly_contribution !== undefined && body.monthly_contribution !== '') {
            monthlyCents = parseAmountToCents(body.monthly_contribution, { allowZero: true });
          }
        } catch (err) {
          return sendError(res, 400, err.message);
        }
        db.prepare(`
          UPDATE financial_goals
          SET name = ?, target_amount_cents = ?, manual_saved_cents = ?, monthly_contribution_cents = ?, updated_at = datetime('now')
          WHERE id = ? AND user_id = ?
        `).run(name, targetCents, savedCents, monthlyCents, gid, user.id);
        const goals = computeGoalsProgress(db, user.id, user.preferred_currency);
        return sendJson(res, 200, { goal: goals.find((g) => g.id === gid) });
      }
      if (method === 'DELETE') {
        db.prepare('DELETE FROM financial_goals WHERE id = ? AND user_id = ?').run(gid, user.id);
        logAudit(db, user.id, 'goal.delete', 'goal', gid);
        return sendJson(res, 200, { ok: true });
      }
    }

    // Exchange rates (user-entered / indicative, never fabricated)
    if (method === 'GET' && pathname === '/api/exchange-rates') {
      const rows = db.prepare('SELECT * FROM exchange_rates WHERE user_id = ? ORDER BY from_currency ASC').all(user.id);
      return sendJson(res, 200, { rates: rows });
    }

    if (method === 'POST' && pathname === '/api/exchange-rates') {
      const body = await readJsonBody(req);
      const fromCur = String(body.from_currency || '').trim().toUpperCase();
      const toCur = String(body.to_currency || user.preferred_currency).trim().toUpperCase();
      if (!CURRENCY_CODES.has(fromCur) || !CURRENCY_CODES.has(toCur) || fromCur === toCur) {
        return sendError(res, 400, 'Please pick two different supported currencies.');
      }
      let rateMicros;
      try {
        rateMicros = parseRateToMicros(body.rate);
      } catch (err) {
        return sendError(res, 400, err.message);
      }
      const sourceLabel = ['user_entered', 'indicative', 'official'].includes(body.source_label)
        ? body.source_label
        : 'user_entered';
      const effectiveDate = body.effective_date && parseISODate(body.effective_date) ? body.effective_date : todayISO();

      db.prepare(`
        INSERT INTO exchange_rates (user_id, from_currency, to_currency, rate_micros, source_label, effective_date, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(user_id, from_currency, to_currency)
        DO UPDATE SET rate_micros = excluded.rate_micros, source_label = excluded.source_label,
                      effective_date = excluded.effective_date, updated_at = datetime('now')
      `).run(user.id, fromCur, toCur, rateMicros, sourceLabel, effectiveDate);

      logAudit(db, user.id, 'exchange_rate.upsert', 'exchange_rate', null, { fromCur, toCur, rateMicros });
      const rows = db.prepare('SELECT * FROM exchange_rates WHERE user_id = ? ORDER BY from_currency ASC').all(user.id);
      return sendJson(res, 200, { rates: rows });
    }

    // SMS Parser & Review Queue
    if (method === 'GET' && pathname === '/api/sms') {
      const rows = db.prepare(`
        SELECT * FROM sms_ingestion_events
        WHERE user_id = ?
        ORDER BY CASE WHEN status = 'pending_review' THEN 0 ELSE 1 END, id DESC
        LIMIT 50
      `).all(user.id);
      return sendJson(res, 200, { events: rows });
    }

    if (method === 'POST' && pathname === '/api/sms/parse') {
      const body = await readJsonBody(req);
      const text = String(body.text || '').trim();
      const bankHint = body.bank_hint ? String(body.bank_hint).trim() : null;
      const parsed = parseBankSms(text, bankHint);
      if (parsed.blocked) {
        return sendError(res, 400, parsed.reason);
      }
      const dup = detectDuplicate(db, user.id, parsed);
      const catKind = parsed.tx_type === 'income' ? 'income' : 'expense';
      const suggestedCatId = suggestCategoryId(db, user.id, `${parsed.merchant} ${text}`, catKind);
      const status = dup.duplicate ? 'duplicate' : 'pending_review';
      const reason = dup.duplicate ? dup.reason : parsed.reason;

      const info = db.prepare(`
        INSERT INTO sms_ingestion_events (
          user_id, raw_text_sanitized, message_hash, bank_name, parsed_tx_type,
          parsed_amount_cents, parsed_currency, parsed_merchant, parsed_date,
          parsed_ref, confidence_score, status, reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        user.id, parsed.raw_text_sanitized, parsed.message_hash, parsed.bank_name,
        parsed.tx_type, parsed.amount_cents, parsed.currency, parsed.merchant,
        parsed.tx_date, parsed.reference_number, parsed.confidence, status, reason
      );
      const event = db.prepare('SELECT * FROM sms_ingestion_events WHERE id = ?').get(Number(info.lastInsertRowid));
      return sendJson(res, 201, {
        event,
        suggested_category_id: suggestedCatId,
        duplicate: dup,
        needs_review: parsed.needs_review,
      });
    }

    const smsImportMatch = /^\/api\/sms\/(\d+)\/import$/.exec(pathname);
    if (smsImportMatch && method === 'POST') {
      const evId = Number(smsImportMatch[1]);
      const ev = db.prepare('SELECT * FROM sms_ingestion_events WHERE id = ? AND user_id = ?').get(evId, user.id);
      if (!ev) return sendError(res, 404, 'SMS event not found.');
      if (ev.status === 'imported') return sendError(res, 409, 'This SMS event was already imported.');

      const body = await readJsonBody(req);
      let validated;
      try {
        validated = validateTransactionPayload(db, user.id, { ...body, source: 'sms' });
      } catch (err) {
        return sendError(res, err.status || 400, err.message);
      }

      const txId = withTransaction(db, () => {
        const info = db.prepare(`
          INSERT INTO transactions (
            user_id, tx_type, amount_cents, currency, tx_date, tx_time,
            account_id, to_account_id, category_id, merchant, description,
            reference_number, notes, tags, source, reconciliation_status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'sms', ?)
        `).run(
          user.id, validated.tx_type, validated.amount_cents, validated.currency,
          validated.tx_date, validated.tx_time, validated.account_id, validated.to_account_id,
          validated.category_id, validated.merchant, validated.description,
          validated.reference_number, validated.notes, validated.tags, validated.reconciliation_status
        );
        const id = Number(info.lastInsertRowid);
        db.prepare(`
          UPDATE sms_ingestion_events SET status = 'imported', transaction_id = ? WHERE id = ? AND user_id = ?
        `).run(id, evId, user.id);
        if (validated.merchant && validated.category_id) {
          maybeLearnMerchantRule(db, user.id, validated.merchant, validated.category_id);
        }
        logAudit(db, user.id, 'sms.import', 'transaction', id, { sms_event_id: evId });
        return id;
      });
      return sendJson(res, 201, { transaction: getTransactionWithDetails(db, user.id, txId) });
    }

    const smsIgnoreMatch = /^\/api\/sms\/(\d+)\/ignore$/.exec(pathname);
    if (smsIgnoreMatch && method === 'POST') {
      const evId = Number(smsIgnoreMatch[1]);
      const ev = db.prepare('SELECT id FROM sms_ingestion_events WHERE id = ? AND user_id = ?').get(evId, user.id);
      if (!ev) return sendError(res, 404, 'SMS event not found.');
      db.prepare("UPDATE sms_ingestion_events SET status = 'ignored' WHERE id = ? AND user_id = ?").run(evId, user.id);
      return sendJson(res, 200, { ok: true });
    }

    // Miss. Finora Assistant
    if (method === 'GET' && pathname === '/api/assistant/messages') {
      const rows = db.prepare(`
        SELECT id, role, content, actions_json, created_at
        FROM assistant_messages WHERE user_id = ? ORDER BY id ASC LIMIT 100
      `).all(user.id);
      const messages = rows.map((r) => ({
        id: r.id,
        role: r.role,
        content: r.content,
        actions: r.actions_json ? JSON.parse(r.actions_json) : [],
        created_at: r.created_at,
      }));
      return sendJson(res, 200, {
        messages,
        smtp_configured: getSmtpConfig().configured,
        ai_status: getPublicAiStatus(),
      });
    }

    if (method === 'POST' && pathname === '/api/assistant/chat') {
      const body = await readJsonBody(req);
      const text = String(body.message || '').trim().slice(0, 600);
      if (!text) return sendError(res, 400, 'Please enter a message for Miss. Finora.');

      const historyRows = db.prepare(`
        SELECT role, content FROM assistant_messages
        WHERE user_id = ? ORDER BY id DESC LIMIT 8
      `).all(user.id).reverse();

      const insMsg = db.prepare(`
        INSERT INTO assistant_messages (user_id, role, content, actions_json)
        VALUES (?, ?, ?, ?)
      `);
      insMsg.run(user.id, 'user', text, null);

      const reply = await replyAsMissFinoraAsync(db, user, text, { history: historyRows });
      const info = insMsg.run(user.id, 'assistant', reply.content, JSON.stringify(reply.actions || []));
      const saved = db.prepare('SELECT id, role, content, actions_json, created_at FROM assistant_messages WHERE id = ?').get(Number(info.lastInsertRowid));
      return sendJson(res, 201, {
        reply: {
          id: saved.id,
          role: saved.role,
          content: saved.content,
          actions: reply.actions || [],
          engine: reply.engine,
          provider_label: reply.provider_label,
          model: reply.model,
          client_effect: reply.client_effect || null,
          created_at: saved.created_at,
        },
        ai_status: getPublicAiStatus(),
      });
    }

    if (method === 'DELETE' && pathname === '/api/assistant/messages') {
      db.prepare('DELETE FROM assistant_messages WHERE user_id = ?').run(user.id);
      return sendJson(res, 200, { ok: true });
    }

    // Notifications Center
    if (method === 'GET' && pathname === '/api/notifications') {
      const notifications = db.prepare(`
        SELECT id, title, message, kind, action_view, is_read, created_at
        FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 40
      `).all(user.id);
      const unreadCount = db.prepare('SELECT COUNT(*) AS cnt FROM notifications WHERE user_id = ? AND is_read = 0').get(user.id).cnt;
      return sendJson(res, 200, { notifications, unread_count: unreadCount });
    }

    if (method === 'POST' && pathname === '/api/notifications/read-all') {
      db.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ?').run(user.id);
      return sendJson(res, 200, { ok: true });
    }

    const notifReadMatch = /^\/api\/notifications\/(\d+)\/read$/.exec(pathname);
    if (notifReadMatch && method === 'POST') {
      const nid = Number(notifReadMatch[1]);
      db.prepare('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?').run(nid, user.id);
      return sendJson(res, 200, { ok: true });
    }

    // Weekly Reports via Miss. Finora
    if (method === 'GET' && pathname === '/api/reports/weekly') {
      const rows = db.prepare(`
        SELECT id, week_start, week_end, summary_text, report_json, email_status, email_note, created_at
        FROM weekly_reports WHERE user_id = ? ORDER BY week_start DESC LIMIT 20
      `).all(user.id);
      return sendJson(res, 200, {
        reports: rows.map((r) => ({ ...r, data: JSON.parse(r.report_json) })),
        smtp_configured: getSmtpConfig().configured,
      });
    }

    if (method === 'POST' && pathname === '/api/reports/weekly/generate') {
      const freshUser = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
      const resGen = await generateWeeklyReportForUser(db, freshUser, { force: true, sendMail: true });
      logAudit(db, user.id, 'weekly_report.generate', 'weekly_report', resGen.report.id, {
        email_status: resGen.report.email_status,
      });
      return sendJson(res, 201, {
        report: { ...resGen.report, data: JSON.parse(resGen.report.report_json) },
        smtp_configured: getSmtpConfig().configured,
      });
    }

    if (method === 'GET' && pathname === '/api/updates') {
      return sendJson(res, 200, { updates: UPDATE_MESSAGES });
    }

    // Audit log & full JSON export
    if (method === 'GET' && pathname === '/api/audit-logs') {
      const rows = db.prepare(`
        SELECT id, action, entity_type, entity_id, meta_json, created_at
        FROM audit_logs WHERE user_id = ? ORDER BY id DESC LIMIT 40
      `).all(user.id);
      return sendJson(res, 200, { logs: rows });
    }

    if (method === 'GET' && pathname === '/api/export.json') {
      const payload = {
        exported_at: new Date().toISOString(),
        user: sanitizeUser(db.prepare('SELECT * FROM users WHERE id = ?').get(user.id)),
        accounts: db.prepare('SELECT * FROM accounts WHERE user_id = ?').all(user.id),
        categories: db.prepare('SELECT * FROM categories WHERE user_id = ?').all(user.id),
        transactions: db.prepare('SELECT * FROM transactions WHERE user_id = ? ORDER BY tx_date DESC, id DESC').all(user.id),
        splits: db.prepare('SELECT * FROM transaction_splits WHERE user_id = ?').all(user.id),
        budgets: db.prepare('SELECT * FROM budgets WHERE user_id = ?').all(user.id),
        goals: db.prepare('SELECT * FROM financial_goals WHERE user_id = ?').all(user.id),
        exchange_rates: db.prepare('SELECT * FROM exchange_rates WHERE user_id = ?').all(user.id),
      };
      setSecurityHeaders(res);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="finora-backup-${todayISO()}.json"`,
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(payload, null, 2));
      return;
    }

    return sendError(res, 404, 'API endpoint not found.');
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url);
      } else {
        serveStatic(req, res, url.pathname);
      }
    } catch (err) {
      const status = err && Number.isInteger(err.status) ? err.status : 500;
      if (status >= 500) {
        console.error('[FINORA Error]', err);
      }
      if (!res.headersSent) {
        sendError(res, status, status >= 500 ? 'Internal server error.' : err.message);
      }
    }
  });

  return { server, db };
}

module.exports = {
  createApp,
  validateTransactionPayload,
};
