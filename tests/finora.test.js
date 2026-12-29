'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/server');
const {
  parseAmountToCents,
  parseRateToMicros,
  convertCentsWithRateMicros,
  formatCentsDisplay,
} = require('../src/money');
const { parseBankSms } = require('../src/smsParser');
const { todayISO } = require('../src/finance');

async function startTestServer(opts = {}) {
  const { server, db } = createApp({ dbPath: ':memory:', ...opts });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function req(method, path, body = undefined, cookie = '') {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* CSV or HTML */ }
    const setCookie = res.headers.get('set-cookie') || '';
    const sid = setCookie.split(';')[0] || '';
    return { status: res.status, headers: res.headers, json, text, cookie: sid };
  }

  return {
    server,
    db,
    baseUrl,
    req,
    close: () => new Promise((resolve) => {
      server.close(() => {
        db.close();
        resolve();
      });
    }),
  };
}

describe('Integer-cents money math', () => {
  it('parses LKR strings accurately without float drift', () => {
    assert.equal(parseAmountToCents('0.10') + parseAmountToCents('0.20'), 30);
    assert.equal(parseAmountToCents('Rs. 1,250.50'), 125050);
    assert.equal(parseAmountToCents('10000'), 1000000);
    assert.equal(parseAmountToCents('0.00', { allowZero: true }), 0);
    assert.throws(() => parseAmountToCents('0'));
    assert.throws(() => parseAmountToCents('-50'));
    assert.throws(() => parseAmountToCents('12.345'));
    assert.throws(() => parseAmountToCents('abc'));
  });

  it('converts foreign currency using integer rate micros', () => {
    const micros = parseRateToMicros('300.50');
    assert.equal(micros, 300_500_000);
    assert.equal(convertCentsWithRateMicros(10000, micros), 3_005_000); // $100 -> Rs. 30,050.00
    assert.equal(formatCentsDisplay(3_005_000, 'LKR'), 'Rs. 30,050.00');
    assert.equal(formatCentsDisplay(-5025, 'LKR'), '-Rs. 50.25');
  });
});

describe('Sri Lankan bank SMS parser', () => {
  it('blocks OTP messages for privacy', () => {
    const res = parseBankSms('Your Commercial Bank OTP is 482910. Do not share this code with anyone.');
    assert.equal(res.blocked, true);
    assert.equal(res.is_otp, true);
  });

  it('parses Commercial Bank / HNB / BOC / Sampath / FriMi style alerts', () => {
    const com = parseBankSms('Commercial Bank Alert: Your Card ending 1234 was debited LKR 2,450.75 at Keells Super on 2026-12-28 Ref: CB998877');
    assert.equal(com.blocked, false);
    assert.equal(com.bank_name, 'Commercial Bank');
    assert.equal(com.tx_type, 'expense');
    assert.equal(com.amount_cents, 245075);
    assert.equal(com.currency, 'LKR');
    assert.equal(com.merchant, 'Keells Super');
    assert.equal(com.reference_number, 'CB998877');
    assert.ok(com.confidence >= 80);

    const hnb = parseBankSms('HNB: Your A/C credited with Rs. 150,000.00 Salary on 25/12/2026 Ref: SAL2026');
    assert.equal(hnb.bank_name, 'Hatton National Bank (HNB)');
    assert.equal(hnb.tx_type, 'income');
    assert.equal(hnb.amount_cents, 15000000);
    assert.equal(hnb.tx_date, '2026-12-25');

    const frimi = parseBankSms('FriMi: You paid Rs. 850.00 at PickMe Food.');
    assert.equal(frimi.bank_name, 'FriMi');
    assert.equal(frimi.tx_type, 'expense');
    assert.equal(frimi.amount_cents, 85000);
  });

  it('never silently drops unknown SMS formats', () => {
    const res = parseBankSms('Unfamiliar alert text without currency amount');
    assert.equal(res.blocked, false);
    assert.equal(res.needs_review, true);
    assert.equal(res.amount_cents, null);
  });
});

