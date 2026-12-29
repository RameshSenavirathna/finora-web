'use strict';

const { formatCentsDisplay, parseAmountToCents } = require('./money');
const {
  todayISO,
  addDaysISO,
  monthBoundsISO,
  getRateMap,
  computeAccountBalances,
  summarizeFlow,
  computeCategoryBreakdown,
  computeBudgetsStatus,
  computeGoalsProgress,
} = require('./finance');
const { sendEmail } = require('./mailer');
const { askLiveLlm, getPublicAiStatus } = require('./aiProvider');

/**
 * Real FINORA release / update messages shown by Miss. Finora.
 */
const UPDATE_MESSAGES = [
  {
    version: 'v1.2',
    title: 'Meet Miss. Finora & Weekly Reports',
    detail: 'I am now live in the bottom-right corner to guide new users, find pages, build live summaries, generate weekly reports, and send system notifications.',
  },
  {
    version: 'v1.1',
    title: 'Christmas Snow Mode',
    detail: 'Click the snowflake icon in the top bar anytime to toggle gentle falling snow across dark and light modes.',
  },
  {
    version: 'v1.0',
    title: 'Edit Transactions, Dark Theme & SMS Parser',
    detail: 'Click Edit on any transaction to fill the form, save with full validation, or cancel safely. Dark navy/lavender theme is default with a saved day/night toggle.',
  },
];

