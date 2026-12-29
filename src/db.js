'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { DEFAULT_CATEGORIES, DEFAULT_MERCHANT_KEYWORDS, CONFIG } = require('./config');

function openDatabase(dbPath = CONFIG.DB_PATH) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  initSchema(db);
  return db;
}

function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL,
      preferred_currency TEXT NOT NULL DEFAULT 'LKR',
      country TEXT NOT NULL DEFAULT 'LK',
      timezone TEXT NOT NULL DEFAULT 'Asia/Colombo',
      monthly_income_cents INTEGER NOT NULL DEFAULT 0,
      salary_day INTEGER,
      theme TEXT NOT NULL DEFAULT 'dark' CHECK (theme IN ('dark', 'light')),
      privacy_mode INTEGER NOT NULL DEFAULT 0 CHECK (privacy_mode IN (0, 1)),
      onboarding_completed INTEGER NOT NULL DEFAULT 0 CHECK (onboarding_completed IN (0, 1)),
      tour_completed INTEGER NOT NULL DEFAULT 0 CHECK (tour_completed IN (0, 1)),
      weekly_report_enabled INTEGER NOT NULL DEFAULT 1 CHECK (weekly_report_enabled IN (0, 1)),
      email_reports_enabled INTEGER NOT NULL DEFAULT 0 CHECK (email_reports_enabled IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_hash TEXT NOT NULL UNIQUE,
      user_id INTEGER NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      bank_name TEXT NOT NULL DEFAULT 'Other',
      account_type TEXT NOT NULL CHECK (account_type IN (
        'savings','current','salary','fixed_deposit','foreign_currency',
        'digital_wallet','cash','credit_card','loan','other'
      )),
      currency TEXT NOT NULL DEFAULT 'LKR',
      masked_identifier TEXT,
      opening_balance_cents INTEGER NOT NULL DEFAULT 0,
      credit_limit_cents INTEGER,
      is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_accounts_user ON accounts(user_id, is_archived);

    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('income', 'expense')),
      group_name TEXT NOT NULL DEFAULT 'General',
      icon TEXT NOT NULL DEFAULT '📦',
      is_system INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, kind, name),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_categories_user ON categories(user_id, kind);

    CREATE TABLE IF NOT EXISTS merchant_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      merchant_key TEXT NOT NULL,
      category_id INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, merchant_key),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      tx_type TEXT NOT NULL CHECK (tx_type IN ('income', 'expense', 'transfer', 'refund')),
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      currency TEXT NOT NULL DEFAULT 'LKR',
      tx_date TEXT NOT NULL,
      tx_time TEXT,
      account_id INTEGER NOT NULL,
      to_account_id INTEGER,
      category_id INTEGER,
      merchant TEXT,
      description TEXT NOT NULL DEFAULT '',
      reference_number TEXT,
      notes TEXT,
      tags TEXT,
      source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'sms', 'csv', 'split')),
      reconciliation_status TEXT NOT NULL DEFAULT 'cleared' CHECK (reconciliation_status IN ('pending', 'cleared', 'reconciled')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      CHECK (
        (tx_type = 'transfer' AND to_account_id IS NOT NULL AND to_account_id != account_id) OR
        (tx_type != 'transfer' AND to_account_id IS NULL)
      ),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE,
      FOREIGN KEY (to_account_id) REFERENCES accounts(id) ON DELETE CASCADE,
      FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_tx_user_date ON transactions(user_id, tx_date DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_tx_user_account ON transactions(user_id, account_id);
    CREATE INDEX IF NOT EXISTS idx_tx_user_to_account ON transactions(user_id, to_account_id);
    CREATE INDEX IF NOT EXISTS idx_tx_user_category ON transactions(user_id, category_id);
    CREATE INDEX IF NOT EXISTS idx_tx_user_ref ON transactions(user_id, reference_number);

    CREATE TABLE IF NOT EXISTS transaction_splits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      transaction_id INTEGER NOT NULL,
      category_id INTEGER,
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      description TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (transaction_id) REFERENCES transactions(id) ON DELETE CASCADE,
      FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_splits_tx ON transaction_splits(transaction_id);

    CREATE TABLE IF NOT EXISTS budgets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      period_type TEXT NOT NULL DEFAULT 'monthly' CHECK (period_type IN ('weekly', 'monthly', 'annual')),
      category_id INTEGER,
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      currency TEXT NOT NULL DEFAULT 'LKR',
      rollover INTEGER NOT NULL DEFAULT 0 CHECK (rollover IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_budgets_user ON budgets(user_id);

    CREATE TABLE IF NOT EXISTS financial_goals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      target_amount_cents INTEGER NOT NULL CHECK (target_amount_cents > 0),
      manual_saved_cents INTEGER NOT NULL DEFAULT 0 CHECK (manual_saved_cents >= 0),
      linked_account_id INTEGER,
      target_date TEXT,
      monthly_contribution_cents INTEGER NOT NULL DEFAULT 0 CHECK (monthly_contribution_cents >= 0),
      currency TEXT NOT NULL DEFAULT 'LKR',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (linked_account_id) REFERENCES accounts(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_goals_user ON financial_goals(user_id);

    CREATE TABLE IF NOT EXISTS exchange_rates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      from_currency TEXT NOT NULL,
      to_currency TEXT NOT NULL DEFAULT 'LKR',
      rate_micros INTEGER NOT NULL CHECK (rate_micros > 0),
      source_label TEXT NOT NULL DEFAULT 'user_entered' CHECK (source_label IN ('user_entered', 'indicative', 'official')),
      effective_date TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, from_currency, to_currency),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS sms_ingestion_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      raw_text_sanitized TEXT NOT NULL,
      message_hash TEXT NOT NULL,
      bank_name TEXT,
      parsed_tx_type TEXT,
      parsed_amount_cents INTEGER,
      parsed_currency TEXT,
      parsed_merchant TEXT,
      parsed_date TEXT,
      parsed_ref TEXT,
      confidence_score INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review', 'imported', 'ignored', 'duplicate')),
      transaction_id INTEGER,
      reason TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (transaction_id) REFERENCES transactions(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sms_user_status ON sms_ingestion_events(user_id, status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sms_user_hash ON sms_ingestion_events(user_id, message_hash);

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id INTEGER,
      meta_json TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_logs(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'info' CHECK (kind IN ('info', 'weekly_report', 'update', 'warning', 'tip')),
      action_view TEXT,
      is_read INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, is_read, id DESC);

    CREATE TABLE IF NOT EXISTS weekly_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      week_start TEXT NOT NULL,
      week_end TEXT NOT NULL,
      summary_text TEXT NOT NULL,
      report_json TEXT NOT NULL,
      email_status TEXT NOT NULL DEFAULT 'not_configured' CHECK (email_status IN ('not_configured', 'skipped', 'sent', 'failed')),
      email_note TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, week_start),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_weekly_user ON weekly_reports(user_id, week_start DESC);

    CREATE TABLE IF NOT EXISTS assistant_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      actions_json TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_assistant_user ON assistant_messages(user_id, id ASC);

    INSERT OR IGNORE INTO schema_migrations (version) VALUES (1);
  `);

  // Non-destructive column migrations for existing databases (keep user data intact)
  const userCols = new Set(db.prepare("PRAGMA table_info(users)").all().map((c) => c.name));
  if (!userCols.has('weekly_report_enabled')) {
    db.exec('ALTER TABLE users ADD COLUMN weekly_report_enabled INTEGER NOT NULL DEFAULT 1;');
  }
  if (!userCols.has('email_reports_enabled')) {
    db.exec('ALTER TABLE users ADD COLUMN email_reports_enabled INTEGER NOT NULL DEFAULT 0;');
  }
  if (!userCols.has('tour_completed')) {
    db.exec('ALTER TABLE users ADD COLUMN tour_completed INTEGER NOT NULL DEFAULT 0;');
  }
  db.exec('INSERT OR IGNORE INTO schema_migrations (version) VALUES (2);');
  db.exec('INSERT OR IGNORE INTO schema_migrations (version) VALUES (3);');
}

function seedUserDefaults(db, userId) {
  const insertCat = db.prepare(`
    INSERT OR IGNORE INTO categories (user_id, name, kind, group_name, icon, is_system)
    VALUES (?, ?, ?, ?, ?, 1)
  `);
  const catMap = new Map();
  for (const cat of DEFAULT_CATEGORIES) {
    insertCat.run(userId, cat.name, cat.kind, cat.group, cat.icon);
  }
  const rows = db.prepare('SELECT id, name, kind FROM categories WHERE user_id = ?').all(userId);
  for (const r of rows) {
    if (r.kind === 'expense') catMap.set(r.name, r.id);
  }

  const insertRule = db.prepare(`
    INSERT OR IGNORE INTO merchant_rules (user_id, merchant_key, category_id)
    VALUES (?, ?, ?)
  `);
  for (const kw of DEFAULT_MERCHANT_KEYWORDS) {
    const catId = catMap.get(kw.category);
    if (catId) {
      insertRule.run(userId, kw.keyword, catId);
    }
  }

  // Friendly welcome notification from Miss. Finora for first-time users
  db.prepare(`
    INSERT INTO notifications (user_id, title, message, kind, action_view)
    VALUES (?, ?, ?, 'tip', 'overview')
  `).run(
    userId,
    'Hi, I am Miss. Finora!',
    'Need help getting started? Click my chat button in the bottom-right corner for a quick tour, summary reports, or latest FINORA updates.'
  );
}

function logAudit(db, userId, action, entityType, entityId = null, meta = null) {
  db.prepare(`
    INSERT INTO audit_logs (user_id, action, entity_type, entity_id, meta_json)
    VALUES (?, ?, ?, ?, ?)
  `).run(userId, action, entityType, entityId, meta ? JSON.stringify(meta) : null);
}

function withTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

module.exports = {
  openDatabase,
  initSchema,
  seedUserDefaults,
  logAudit,
  withTransaction,
};
