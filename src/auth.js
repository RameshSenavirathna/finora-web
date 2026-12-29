'use strict';

const crypto = require('node:crypto');
const { CONFIG } = require('./config');

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, keyLen: 64 };

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, SCRYPT_PARAMS.keyLen, {
    N: SCRYPT_PARAMS.N,
    r: SCRYPT_PARAMS.r,
    p: SCRYPT_PARAMS.p,
  }).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(password, storedHash) {
  if (typeof storedHash !== 'string' || !storedHash.startsWith('scrypt$')) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3) return false;
  const [, salt, hexHash] = parts;
  const expected = Buffer.from(hexHash, 'hex');
  const actual = crypto.scryptSync(password, salt, expected.length, {
    N: SCRYPT_PARAMS.N,
    r: SCRYPT_PARAMS.r,
    p: SCRYPT_PARAMS.p,
  });
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function hashSessionToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function createSession(db, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashSessionToken(token);
  const expiresAt = new Date(Date.now() + CONFIG.SESSION_TTL_MS).toISOString();
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(
    tokenHash,
    userId,
    expiresAt
  );
  return { token, expiresAt };
}

function getSessionUser(db, token) {
  if (!token || typeof token !== 'string' || token.length < 16) return null;
  const tokenHash = hashSessionToken(token);
  const row = db.prepare(`
    SELECT s.id AS session_id, s.expires_at,
           u.id, u.email, u.display_name, u.preferred_currency, u.country, u.timezone,
           u.monthly_income_cents, u.salary_day, u.theme, u.privacy_mode, u.onboarding_completed,
           u.tour_completed, u.weekly_report_enabled, u.email_reports_enabled,
           u.created_at
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?
  `).get(tokenHash);
  if (!row) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(row.session_id);
    return null;
  }
  return row;
}

function deleteSession(db, token) {
  if (!token) return;
  const tokenHash = hashSessionToken(token);
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
}

function purgeExpiredSessions(db) {
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(new Date().toISOString());
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function buildSessionCookie(token, maxAgeSeconds = Math.floor(CONFIG.SESSION_TTL_MS / 1000)) {
  const secure = CONFIG.NODE_ENV === 'production' ? '; Secure' : '';
  return `${CONFIG.SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

function buildClearSessionCookie() {
  const secure = CONFIG.NODE_ENV === 'production' ? '; Secure' : '';
  return `${CONFIG.SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

function createRateLimiter({ windowMs = CONFIG.RATE_LIMIT_WINDOW_MS, max = CONFIG.RATE_LIMIT_MAX_AUTH } = {}) {
  const buckets = new Map();
  return function check(key) {
    const now = Date.now();
    const entry = buckets.get(key);
    if (!entry || entry.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return { allowed: true, remaining: max - 1 };
    }
    if (entry.count >= max) {
      return { allowed: false, remaining: 0, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
    }
    entry.count += 1;
    return { allowed: true, remaining: max - entry.count };
  };
}

module.exports = {
  hashPassword,
  verifyPassword,
  hashSessionToken,
  createSession,
  getSessionUser,
  deleteSession,
  purgeExpiredSessions,
  parseCookies,
  buildSessionCookie,
  buildClearSessionCookie,
  createRateLimiter,
};