function escapeHtmlBasic(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function getPreviousWeekRange(refToday = todayISO()) {
  // Returns the most recent 7-day window ending today (or Mon-Sun if invoked on Monday).
  const end = refToday;
  const start = addDaysISO(refToday, -6);
  return { start, end };
}

function buildWeeklyReportData(db, user, range = getPreviousWeekRange()) {
  const cur = user.preferred_currency || 'LKR';
  const rateMap = getRateMap(db, user.id, cur);
  const { accounts } = computeAccountBalances(db, user.id, { baseCurrency: cur });
  const flow = summarizeFlow(db, user.id, range.start, range.end, cur, rateMap);
  const categories = computeCategoryBreakdown(db, user.id, range.start, range.end, cur, rateMap);
  const budgets = computeBudgetsStatus(db, user.id, cur, range.end);

  let assetsCents = 0;
  let liabilitiesCents = 0;
  for (const a of accounts) {
    if (a.base_balance_cents === null) continue;
    if (a.is_liability) liabilitiesCents += Math.max(0, a.base_balance_cents);
    else assetsCents += a.base_balance_cents;
  }
  const netWorthCents = assetsCents - liabilitiesCents;

  const txCount = db.prepare(`
    SELECT COUNT(*) AS cnt FROM transactions
    WHERE user_id = ? AND tx_date >= ? AND tx_date <= ?
  `).get(user.id, range.start, range.end).cnt;

  const topCat = categories[0] || null;
  const lines = [
    `Hi ${user.display_name}! Here is your Miss. Finora weekly summary for ${range.start} to ${range.end}:`,
    '',
    `• Transactions logged: ${txCount}`,
    `• Income: ${formatCentsDisplay(flow.income_cents, cur)}`,
    `• Expenses (net of refunds): ${formatCentsDisplay(flow.expense_cents, cur)}`,
    `• Net cash flow: ${formatCentsDisplay(flow.net_cash_flow_cents, cur)}`,
    `• Transfers (excluded from income/expense): ${formatCentsDisplay(flow.transfer_cents, cur)}`,
    `• Current Net Worth: ${formatCentsDisplay(netWorthCents, cur)}`,
  ];

  if (topCat) {
    lines.push(`• Top spending category: ${topCat.name} (${formatCentsDisplay(topCat.amount_cents, cur)})`);
  }
  const overBudgets = budgets.filter((b) => b.status === 'exceeded' || b.status === 'warning');
  if (overBudgets.length > 0) {
    lines.push(`• Budget alert: ${overBudgets.map((b) => `${b.name} (${b.pct_used}%)`).join(', ')}`);
  }
  lines.push('', 'Tip: Every figure above comes strictly from your recorded FINORA data. Reply inside the app anytime if you want a breakdown!');

  const summaryText = lines.join('\n');
  const html = `
    <div style="font-family:Segoe UI,Arial,sans-serif;background:#050a09;color:#f2f9f7;padding:24px;border-radius:12px;border:1px solid #097355;">
      <h2 style="color:#b8dbd3;margin:0 0 8px;">Miss. Finora — Weekly Financial Report</h2>
      <p style="color:#93bcb1;margin:0 0 16px;">Hi ${escapeHtmlBasic(user.display_name)}, here is your summary for <strong>${escapeHtmlBasic(range.start)}</strong> to <strong>${escapeHtmlBasic(range.end)}</strong>:</p>
      <ul style="line-height:1.8;padding-left:18px;">
        <li>Transactions logged: <strong>${txCount}</strong></li>
        <li>Income: <strong style="color:#34d399;">${escapeHtmlBasic(formatCentsDisplay(flow.income_cents, cur))}</strong></li>
        <li>Expenses (net): <strong style="color:#fb7185;">${escapeHtmlBasic(formatCentsDisplay(flow.expense_cents, cur))}</strong></li>
        <li>Net cash flow: <strong>${escapeHtmlBasic(formatCentsDisplay(flow.net_cash_flow_cents, cur))}</strong></li>
        <li>Transfers (excluded): ${escapeHtmlBasic(formatCentsDisplay(flow.transfer_cents, cur))}</li>
        <li>Current Net Worth: <strong style="color:#b8dbd3;">${escapeHtmlBasic(formatCentsDisplay(netWorthCents, cur))}</strong></li>
        ${topCat ? `<li>Top category: <strong>${escapeHtmlBasic(topCat.name)}</strong> (${escapeHtmlBasic(formatCentsDisplay(topCat.amount_cents, cur))})</li>` : ''}
      </ul>
      <p style="color:#93bcb1;font-size:12px;margin-top:16px;">Generated strictly from your recorded FINORA transactions.</p>
    </div>
  `.trim();

  return {
    week_start: range.start,
    week_end: range.end,
    tx_count: txCount,
    currency: cur,
    flow,
    net_worth_cents: netWorthCents,
    assets_cents: assetsCents,
    liabilities_cents: liabilitiesCents,
    top_categories: categories.slice(0, 5),
    budget_alerts: overBudgets.map((b) => ({ name: b.name, pct_used: b.pct_used, status: b.status })),
    summary_text: summaryText,
    html,
  };
}

/**
 * Generates (or updates for the current week) a user's weekly report, creates a system
 * notification from Miss. Finora, and sends email ONLY if SMTP is configured and opted in.
 */
async function generateWeeklyReportForUser(db, user, { force = false, sendMail = true } = {}) {
  const range = getPreviousWeekRange();
  const existing = db.prepare(`
    SELECT * FROM weekly_reports WHERE user_id = ? AND week_start = ?
  `).get(user.id, range.start);
  if (existing && !force) {
    return { report: existing, created: false };
  }

  const data = buildWeeklyReportData(db, user, range);
  let emailStatus = 'skipped';
  let emailNote = 'Email weekly reports are turned off in Settings.';

  if (sendMail && user.email_reports_enabled) {
    const mailRes = await sendEmail({
      to: user.email,
      subject: `Miss. Finora Weekly Report (${range.start} to ${range.end})`,
      text: data.summary_text,
      html: data.html,
    });
    emailStatus = mailRes.status;
    emailNote = mailRes.note;
  }

  const reportPayload = JSON.stringify({
    tx_count: data.tx_count,
    currency: data.currency,
    flow: data.flow,
    net_worth_cents: data.net_worth_cents,
    assets_cents: data.assets_cents,
    liabilities_cents: data.liabilities_cents,
    top_categories: data.top_categories,
    budget_alerts: data.budget_alerts,
  });

  if (existing) {
    db.prepare(`
      UPDATE weekly_reports
      SET week_end = ?, summary_text = ?, report_json = ?, email_status = ?, email_note = ?, created_at = datetime('now')
      WHERE id = ? AND user_id = ?
    `).run(range.end, data.summary_text, reportPayload, emailStatus, emailNote, existing.id, user.id);
  } else {
    db.prepare(`
      INSERT INTO weekly_reports (user_id, week_start, week_end, summary_text, report_json, email_status, email_note)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(user.id, range.start, range.end, data.summary_text, reportPayload, emailStatus, emailNote);
  }

  const saved = db.prepare('SELECT * FROM weekly_reports WHERE user_id = ? AND week_start = ?').get(user.id, range.start);

  const cur = user.preferred_currency || 'LKR';
  db.prepare(`
    INSERT INTO notifications (user_id, title, message, kind, action_view)
    VALUES (?, ?, ?, 'weekly_report', 'weekly_report')
  `).run(
    user.id,
    `Weekly Report Ready (${range.start} → ${range.end})`,
    `Miss. Finora: ${data.tx_count} txn(s) • Income ${formatCentsDisplay(data.flow.income_cents, cur)} • Spent ${formatCentsDisplay(data.flow.expense_cents, cur)} • Net Worth ${formatCentsDisplay(data.net_worth_cents, cur)}.`
  );

  return { report: saved, created: true };
}

/**
 * Generates weekly reports for all opted-in users (called by scheduler on Mondays).
 */
async function runScheduledWeeklyReports(db, { forceDay = false } = {}) {
  const colomboDay = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Colombo',
    weekday: 'short',
  }).format(new Date());

  if (!forceDay && colomboDay !== 'Mon') {
    return { ran: false, reason: `Today is ${colomboDay} (scheduled for Monday).`, count: 0 };
  }

  const users = db.prepare(`
    SELECT id, email, display_name, preferred_currency, weekly_report_enabled, email_reports_enabled
    FROM users WHERE weekly_report_enabled = 1
  `).all();

  let count = 0;
  for (const u of users) {
    const res = await generateWeeklyReportForUser(db, u, { force: false, sendMail: true });
    if (res.created) count += 1;
  }
  return { ran: true, count };
}

/**
 * Conversational Miss. Finora response engine — strictly grounded in live SQLite data.
 */
function replyAsMissFinora(db, user, rawMessage) {
  const msg = String(rawMessage || '').trim();
  const q = msg.toLowerCase();
  const cur = user.preferred_currency || 'LKR';
  const today = todayISO();
  const monthB = monthBoundsISO(today);
  const rateMap = getRateMap(db, user.id, cur);

  const { accounts } = computeAccountBalances(db, user.id, { baseCurrency: cur });
  const txCount = db.prepare('SELECT COUNT(*) AS cnt FROM transactions WHERE user_id = ?').get(user.id).cnt;
  const monthFlow = summarizeFlow(db, user.id, monthB.start, monthB.end, cur, rateMap);
  const weekFlow = summarizeFlow(db, user.id, addDaysISO(today, -6), today, cur, rateMap);
  const cats = computeCategoryBreakdown(db, user.id, monthB.start, monthB.end, cur, rateMap);
  const budgets = computeBudgetsStatus(db, user.id, cur, today);
  const goals = computeGoalsProgress(db, user.id, cur);
  const pendingSms = db.prepare("SELECT COUNT(*) AS cnt FROM sms_ingestion_events WHERE user_id = ? AND status = 'pending_review'").get(user.id).cnt;

  let bankCents = 0;
  let cashCents = 0;
  let liabCents = 0;
  let assetCents = 0;
  for (const a of accounts) {
    if (a.base_balance_cents === null) continue;
    if (a.is_liability) liabCents += Math.max(0, a.base_balance_cents);
    else {
      assetCents += a.base_balance_cents;
      if (a.group === 'cash') cashCents += a.base_balance_cents;
      else if (a.group !== 'savings') bankCents += a.base_balance_cents;
    }
  }
  const availableCents = bankCents + cashCents;
  const netWorthCents = assetCents - liabCents;

  // 1. Greeting
  if (/^(hi|hello|hey|ayubowan|good\s*(morning|afternoon|evening)|yo)\b/.test(q) && q.length < 28) {
    return {
      content: `Hi ${user.display_name}! I'm Miss. Finora ✨\n\nI can help you:\n• Walk through your first steps in FINORA\n• Find any section (Accounts, Edit Transactions, SMS Import, Budgets, Settings)\n• Build live summary or weekly reports from your real data\n• Share the latest FINORA updates\n\nWhat would you like to check?`,
      actions: [
        { label: 'First Steps Guide', prompt: 'Guide me as a new user' },
        { label: 'This Month Summary', prompt: 'Give me a summary report' },
        { label: 'Latest Updates', prompt: 'What are the latest updates?' },
      ],
    };
  }

  // 2. Updates / What's new
  if (/\b(update|updates|what(?:'s| is) new|changelog|version|release|top\s*up|news)\b/.test(q)) {
    const lines = UPDATE_MESSAGES.map((u) => `• ${u.version} — ${u.title}\n  ${u.detail}`);
    return {
      content: `Here are the latest FINORA update messages:\n\n${lines.join('\n\n')}`,
      actions: [
        { label: 'Open Weekly Reports', open: 'weekly_report' },
        { label: 'Go to Overview', view: 'overview' },
      ],
    };
  }

  // 3. First-logger journey / How it works / Tour
  if (/\b(first|start|started|beginner|new user|journey|tour|how (it|this|finora) work|guide|tutorial|help)\b/.test(q)) {
    const hasAcc = accounts.length > 0;
    const hasTx = txCount > 0;
    const hasBud = budgets.length > 0;
    const hasGoal = goals.length > 0;
    const step = (done, label) => `${done ? '✅' : '⬜'} ${label}`;
    return {
      content: [
        `Welcome to FINORA, ${user.display_name}! Here's your live First-Logger Journey:`,
        '',
        step(hasAcc, '1. Add your accounts (Bank, Cash Wallet, Credit Card) in Accounts'),
        step(hasTx, '2. Log your first income, expense, or transfer in Transactions (you can Edit anytime!)'),
        step(hasBud, '3. Set a monthly budget in Budgets & Goals'),
        step(hasGoal, '4. Add a savings goal (optionally linked to an account with zero double-counting)'),
        `• Bonus: Paste Sri Lankan bank SMS alerts in SMS Import (OTPs are blocked automatically).`,
        '',
        hasAcc && hasTx
          ? 'Awesome progress! Ask me for "weekly report" or "this month summary" anytime.'
          : 'Start with Step 1 below and I will track your progress live!',
      ].join('\n'),
      actions: [
        { label: 'Open Accounts', view: 'accounts' },
        { label: 'Open Transactions', view: 'transactions' },
        { label: 'Open SMS Import', view: 'sms' },
        { label: 'Budgets & Goals', view: 'budgets' },
      ],
    };
  }

  // 4. Weekly report request
  if (/\b(weekly|week report|last week|7 day|email report)\b/.test(q)) {
    const data = buildWeeklyReportData(db, user);
    return {
      content: data.summary_text,
      actions: [
        { label: 'Generate & Notify Me', open: 'weekly_report' },
        { label: 'Notification Settings', view: 'settings' },
      ],
    };
  }

  // 5. Affordability check ("Can I afford Rs. 5000?")
  if (/\b(afford|can i buy|enough money)\b/.test(q)) {
    const m = /(?:rs\.?|lkr)?\s*([0-9][0-9,]*(?:\.\d{1,2})?)/i.exec(msg);
    if (m) {
      try {
        const wantCents = parseAmountToCents(m[1]);
        const diff = availableCents - wantCents;
        const verdict = diff >= 0
          ? `Yes, you have enough available money (Bank + Cash: ${formatCentsDisplay(availableCents, cur)}). After spending ${formatCentsDisplay(wantCents, cur)}, you would have ${formatCentsDisplay(diff, cur)} left.`
          : `Careful — that exceeds your available Bank + Cash balance (${formatCentsDisplay(availableCents, cur)}) by ${formatCentsDisplay(-diff, cur)}.`;
        return {
          content: `${verdict}\n\nNote: This checks your recorded available balance only and excludes ${formatCentsDisplay(liabCents, cur)} in credit card/debt liabilities.`,
          actions: [
            { label: 'View Budgets', view: 'budgets' },
            { label: 'Open Accounts', view: 'accounts' },
          ],
        };
      } catch { /* fall through */ }
    }
  }

  // 6. Full summary report / monthly overview
  if (/\b(summary|report|overview|how am i doing|month|analytics|net worth|balance|total|spent|spend|income|save|saving)\b/.test(q)) {
    const topCat = cats[0]
      ? `\n• Top expense category: ${cats[0].icon} ${cats[0].name} (${formatCentsDisplay(cats[0].amount_cents, cur)})`
      : '';
    const smsLine = pendingSms > 0 ? `\n• You have ${pendingSms} SMS alert(s) waiting in SMS Import.` : '';
    const budAlert = budgets.find((b) => b.status !== 'ok');
    const budLine = budAlert ? `\n• Budget heads-up: ${budAlert.name} is at ${budAlert.pct_used}%.` : '';
    return {
      content: [
        `Here is your live FINORA summary (${cur}):`,
        '',
        `• Net Worth: ${formatCentsDisplay(netWorthCents, cur)}`,
        `• Available (Bank + Cash): ${formatCentsDisplay(availableCents, cur)}`,
        `• Credit Card & Debt: ${formatCentsDisplay(liabCents, cur)}`,
        `• This Month Income: ${formatCentsDisplay(monthFlow.income_cents, cur)}`,
        `• This Month Expenses (net): ${formatCentsDisplay(monthFlow.expense_cents, cur)}`,
        `• Net Cash Flow: ${formatCentsDisplay(monthFlow.net_cash_flow_cents, cur)}${monthFlow.savings_rate_pct !== null ? ` (${monthFlow.savings_rate_pct}% savings rate)` : ''}`,
        `• Last 7 days spent: ${formatCentsDisplay(weekFlow.expense_cents, cur)}`,
        topCat + budLine + smsLine,
        '',
        'Transfers between your own accounts are never counted as income or expense.',
      ].filter((line) => line !== '').join('\n'),
      actions: [
        { label: 'Open Overview', view: 'overview' },
        { label: 'Save Weekly Report', open: 'weekly_report' },
        { label: 'Export CSV', href: '/api/transactions/export.csv' },
      ],
    };
  }

  // 7. Finding areas / Navigation help
  if (/\b(where|find|open|go to|navigate|edit|delete|split|transfer|card|account|sms|budget|goal|snow|dark|light|theme|privacy|export|backup|csv|setting)\b/.test(q)) {
    if (/\b(snow|xmas|christmas|dark|light|theme|night|day)\b/.test(q)) {
      return {
        content: 'Look at the top-right bar! Click ❄️ to toggle Christmas snow, 👁️ for Privacy Mode (blurs balances), and ☀️/🌙 to switch between Dark and Light mode. All preferences are remembered automatically.',
        actions: [{ label: 'Open Settings', view: 'settings' }],
      };
    }
    if (/\b(sms|bank alert|import|paste)\b/.test(q)) {
      return {
        content: 'Go to SMS Import to paste transaction alerts from Sri Lankan banks (BOC, Commercial, HNB, Sampath, FriMi, etc.). OTP messages are blocked automatically and duplicates are flagged before saving.',
        actions: [{ label: 'Open SMS Import', view: 'sms' }],
      };
    }
    if (/\b(account|card|cash|bank|opening balance)\b/.test(q)) {
      return {
        content: 'Open Accounts to add or edit Savings, Cash Wallets, Fixed Deposits, Foreign Currency accounts, and Credit Cards. Credit cards are tracked as liabilities so net worth stays accurate.',
        actions: [{ label: 'Open Accounts', view: 'accounts' }],
      };
    }
    if (/\b(budget|goal|saving target)\b/.test(q)) {
      return {
        content: 'Open Budgets & Goals to set weekly, monthly, or annual spending limits and savings goals. Linking a goal to an account avoids double-counting in your net worth.',
        actions: [{ label: 'Budgets & Goals', view: 'budgets' }],
      };
    }
    if (/\b(export|backup|csv|json|delete account|fx|rate|currency)\b/.test(q)) {
      return {
        content: 'Open Settings to download your Transactions CSV or full JSON backup, enter exchange rates, add custom categories, manage weekly email notifications, or delete your account.',
        actions: [
          { label: 'Open Settings', view: 'settings' },
          { label: 'Download CSV', href: '/api/transactions/export.csv' },
        ],
      };
    }
    return {
      content: 'Open Transactions to add, Edit (click Edit on any row to fill the form, then Save changes or Cancel), Duplicate, Split expenses, Delete, search, filter, or export CSV.',
      actions: [{ label: 'Open Transactions', view: 'transactions' }],
    };
  }

  // 8. Friendly fallback with helpful quick actions
  return {
    content: `I'm Miss. Finora — I didn't quite catch that yet in Local Mode. Add a Gemini or OpenAI key in .env to unlock live AI chat, or try a command like:\n• /help — see all commands\n• /balance — account balances\n• /summary — monthly overview\n• /weekly — generate weekly report\n• /spend 850 PickMe — prefill an expense`,
    actions: [
      { label: 'All Commands (/help)', prompt: '/help' },
      { label: 'First Steps Guide', prompt: '/tour' },
      { label: 'Summary Report', prompt: '/summary' },
      { label: 'Weekly Report', open: 'weekly_report' },
    ],
  };
}

function buildUserFinancialContext(db, user) {
  const cur = user.preferred_currency || 'LKR';
  const today = todayISO();
  const monthB = monthBoundsISO(today);
  const rateMap = getRateMap(db, user.id, cur);
  const { accounts } = computeAccountBalances(db, user.id, { baseCurrency: cur });
  const monthFlow = summarizeFlow(db, user.id, monthB.start, monthB.end, cur, rateMap);
  const weekFlow = summarizeFlow(db, user.id, addDaysISO(today, -6), today, cur, rateMap);
  const cats = computeCategoryBreakdown(db, user.id, monthB.start, monthB.end, cur, rateMap);
  const budgets = computeBudgetsStatus(db, user.id, cur, today);
  const goals = computeGoalsProgress(db, user.id, cur);
  const recentTx = db.prepare(`
    SELECT t.tx_date, t.tx_type, t.amount_cents, t.currency, t.merchant, t.description, c.name AS category_name
    FROM transactions t
    LEFT JOIN categories c ON c.id = t.category_id
    WHERE t.user_id = ?
    ORDER BY t.tx_date DESC, t.id DESC
    LIMIT 8
  `).all(user.id);

  let assetCents = 0;
  let liabCents = 0;
  let cashCents = 0;
  let bankCents = 0;
  for (const a of accounts) {
    if (a.base_balance_cents === null) continue;
    if (a.is_liability) liabCents += Math.max(0, a.base_balance_cents);
    else {
      assetCents += a.base_balance_cents;
      if (a.group === 'cash') cashCents += a.base_balance_cents;
      else if (a.group !== 'savings') bankCents += a.base_balance_cents;
    }
  }
  const netWorthCents = assetCents - liabCents;
  const accLines = accounts.map((a) => `  - ${a.name} (${a.account_type}${a.is_liability ? ', liability owed' : ''}): ${formatCentsDisplay(a.balance_cents, a.currency)}`).join('\n') || '  (none yet)';
  const catLines = cats.slice(0, 6).map((c) => `  - ${c.name}: ${formatCentsDisplay(c.amount_cents, cur)}`).join('\n') || '  (none this month)';
  const budLines = budgets.map((b) => `  - ${b.name} (${b.period_type}): spent ${formatCentsDisplay(b.spent_cents, b.currency)} / ${formatCentsDisplay(b.amount_cents, b.currency)} (${b.pct_used}%, safe/day ${formatCentsDisplay(b.safe_per_day_cents, b.currency)})`).join('\n') || '  (none)';
  const goalLines = goals.map((g) => `  - ${g.name}: ${formatCentsDisplay(g.current_saved_cents, g.currency)} / ${formatCentsDisplay(g.target_amount_cents, g.currency)} (${g.pct_complete}%)`).join('\n') || '  (none)';
  const txLines = recentTx.map((t) => `  - ${t.tx_date} ${t.tx_type} ${formatCentsDisplay(t.amount_cents, t.currency)} ${t.merchant || t.description || ''} [${t.category_name || (t.tx_type === 'transfer' ? 'Transfer' : 'Uncategorized')}]`).join('\n') || '  (none)';

  return [
    `You are Miss. Finora, the warm, sharp, concise AI assistant inside FINORA, a Sri Lankan personal finance app (default currency LKR / Rs.).`,
    `Date today (Asia/Colombo): ${today}. User: ${user.display_name}. Base currency: ${cur}.`,
    `Rules:`,
    `- Answer ONLY from the verified snapshot below when citing balances/totals. NEVER invent numbers or fake bank data.`,
    `- Internal transfers are NEVER income or expense. Credit card accounts are liabilities (amount owed).`,
    `- Keep answers friendly, clear, and concise (short bullets when helpful). You can reply in English, Sinhala, or Singlish matching the user's language.`,
    `- You can guide users to these app sections: Overview, Transactions (add/edit/split/export CSV), Accounts, Budgets & Goals, SMS Import (paste Sri Lankan bank alerts; OTPs blocked), Settings (currency, FX rates, weekly email reports, theme, privacy, backups).`,
    `- Never ask for bank passwords, PINs, or OTPs. Never claim to execute a transaction automatically — suggest logging it in Transactions.`,
    '',
    `VERIFIED USER SNAPSHOT:`,
    `Net Worth: ${formatCentsDisplay(netWorthCents, cur)} | Available (Bank+Cash): ${formatCentsDisplay(bankCents + cashCents, cur)} | Liabilities: ${formatCentsDisplay(liabCents, cur)}`,
    `This Month (${monthB.start} to ${monthB.end}): Income ${formatCentsDisplay(monthFlow.income_cents, cur)}, Expenses (net) ${formatCentsDisplay(monthFlow.expense_cents, cur)}, Net Flow ${formatCentsDisplay(monthFlow.net_cash_flow_cents, cur)}, Transfers (excluded) ${formatCentsDisplay(monthFlow.transfer_cents, cur)}`,
    `Last 7 Days: Income ${formatCentsDisplay(weekFlow.income_cents, cur)}, Expenses ${formatCentsDisplay(weekFlow.expense_cents, cur)}`,
    `Accounts:\n${accLines}`,
    `Top Expense Categories This Month:\n${catLines}`,
    `Budgets:\n${budLines}`,
    `Goals:\n${goalLines}`,
    `Recent Transactions:\n${txLines}`,
  ].join('\n');
}

async function handleSlashCommand(db, user, msg) {
  const cur = user.preferred_currency || 'LKR';
  const today = todayISO();
  const monthB = monthBoundsISO(today);
  const rateMap = getRateMap(db, user.id, cur);
  const parts = msg.trim().split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const rest = msg.trim().slice(cmd.length).trim();

  if (cmd === '/help' || cmd === '/commands') {
    return {
      content: [
        'Miss. Finora Commands:',
        '• /help — show all commands',
        '• /tour — live first-logger checklist',
        '• /balance — every account balance & Net Worth',
        '• /summary — monthly financial overview',
        '• /top — top spending categories this month',
        '• /budgets — budget health & safe-to-spend/day',
        '• /goals — financial goals progress',
        '• /weekly — generate & save weekly report + notification',
        '• /spend 1250 Keells — prefill an expense to confirm & save',
        '• /income 150000 Salary — prefill an income to confirm & save',
        '• /updates — latest FINORA release messages',
        '• /theme dark | /theme light — switch theme',
        '• /snow on | /snow off — toggle Christmas snow',
        '• /privacy on | /privacy off — blur/show balances',
        '• /export — download Transactions CSV',
      ].join('\n'),
      actions: [
        { label: '/balance', prompt: '/balance' },
        { label: '/summary', prompt: '/summary' },
        { label: '/budgets', prompt: '/budgets' },
        { label: '/weekly', prompt: '/weekly' },
      ],
    };
  }

  if (cmd === '/balance' || cmd === '/balances' || cmd === '/accounts') {
    const { accounts } = computeAccountBalances(db, user.id, { baseCurrency: cur });
    if (!accounts.length) {
      return {
        content: 'You have no accounts yet. Add your bank, cash wallet, or credit card in Accounts!',
        actions: [{ label: 'Open Accounts', view: 'accounts' }],
      };
    }
    let assets = 0;
    let liab = 0;
    const lines = accounts.map((a) => {
      if (a.base_balance_cents !== null) {
        if (a.is_liability) liab += Math.max(0, a.base_balance_cents);
        else assets += a.base_balance_cents;
      }
      return `• ${a.name} (${a.is_liability ? 'owed' : a.currency}): ${formatCentsDisplay(a.balance_cents, a.currency)}`;
    });
    return {
      content: `Your Live Account Balances:\n\n${lines.join('\n')}\n\nTotal Assets: ${formatCentsDisplay(assets, cur)}\nTotal Liabilities: ${formatCentsDisplay(liab, cur)}\nNet Worth: ${formatCentsDisplay(assets - liab, cur)}`,
      actions: [{ label: 'Open Accounts', view: 'accounts' }],
    };
  }

  if (cmd === '/top') {
    const cats = computeCategoryBreakdown(db, user.id, monthB.start, monthB.end, cur, rateMap);
    if (!cats.length) {
      return { content: 'No expenses recorded this month yet.', actions: [{ label: 'Add Expense', view: 'transactions' }] };
    }
    const total = cats.reduce((s, c) => s + c.amount_cents, 0);
    const lines = cats.slice(0, 6).map((c, i) => {
      const pct = total > 0 ? Math.round((c.amount_cents * 1000) / total) / 10 : 0;
      return `${i + 1}. ${c.icon} ${c.name}: ${formatCentsDisplay(c.amount_cents, cur)} (${pct}%)`;
    });
    return {
      content: `Top Spending Categories (${monthB.start} → ${monthB.end}):\n\n${lines.join('\n')}`,
      actions: [{ label: 'Open Overview', view: 'overview' }],
    };
  }

  if (cmd === '/budgets') {
    const budgets = computeBudgetsStatus(db, user.id, cur, today);
    if (!budgets.length) {
      return { content: 'No budgets set yet. Create one in Budgets & Goals!', actions: [{ label: 'Create Budget', view: 'budgets' }] };
    }
    const lines = budgets.map((b) => `• ${b.name} (${b.period_type}): ${formatCentsDisplay(b.spent_cents, b.currency)} / ${formatCentsDisplay(b.amount_cents, b.currency)} (${b.pct_used}%) — Safe/day: ${formatCentsDisplay(b.safe_per_day_cents, b.currency)}`);
    return {
      content: `Your Live Budget Status:\n\n${lines.join('\n')}`,
      actions: [{ label: 'Open Budgets & Goals', view: 'budgets' }],
    };
  }

  if (cmd === '/goals') {
    const goals = computeGoalsProgress(db, user.id, cur);
    if (!goals.length) {
      return { content: 'No goals added yet. Start one in Budgets & Goals!', actions: [{ label: 'Add Goal', view: 'budgets' }] };
    }
    const lines = goals.map((g) => `• ${g.name}: ${formatCentsDisplay(g.current_saved_cents, g.currency)} / ${formatCentsDisplay(g.target_amount_cents, g.currency)} (${g.pct_complete}%)${g.months_to_goal !== null ? ` • ~${g.months_to_goal} mo left` : ''}`);
    return {
      content: `Your Financial Goals:\n\n${lines.join('\n')}`,
      actions: [{ label: 'Open Budgets & Goals', view: 'budgets' }],
    };
  }

  if (cmd === '/weekly') {
    const freshUser = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    const res = await generateWeeklyReportForUser(db, freshUser, { force: true, sendMail: true });
    return {
      content: `${res.report.summary_text}\n\nNotification saved! (Email status: ${res.report.email_status.replace('_', ' ')})`,
      actions: [{ label: 'Open Weekly Reports', open: 'weekly_report' }],
    };
  }

  if (cmd === '/spend' || cmd === '/income') {
    const txType = cmd === '/income' ? 'income' : 'expense';
    const m = /^(?:rs\.?|lkr)?\s*([0-9][0-9,]*(?:\.\d{1,2})?)\s*(.*)$/i.exec(rest);
    if (!m) {
      return {
        content: `Usage: ${cmd} <amount> <description>\nExample: ${cmd === '/income' ? '/income 150000 Salary' : '/spend 1250 Keells'}`,
        actions: [],
      };
    }
    let cents;
    try {
      cents = parseAmountToCents(m[1]);
    } catch (err) {
      return { content: `Invalid amount: ${err.message}`, actions: [] };
    }
    const note = m[2].trim();
    return {
      content: `Got it! For your safety I never save transactions automatically.\n\nReady to prefill:\n• Type: ${txType}\n• Amount: ${formatCentsDisplay(cents, cur)}\n${note ? `• Merchant / Note: ${note}\n` : ''}\nClick below to review, pick account/category, and save.`,
      actions: [
        {
          label: `Review & Save ${txType}`,
          prefill_tx: { tx_type: txType, amount: (cents / 100).toFixed(2), merchant: note, tx_date: today },
        },
      ],
    };
  }

  if (cmd === '/summary') return replyAsMissFinora(db, user, 'summary report');
  if (cmd === '/tour' || cmd === '/guide') return replyAsMissFinora(db, user, 'guide me as a new user');
  if (cmd === '/updates') return replyAsMissFinora(db, user, 'latest updates');
  if (cmd === '/export') {
    return {
      content: 'Click below to download your full Transactions CSV (protected against formula injection).',
      actions: [{ label: 'Download CSV', href: '/api/transactions/export.csv' }],
    };
  }
  if (cmd === '/theme') {
    const mode = parts[1]?.toLowerCase() === 'light' ? 'light' : 'dark';
    return {
      content: `Switching theme to ${mode} mode!`,
      actions: [{ label: `Apply ${mode} theme`, ui_cmd: { theme: mode } }],
      client_effect: { theme: mode },
    };
  }
  if (cmd === '/snow') {
    const on = parts[1]?.toLowerCase() !== 'off';
    return {
      content: `Christmas snow turned ${on ? 'ON ❄️' : 'OFF'}.`,
      actions: [],
      client_effect: { snow: on },
    };
  }
  if (cmd === '/privacy') {
    const on = parts[1]?.toLowerCase() !== 'off';
    return {
      content: `Privacy mode turned ${on ? 'ON (balances blurred)' : 'OFF (balances visible)'}.`,
      actions: [],
      client_effect: { privacy: on },
    };
  }

  return null;
}

async function replyAsMissFinoraAsync(db, user, rawMessage, { history = [] } = {}) {
  const msg = String(rawMessage || '').trim();
  if (msg.startsWith('/')) {
    const slash = await handleSlashCommand(db, user, msg);
    if (slash) {
      return {
        ...slash,
        engine: 'command',
        provider_label: 'Command Engine',
        model: 'built-in',
      };
    }
  }

  const aiStatus = getPublicAiStatus();
  if (aiStatus.configured) {
    const systemPrompt = buildUserFinancialContext(db, user);
    const llm = await askLiveLlm({ systemPrompt, history, userMessage: msg });
    if (llm.ok) {
      return {
        content: llm.text,
        actions: [
          { label: '/summary', prompt: '/summary' },
          { label: '/weekly', prompt: '/weekly' },
          { label: 'Transactions', view: 'transactions' },
        ],
        engine: 'live',
        provider_label: llm.provider_label,
        model: llm.model,
      };
    }
    const fallback = replyAsMissFinora(db, user, msg);
    return {
      ...fallback,
      content: `${fallback.content}\n\n(Note: Live AI fallback used — ${llm.reason})`,
      engine: 'local_fallback',
      provider_label: 'Local Smart Engine',
      model: 'built-in',
    };
  }

  const local = replyAsMissFinora(db, user, msg);
  return {
    ...local,
    engine: 'local',
    provider_label: 'Local Smart Engine',
    model: 'built-in',
  };
}

module.exports = {
  UPDATE_MESSAGES,
  getPreviousWeekRange,
  buildWeeklyReportData,
  generateWeeklyReportForUser,
  runScheduledWeeklyReports,
  buildUserFinancialContext,
  replyAsMissFinora,
  replyAsMissFinoraAsync,
};