describe('FINORA end-to-end API, accounting rules, edit flow & isolation', () => {
  let app;
  let userACookie;
  let userBCookie;
  let bankId;
  let cashId;
  let cardId;
  let usdId;
  let groceriesCatId;
  let salaryCatId;
  let householdCatId;
  const today = todayISO();

  before(async () => {
    app = await startTestServer();
  });

  after(async () => {
    await app.close();
  });

  it('registers users with dark theme default and blocks duplicates / wrong login', async () => {
    const regA = await app.req('POST', '/api/auth/register', {
      email: 'nimal@example.lk',
      password: 'StrongPassword1!',
      display_name: 'Nimal Perera',
    });
    assert.equal(regA.status, 201);
    assert.equal(regA.json.user.theme, 'dark');
    assert.equal(regA.json.user.preferred_currency, 'LKR');
    assert.equal(regA.json.user.tour_completed, false);
    userACookie = regA.cookie;
    assert.ok(userACookie.startsWith('finora_sid='));

    const dup = await app.req('POST', '/api/auth/register', {
      email: 'NIMAL@example.lk',
      password: 'StrongPassword1!',
      display_name: 'Dup',
    });
    assert.equal(dup.status, 409);

    const badLogin = await app.req('POST', '/api/auth/login', {
      email: 'nimal@example.lk',
      password: 'WrongPassword',
    });
    assert.equal(badLogin.status, 401);

    const regB = await app.req('POST', '/api/auth/register', {
      email: 'amal@example.lk',
      password: 'AnotherPassword1!',
      display_name: 'Amal Silva',
    });
    assert.equal(regB.status, 201);
    userBCookie = regB.cookie;

    // Unauthenticated rejected
    const unauth = await app.req('GET', '/api/dashboard');
    assert.equal(unauth.status, 401);

    // Fetch categories for User A
    const cats = await app.req('GET', '/api/categories', undefined, userACookie);
    groceriesCatId = cats.json.categories.find((c) => c.name === 'Groceries').id;
    householdCatId = cats.json.categories.find((c) => c.name === 'Household Items').id;
    salaryCatId = cats.json.categories.find((c) => c.name === 'Salary').id;
  });

  it('creates bank, cash, credit card, and foreign currency accounts', async () => {
    const bank = await app.req('POST', '/api/accounts', {
      name: 'Commercial Savings',
      bank_name: 'Commercial Bank',
      account_type: 'savings',
      currency: 'LKR',
      opening_balance: '100000.00',
    }, userACookie);
    assert.equal(bank.status, 201);
    bankId = bank.json.account.id;

    const cash = await app.req('POST', '/api/accounts', {
      name: 'Cash Wallet',
      account_type: 'cash',
      currency: 'LKR',
      opening_balance: '5000.00',
    }, userACookie);
    cashId = cash.json.account.id;

    const card = await app.req('POST', '/api/accounts', {
      name: 'HNB Credit Card',
      bank_name: 'Hatton National Bank (HNB)',
      account_type: 'credit_card',
      currency: 'LKR',
      opening_balance: '10000.00',
      credit_limit: '250000.00',
    }, userACookie);
    cardId = card.json.account.id;

    const usd = await app.req('POST', '/api/accounts', {
      name: 'USD Account',
      account_type: 'foreign_currency',
      currency: 'USD',
      opening_balance: '100.00',
    }, userACookie);
    usdId = usd.json.account.id;
  });

  it('handles income, expense, refund, transfer exclusion, and credit card repayments accurately', async () => {
    // 1. Salary income: +150,000 to bank
    const sal = await app.req('POST', '/api/transactions', {
      tx_type: 'income',
      amount: '150000.00',
      tx_date: today,
      account_id: bankId,
      category_id: salaryCatId,
      merchant: 'Acme LK',
    }, userACookie);
    assert.equal(sal.status, 201);

    // 2. Credit card expense: 20,000 on card (debt becomes 30,000)
    const cardExp = await app.req('POST', '/api/transactions', {
      tx_type: 'expense',
      amount: '20000.00',
      tx_date: today,
      account_id: cardId,
      category_id: groceriesCatId,
      merchant: 'Keells',
    }, userACookie);
    assert.equal(cardExp.status, 201);

    // 3. Refund on card: 2,000 (debt becomes 28,000; net expense becomes 18,000)
    const ref = await app.req('POST', '/api/transactions', {
      tx_type: 'refund',
      amount: '2000.00',
      tx_date: today,
      account_id: cardId,
      category_id: groceriesCatId,
      merchant: 'Keells Refund',
    }, userACookie);
    assert.equal(ref.status, 201);

    // 4. Transfer from bank to cash: 10,000 (must NOT count as income or expense)
    const trCash = await app.req('POST', '/api/transactions', {
      tx_type: 'transfer',
      amount: '10000.00',
      tx_date: today,
      account_id: bankId,
      to_account_id: cashId,
      description: 'ATM Withdrawal',
    }, userACookie);
    assert.equal(trCash.status, 201);

    // 5. Repay credit card from bank via transfer: 15,000 (bank -15k, card debt -15k => 13k; NOT double-counted as expense)
    const trCard = await app.req('POST', '/api/transactions', {
      tx_type: 'transfer',
      amount: '15000.00',
      tx_date: today,
      account_id: bankId,
      to_account_id: cardId,
      description: 'Credit card payment',
    }, userACookie);
    assert.equal(trCard.status, 201);

    const dash = await app.req('GET', '/api/dashboard?period=this_month', undefined, userACookie);
    assert.equal(dash.status, 200);
    // Missing USD rate surfaced
    assert.deepEqual(dash.json.balances.missing_currencies, ['USD']);

    // Bank: 100k + 150k - 10k - 15k = 225,000
    // Cash: 5k + 10k = 15,000
    // Card debt: 10k + 20k - 2k - 15k = 13,000
    // Net worth (without USD rate yet): (225k + 15k) - 13k = 227,000
    assert.equal(dash.json.balances.bank_balance_cents, 22500000);
    assert.equal(dash.json.balances.cash_balance_cents, 1500000);
    assert.equal(dash.json.balances.credit_card_debt_cents, 1300000);
    assert.equal(dash.json.balances.net_worth_cents, 22700000);

    // Income = 150,000 ONLY (transfers & refund excluded!)
    assert.equal(dash.json.cashflow.this_month.income_cents, 15000000);
    // Net expense = 20,000 - 2,000 refund = 18,000 ONLY (transfers excluded!)
    assert.equal(dash.json.cashflow.this_month.expense_cents, 1800000);
    assert.equal(dash.json.cashflow.this_month.net_cash_flow_cents, 13200000);
    assert.equal(dash.json.cashflow.this_month.transfer_cents, 2500000);

    // Add USD rate (1 USD = 300.50 LKR) -> adds Rs. 30,050.00 to net worth
    const fx = await app.req('POST', '/api/exchange-rates', {
      from_currency: 'USD',
      to_currency: 'LKR',
      rate: '300.50',
      source_label: 'user_entered',
    }, userACookie);
    assert.equal(fx.status, 200);

    const dash2 = await app.req('GET', '/api/dashboard?period=this_month', undefined, userACookie);
    assert.deepEqual(dash2.json.balances.missing_currencies, []);
    assert.equal(dash2.json.balances.net_worth_cents, 22700000 + 3005000);
  });

  it('supports editing transactions with identical validation and split integrity', async () => {
    const created = await app.req('POST', '/api/transactions', {
      tx_type: 'expense',
      amount: '1000.00',
      tx_date: today,
      account_id: cashId,
      category_id: groceriesCatId,
      merchant: 'Cargills Food City',
      description: 'Original note',
    }, userACookie);
    assert.equal(created.status, 201);
    const txId = created.json.transaction.id;

    // Invalid edits rejected with same validation as adding
    const badAmt = await app.req('PUT', `/api/transactions/${txId}`, { amount: '-10' }, userACookie);
    assert.equal(badAmt.status, 400);

    const badZero = await app.req('PUT', `/api/transactions/${txId}`, { amount: '0.00' }, userACookie);
    assert.equal(badZero.status, 400);

    const badCat = await app.req('PUT', `/api/transactions/${txId}`, {
      tx_type: 'expense',
      category_id: salaryCatId,
    }, userACookie);
    assert.equal(badCat.status, 400);

    const badTransfer = await app.req('PUT', `/api/transactions/${txId}`, {
      tx_type: 'transfer',
      account_id: cashId,
      to_account_id: cashId,
    }, userACookie);
    assert.equal(badTransfer.status, 400);

    const badSplit = await app.req('PUT', `/api/transactions/${txId}`, {
      amount: '1000.00',
      splits: [
        { category_id: groceriesCatId, amount: '600.00' },
        { category_id: householdCatId, amount: '300.00' },
      ],
    }, userACookie);
    assert.equal(badSplit.status, 400);

    // Valid edit with exact balanced splits
    const okEdit = await app.req('PUT', `/api/transactions/${txId}`, {
      amount: '1250.50',
      merchant: 'Cargills Updated',
      description: 'Edited note',
      remember_merchant: true,
      splits: [
        { category_id: groceriesCatId, amount: '750.50', description: 'Food' },
        { category_id: householdCatId, amount: '500.00', description: 'Soap' },
      ],
    }, userACookie);
    assert.equal(okEdit.status, 200);
    assert.equal(okEdit.json.transaction.amount_cents, 125050);
    assert.equal(okEdit.json.transaction.merchant, 'Cargills Updated');
    assert.equal(okEdit.json.transaction.splits.length, 2);

    // Cash balance reflects edited amount: 15,000 - 1,250.50 = 13,749.50
    const accs = await app.req('GET', '/api/accounts', undefined, userACookie);
    const cashAcc = accs.json.accounts.find((a) => a.id === cashId);
    assert.equal(cashAcc.balance_cents, 1374950);

    // Clean up edited transaction
    const del = await app.req('DELETE', `/api/transactions/${txId}`, undefined, userACookie);
    assert.equal(del.status, 200);
  });

  it('enforces strict per-user data isolation', async () => {
    const listA = await app.req('GET', '/api/transactions', undefined, userACookie);
    const txIdA = listA.json.transactions[0].id;

    // User B cannot see, edit, delete, or attach to User A's records
    const listB = await app.req('GET', '/api/transactions', undefined, userBCookie);
    assert.equal(listB.json.transactions.length, 0);

    const getB = await app.req('GET', `/api/transactions/${txIdA}`, undefined, userBCookie);
    assert.equal(getB.status, 404);

    const editB = await app.req('PUT', `/api/transactions/${txIdA}`, { amount: '1.00' }, userBCookie);
    assert.equal(editB.status, 404);

    const delB = await app.req('DELETE', `/api/transactions/${txIdA}`, undefined, userBCookie);
    assert.equal(delB.status, 404);

    const stealAcc = await app.req('POST', '/api/transactions', {
      tx_type: 'expense',
      amount: '500.00',
      tx_date: today,
      account_id: bankId,
    }, userBCookie);
    assert.equal(stealAcc.status, 404);
  });

  it('computes budgets, goals, SMS import with duplicate check, CSV export, and theme preference', async () => {
    // Budget for Groceries (20,000 spent - 2,000 refund = 18,000 net spent)
    const bud = await app.req('POST', '/api/budgets', {
      name: 'Groceries Budget',
      period_type: 'monthly',
      category_id: groceriesCatId,
      amount: '25000.00',
    }, userACookie);
    assert.equal(bud.status, 201);
    assert.equal(bud.json.budget.spent_cents, 1800000);
    assert.equal(bud.json.budget.remaining_cents, 700000);

    // Goal linked to cash account (does not inflate net worth)
    const goal = await app.req('POST', '/api/goals', {
      name: 'Emergency Cash',
      target_amount: '50000.00',
      linked_account_id: cashId,
    }, userACookie);
    assert.equal(goal.status, 201);
    assert.equal(goal.json.goal.current_saved_cents, 1500000);

    // SMS OTP rejected
    const otp = await app.req('POST', '/api/sms/parse', {
      text: 'Your HNB OTP is 991234. Do not share.',
    }, userACookie);
    assert.equal(otp.status, 400);

    // SMS valid parse + import + duplicate detection
    const smsText = `Sampath Bank: Debit LKR 950.00 at PickMe on ${today} Ref: SMP7788`;
    const parsed1 = await app.req('POST', '/api/sms/parse', { text: smsText }, userACookie);
    assert.equal(parsed1.status, 201);
    assert.equal(parsed1.json.event.status, 'pending_review');
    assert.ok(parsed1.json.suggested_category_id);

    const imp = await app.req('POST', `/api/sms/${parsed1.json.event.id}/import`, {
      tx_type: 'expense',
      amount: '950.00',
      tx_date: today,
      account_id: bankId,
      category_id: parsed1.json.suggested_category_id,
      merchant: 'PickMe',
      reference_number: 'SMP7788',
    }, userACookie);
    assert.equal(imp.status, 201);

    const parsed2 = await app.req('POST', '/api/sms/parse', { text: smsText }, userACookie);
    assert.equal(parsed2.status, 201);
    assert.equal(parsed2.json.event.status, 'duplicate');

    // CSV export
    const csv = await app.req('GET', '/api/transactions/export.csv', undefined, userACookie);
    assert.equal(csv.status, 200);
    assert.ok(csv.text.includes('SMP7788'));

    // Theme toggle persistence
    const th = await app.req('PATCH', '/api/me', { theme: 'light' }, userACookie);
    assert.equal(th.status, 200);
    assert.equal(th.json.user.theme, 'light');

    // Account with transactions is archived rather than hard-deleted
    const arch = await app.req('DELETE', `/api/accounts/${bankId}`, undefined, userACookie);
    assert.equal(arch.status, 200);
    assert.equal(arch.json.archived, true);

    // Account deletion requires password confirmation
    const badDel = await app.req('DELETE', '/api/me', { password: 'wrong' }, userBCookie);
    assert.equal(badDel.status, 403);
    const okDel = await app.req('DELETE', '/api/me', { password: 'AnotherPassword1!' }, userBCookie);
    assert.equal(okDel.status, 200);
  });

  it('supports Miss. Finora assistant, notifications, updates, and weekly reports', async () => {
    // New user automatically gets a welcome notification from Miss. Finora
    const notifs0 = await app.req('GET', '/api/notifications', undefined, userACookie);
    assert.equal(notifs0.status, 200);
    assert.ok(notifs0.json.unread_count >= 1);

    // Chat: First-logger journey & live summary grounded in real data
    const guide = await app.req('POST', '/api/assistant/chat', { message: 'Guide me as a new user' }, userACookie);
    assert.equal(guide.status, 201);
    assert.ok(guide.json.reply.content.includes('First-Logger Journey'));
    assert.ok(guide.json.reply.actions.length > 0);

    const summary = await app.req('POST', '/api/assistant/chat', { message: 'Give me a summary report' }, userACookie);
    assert.equal(summary.status, 201);
    assert.ok(summary.json.reply.content.includes('Net Worth'));
    assert.ok(summary.json.reply.content.includes('Transfers between your own accounts'));

    const updates = await app.req('POST', '/api/assistant/chat', { message: 'Latest updates' }, userACookie);
    assert.equal(updates.status, 201);
    assert.ok(updates.json.reply.content.includes('Miss. Finora'));

    // Affordability check uses actual available balance
    const afford = await app.req('POST', '/api/assistant/chat', { message: 'Can I afford Rs. 1,000?' }, userACookie);
    assert.equal(afford.status, 201);
    assert.ok(afford.json.reply.content.includes('available money'));

    // History persisted
    const hist = await app.req('GET', '/api/assistant/messages', undefined, userACookie);
    assert.equal(hist.status, 200);
    assert.equal(hist.json.messages.length, 8); // 4 user + 4 assistant

    // Weekly report generation (email not configured -> honestly reports not_configured, still notifies in-app)
    const enableMail = await app.req('PATCH', '/api/me', {
      weekly_report_enabled: true,
      email_reports_enabled: true,
    }, userACookie);
    assert.equal(enableMail.status, 200);
    assert.equal(enableMail.json.user.email_reports_enabled, true);

    const gen = await app.req('POST', '/api/reports/weekly/generate', {}, userACookie);
    assert.equal(gen.status, 201);
    assert.equal(gen.json.report.email_status, 'not_configured');
    assert.ok(gen.json.report.summary_text.includes('Miss. Finora weekly summary'));

    const notifs1 = await app.req('GET', '/api/notifications', undefined, userACookie);
    assert.ok(notifs1.json.notifications.some((n) => n.kind === 'weekly_report'));

    // Mark all read
    const readAll = await app.req('POST', '/api/notifications/read-all', {}, userACookie);
    assert.equal(readAll.status, 200);
    const notifs2 = await app.req('GET', '/api/notifications', undefined, userACookie);
    assert.equal(notifs2.json.unread_count, 0);

    // Clear chat
    const clr = await app.req('DELETE', '/api/assistant/messages', undefined, userACookie);
    assert.equal(clr.status, 200);
    const hist2 = await app.req('GET', '/api/assistant/messages', undefined, userACookie);
    assert.equal(hist2.json.messages.length, 0);
    assert.equal(hist2.json.ai_status.configured, false);
    assert.equal(hist2.json.ai_status.provider, 'local');
    assert.equal(hist2.json.ai_status.apiKey, undefined);

    // Slash commands
    const help = await app.req('POST', '/api/assistant/chat', { message: '/help' }, userACookie);
    assert.equal(help.status, 201);
    assert.ok(help.json.reply.content.includes('/balance'));
    assert.ok(help.json.reply.content.includes('/spend'));

    const bal = await app.req('POST', '/api/assistant/chat', { message: '/balance' }, userACookie);
    assert.equal(bal.status, 201);
    assert.ok(bal.json.reply.content.includes('Net Worth'));

    const budCmd = await app.req('POST', '/api/assistant/chat', { message: '/budgets' }, userACookie);
    assert.equal(budCmd.status, 201);
    assert.ok(budCmd.json.reply.content.includes('Groceries Budget'));

    const goalsCmd = await app.req('POST', '/api/assistant/chat', { message: '/goals' }, userACookie);
    assert.equal(goalsCmd.status, 201);
    assert.ok(goalsCmd.json.reply.content.includes('Emergency Cash'));

    const topCmd = await app.req('POST', '/api/assistant/chat', { message: '/top' }, userACookie);
    assert.equal(topCmd.status, 201);
    assert.ok(topCmd.json.reply.content.includes('Top Spending Categories'));

    // /spend returns a prefill action and does NOT auto-insert transactions
    const beforeTx = await app.req('GET', '/api/transactions', undefined, userACookie);
    const spend = await app.req('POST', '/api/assistant/chat', { message: '/spend 850.50 PickMe' }, userACookie);
    assert.equal(spend.status, 201);
    assert.equal(spend.json.reply.actions[0].prefill_tx.amount, '850.50');
    assert.equal(spend.json.reply.actions[0].prefill_tx.merchant, 'PickMe');
    const afterTx = await app.req('GET', '/api/transactions', undefined, userACookie);
    assert.equal(afterTx.json.pagination.total, beforeTx.json.pagination.total);

    // UI slash command returns client_effect
    const snowCmd = await app.req('POST', '/api/assistant/chat', { message: '/snow off' }, userACookie);
    assert.equal(snowCmd.status, 201);
    assert.equal(snowCmd.json.reply.client_effect.snow, false);

    const privCmd = await app.req('POST', '/api/assistant/chat', { message: '/privacy on' }, userACookie);
    assert.equal(privCmd.status, 201);
    assert.equal(privCmd.json.reply.client_effect.privacy, true);

    // Onboarding tour status persists cleanly in DB
    const tourDone = await app.req('PATCH', '/api/me', { tour_completed: true }, userACookie);
    assert.equal(tourDone.status, 200);
    assert.equal(tourDone.json.user.tour_completed, true);
    const meCheck = await app.req('GET', '/api/me', undefined, userACookie);
    assert.equal(meCheck.json.user.tour_completed, true);
  });

  it('supports Gemini and OpenAI-compatible AI config without leaking API keys', async () => {
    const { getPublicAiStatus, askLiveLlm } = require('../src/aiProvider');
    const prevGemini = process.env.GEMINI_API_KEY;
    const prevOpenai = process.env.OPENAI_API_KEY;
    const prevProvider = process.env.FINORA_AI_PROVIDER;
    try {
      delete process.env.FINORA_AI_PROVIDER;
      delete process.env.OPENAI_API_KEY;
      process.env.GEMINI_API_KEY = 'fake-test-gemini-key';
      const st = getPublicAiStatus();
      assert.equal(st.configured, true);
      assert.equal(st.provider, 'gemini');
      assert.equal('apiKey' in st, false);

      // Mock fetch for Gemini response
      const res = await askLiveLlm({
        systemPrompt: 'Test system prompt',
        history: [],
        userMessage: 'Hi',
        fetchImpl: async () => ({
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: 'Hello from mocked Gemini!' }] } }],
          }),
        }),
      });
      assert.equal(res.ok, true);
      assert.equal(res.text, 'Hello from mocked Gemini!');

      // OpenAI-compatible fallback test
      delete process.env.GEMINI_API_KEY;
      process.env.OPENAI_API_KEY = 'fake-test-openai-key';
      const st2 = getPublicAiStatus();
      assert.equal(st2.provider, 'openai');
      const res2 = await askLiveLlm({
        systemPrompt: 'Test',
        history: [],
        userMessage: 'Hi',
        fetchImpl: async () => ({
          ok: true,
          json: async () => ({
            choices: [{ message: { content: 'Hello from mocked OpenAI!' } }],
          }),
        }),
      });
      assert.equal(res2.ok, true);
      assert.equal(res2.text, 'Hello from mocked OpenAI!');
    } finally {
      if (prevGemini === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prevGemini;
      if (prevOpenai === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prevOpenai;
      if (prevProvider === undefined) delete process.env.FINORA_AI_PROVIDER; else process.env.FINORA_AI_PROVIDER = prevProvider;
    }
  });
});
