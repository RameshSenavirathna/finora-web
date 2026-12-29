'use strict';

const { ACCOUNT_TYPE_MAP } = require('./config');
const { convertCentsWithRateMicros } = require('./money');

function isLiabilityType(accountType) {
  const info = ACCOUNT_TYPE_MAP.get(accountType);
  return info ? info.isLiability : false;
}

function getAccountGroup(accountType) {
  const info = ACCOUNT_TYPE_MAP.get(accountType);
  return info ? info.group : 'other';
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatLocalDate(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function todayISO() {
  // Format current date in Sri Lanka timezone (Asia/Colombo, UTC+05:30)
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Colombo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === 'year').value;
  const m = parts.find((p) => p.type === 'month').value;
  const d = parts.find((p) => p.type === 'day').value;
  return `${y}-${m}-${d}`;
}

function parseISODate(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''));
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    return null;
  }
  return dt;
}

function addDaysISO(dateStr, days) {
  const dt = parseISODate(dateStr);
  dt.setUTCDate(dt.getUTCDate() + days);
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function monthBoundsISO(dateStr) {
  const dt = parseISODate(dateStr);
  const y = dt.getUTCFullYear();
  const m = dt.getUTCMonth();
  const start = `${y}-${pad2(m + 1)}-01`;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const end = `${y}-${pad2(m + 1)}-${pad2(lastDay)}`;
  return { start, end, daysInMonth: lastDay, dayOfMonth: dt.getUTCDate() };
}

function getPeriodRange(period = 'this_month', customStart = null, customEnd = null, refToday = todayISO()) {
  const dt = parseISODate(refToday);
  const y = dt.getUTCFullYear();
  const m = dt.getUTCMonth();

  switch (period) {
    case 'today':
      return { start: refToday, end: refToday, label: 'Today' };
    case 'yesterday': {
      const yday = addDaysISO(refToday, -1);
      return { start: yday, end: yday, label: 'Yesterday' };
    }
    case 'last7':
      return { start: addDaysISO(refToday, -6), end: refToday, label: 'Last 7 days' };
    case 'last30':
      return { start: addDaysISO(refToday, -29), end: refToday, label: 'Last 30 days' };
    case 'last_month': {
      const prevEnd = addDaysISO(`${y}-${pad2(m + 1)}-01`, -1);
      const { start, end } = monthBoundsISO(prevEnd);
      return { start, end, label: 'Last month' };
    }
    case 'last3m': {
      const startDt = new Date(Date.UTC(y, m - 2, 1));
      const start = `${startDt.getUTCFullYear()}-${pad2(startDt.getUTCMonth() + 1)}-01`;
      return { start, end: monthBoundsISO(refToday).end, label: 'Last 3 months' };
    }
    case 'last6m': {
      const startDt = new Date(Date.UTC(y, m - 5, 1));
      const start = `${startDt.getUTCFullYear()}-${pad2(startDt.getUTCMonth() + 1)}-01`;
      return { start, end: monthBoundsISO(refToday).end, label: 'Last 6 months' };
    }
    case 'this_year':
      return { start: `${y}-01-01`, end: `${y}-12-31`, label: 'This year' };
    case 'last_year':
      return { start: `${y - 1}-01-01`, end: `${y - 1}-12-31`, label: 'Last year' };
    case 'custom':
      if (parseISODate(customStart) && parseISODate(customEnd) && customStart <= customEnd) {
        return { start: customStart, end: customEnd, label: `${customStart} to ${customEnd}` };
      }
      return { ...monthBoundsISO(refToday), label: 'This month' };
    case 'this_month':
    default: {
      const b = monthBoundsISO(refToday);
      return { start: b.start, end: b.end, label: 'This month' };
    }
  }
}

function getRateMap(db, userId, targetCurrency = 'LKR') {
  const rows = db.prepare(`
    SELECT from_currency, to_currency, rate_micros, source_label, effective_date
    FROM exchange_rates
    WHERE user_id = ?
  `).all(userId);
  const map = new Map();
  map.set(targetCurrency, { rateMicros: 1_000_000, sourceLabel: 'official', effectiveDate: todayISO() });
  for (const r of rows) {
    if (r.to_currency === targetCurrency) {
      map.set(r.from_currency, {
        rateMicros: r.rate_micros,
        sourceLabel: r.source_label,
        effectiveDate: r.effective_date,
      });
    }
  }
  return map;
}

function convertToBase(cents, currency, baseCurrency, rateMap) {
  if (currency === baseCurrency) {
    return { cents, converted: true, rateMicros: 1_000_000, sourceLabel: 'base' };
  }
  const entry = rateMap.get(currency);
  if (!entry) {
    return { cents: null, converted: false, rateMicros: null, sourceLabel: 'missing_rate' };
  }
  return {
    cents: convertCentsWithRateMicros(cents, entry.rateMicros),
    converted: true,
    rateMicros: entry.rateMicros,
    sourceLabel: entry.sourceLabel,
  };
}

/**
 * Computes balances for all accounts of a user using strict integer-cent accounting.
 */
function computeAccountBalances(db, userId, { includeArchived = false, baseCurrency = 'LKR' } = {}) {
  const accRows = db.prepare(`
    SELECT id, name, bank_name, account_type, currency, masked_identifier,
           opening_balance_cents, credit_limit_cents, is_archived, updated_at
    FROM accounts
    WHERE user_id = ? ${includeArchived ? '' : 'AND is_archived = 0'}
    ORDER BY is_archived ASC, id ASC
  `).all(userId);

  const txRows = db.prepare(`
    SELECT tx_type, amount_cents, account_id, to_account_id, tx_date
    FROM transactions
    WHERE user_id = ?
  `).all(userId);

  const { start: mStart, end: mEnd } = monthBoundsISO(todayISO());
  const deltaByAccount = new Map();
  const monthInByAccount = new Map();
  const monthOutByAccount = new Map();

  for (const tx of txRows) {
    const inMonth = tx.tx_date >= mStart && tx.tx_date <= mEnd;
    if (tx.tx_type === 'income') {
      deltaByAccount.set(tx.account_id, (deltaByAccount.get(tx.account_id) || 0) + tx.amount_cents);
      if (inMonth) monthInByAccount.set(tx.account_id, (monthInByAccount.get(tx.account_id) || 0) + tx.amount_cents);
    } else if (tx.tx_type === 'refund') {
      // Refunds increase asset balance (or decrease liability balance).
      deltaByAccount.set(tx.account_id, (deltaByAccount.get(tx.account_id) || 0) + tx.amount_cents);
      if (inMonth) monthInByAccount.set(tx.account_id, (monthInByAccount.get(tx.account_id) || 0) + tx.amount_cents);
    } else if (tx.tx_type === 'expense') {
      deltaByAccount.set(tx.account_id, (deltaByAccount.get(tx.account_id) || 0) - tx.amount_cents);
      if (inMonth) monthOutByAccount.set(tx.account_id, (monthOutByAccount.get(tx.account_id) || 0) + tx.amount_cents);
    } else if (tx.tx_type === 'transfer') {
      deltaByAccount.set(tx.account_id, (deltaByAccount.get(tx.account_id) || 0) - tx.amount_cents);
      deltaByAccount.set(tx.to_account_id, (deltaByAccount.get(tx.to_account_id) || 0) + tx.amount_cents);
      if (inMonth) {
        monthOutByAccount.set(tx.account_id, (monthOutByAccount.get(tx.account_id) || 0) + tx.amount_cents);
        monthInByAccount.set(tx.to_account_id, (monthInByAccount.get(tx.to_account_id) || 0) + tx.amount_cents);
      }
    }
  }

  const rateMap = getRateMap(db, userId, baseCurrency);
  const missingCurrencies = new Set();

  const accounts = accRows.map((acc) => {
    const liability = isLiabilityType(acc.account_type);
    const delta = deltaByAccount.get(acc.id) || 0;
    // For asset accounts: balance = opening + delta.
    // For liability accounts (credit card / loan): stored owed amount = opening - delta.
    // Example: opening owed 10,000 + expense 2,000 (delta -2,000) => owed 12,000.
    // Repay 5,000 via transfer_in (delta +5,000) => owed 7,000.
    const balanceCents = liability ? acc.opening_balance_cents - delta : acc.opening_balance_cents + delta;
    const conv = convertToBase(balanceCents, acc.currency, baseCurrency, rateMap);
    if (!conv.converted) missingCurrencies.add(acc.currency);

    const monthInCents = monthInByAccount.get(acc.id) || 0;
    const monthOutCents = monthOutByAccount.get(acc.id) || 0;

    return {
      ...acc,
      is_liability: liability,
      group: getAccountGroup(acc.account_type),
      balance_cents: balanceCents,
      base_balance_cents: conv.cents,
      base_currency: baseCurrency,
      conversion_source: conv.sourceLabel,
      month_inflows_cents: monthInCents,
      month_outflows_cents: monthOutCents,
    };
  });

  return { accounts, missingCurrencies: [...missingCurrencies] };
}

function summarizeFlow(db, userId, startDate, endDate, baseCurrency, rateMap) {
  const rows = db.prepare(`
    SELECT tx_type, amount_cents, currency
    FROM transactions
    WHERE user_id = ? AND tx_date >= ? AND tx_date <= ?
  `).all(userId, startDate, endDate);

  let incomeCents = 0;
  let grossExpenseCents = 0;
  let refundCents = 0;
  let transferCents = 0;
  let unconvertibleCount = 0;

  for (const r of rows) {
    const conv = convertToBase(r.amount_cents, r.currency, baseCurrency, rateMap);
    if (!conv.converted) {
      unconvertibleCount += 1;
      continue;
    }
    if (r.tx_type === 'income') incomeCents += conv.cents;
    else if (r.tx_type === 'expense') grossExpenseCents += conv.cents;
    else if (r.tx_type === 'refund') refundCents += conv.cents;
    else if (r.tx_type === 'transfer') transferCents += conv.cents;
  }

  // Refunds offset expenses rather than inflating earned income.
  const expenseCents = Math.max(0, grossExpenseCents - refundCents);
  const netCashFlowCents = incomeCents - expenseCents;
  const savingsRatePct = incomeCents > 0
    ? Math.round((netCashFlowCents * 1000) / incomeCents) / 10
    : null;

  return {
    income_cents: incomeCents,
    gross_expense_cents: grossExpenseCents,
    refund_cents: refundCents,
    expense_cents: expenseCents,
    transfer_cents: transferCents,
    net_cash_flow_cents: netCashFlowCents,
    savings_rate_pct: savingsRatePct,
    unconvertible_count: unconvertibleCount,
  };
}

function computeCategoryBreakdown(db, userId, startDate, endDate, baseCurrency, rateMap) {
  const txRows = db.prepare(`
    SELECT t.id, t.tx_type, t.amount_cents, t.currency, t.category_id,
           c.name AS category_name, c.icon AS category_icon, c.group_name AS category_group
    FROM transactions t
    LEFT JOIN categories c ON c.id = t.category_id
    WHERE t.user_id = ? AND t.tx_type = 'expense' AND t.tx_date >= ? AND t.tx_date <= ?
  `).all(userId, startDate, endDate);

  const splitRows = db.prepare(`
    SELECT s.transaction_id, s.amount_cents, s.category_id,
           c.name AS category_name, c.icon AS category_icon, c.group_name AS category_group
    FROM transaction_splits s
    LEFT JOIN categories c ON c.id = s.category_id
    JOIN transactions t ON t.id = s.transaction_id
    WHERE s.user_id = ? AND t.tx_type = 'expense' AND t.tx_date >= ? AND t.tx_date <= ?
  `).all(userId, startDate, endDate);

  const splitsByTx = new Map();
  for (const s of splitRows) {
    if (!splitsByTx.has(s.transaction_id)) splitsByTx.set(s.transaction_id, []);
    splitsByTx.get(s.transaction_id).push(s);
  }

  const buckets = new Map();
  const add = (key, name, icon, group, amountCents) => {
    const existing = buckets.get(key) || {
      category_id: key === 'uncategorized' ? null : Number(key),
      name,
      icon,
      group,
      amount_cents: 0,
    };
    existing.amount_cents += amountCents;
    buckets.set(key, existing);
  };

  for (const tx of txRows) {
    const splits = splitsByTx.get(tx.id);
    if (splits && splits.length > 0) {
      for (const s of splits) {
        const conv = convertToBase(s.amount_cents, tx.currency, baseCurrency, rateMap);
        if (!conv.converted) continue;
        const key = s.category_id ? String(s.category_id) : 'uncategorized';
        add(key, s.category_name || 'Uncategorized', s.category_icon || '📦', s.category_group || 'Other', conv.cents);
      }
    } else {
      const conv = convertToBase(tx.amount_cents, tx.currency, baseCurrency, rateMap);
      if (!conv.converted) continue;
      const key = tx.category_id ? String(tx.category_id) : 'uncategorized';
      add(key, tx.category_name || 'Uncategorized', tx.category_icon || '📦', tx.category_group || 'Other', conv.cents);
    }
  }

  return [...buckets.values()].sort((a, b) => b.amount_cents - a.amount_cents);
}

function computeMonthlySeries(db, userId, baseCurrency, rateMap, monthsCount = 6, refToday = todayISO()) {
  const dt = parseISODate(refToday);
  const series = [];
  for (let i = monthsCount - 1; i >= 0; i -= 1) {
    const cur = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() - i, 1));
    const y = cur.getUTCFullYear();
    const m = cur.getUTCMonth();
    const start = `${y}-${pad2(m + 1)}-01`;
    const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    const end = `${y}-${pad2(m + 1)}-${pad2(lastDay)}`;
    const label = cur.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
    const flow = summarizeFlow(db, userId, start, end, baseCurrency, rateMap);
    series.push({
      month: `${y}-${pad2(m + 1)}`,
      label,
      income_cents: flow.income_cents,
      expense_cents: flow.expense_cents,
      net_cents: flow.net_cash_flow_cents,
    });
  }
  return series;
}

function computeBudgetsStatus(db, userId, baseCurrency = 'LKR', refToday = todayISO()) {
  const rateMap = getRateMap(db, userId, baseCurrency);
  const budgets = db.prepare(`
    SELECT b.id, b.name, b.period_type, b.category_id, b.amount_cents, b.currency, b.rollover,
           c.name AS category_name, c.icon AS category_icon
    FROM budgets b
    LEFT JOIN categories c ON c.id = b.category_id
    WHERE b.user_id = ?
    ORDER BY b.category_id IS NULL DESC, b.id ASC
  `).all(userId);

  const monthB = monthBoundsISO(refToday);
  const dt = parseISODate(refToday);
  const yearStart = `${dt.getUTCFullYear()}-01-01`;
  const yearEnd = `${dt.getUTCFullYear()}-12-31`;
  const dow = dt.getUTCDay(); // 0=Sun..6=Sat
  const weekStart = addDaysISO(refToday, -((dow + 6) % 7));
  const weekEnd = addDaysISO(weekStart, 6);

  return budgets.map((b) => {
    let start = monthB.start;
    let end = monthB.end;
    let daysTotal = monthB.daysInMonth;
    let daysElapsed = monthB.dayOfMonth;
    if (b.period_type === 'weekly') {
      start = weekStart;
      end = weekEnd;
      daysTotal = 7;
      daysElapsed = Math.max(1, ((dow + 6) % 7) + 1);
    } else if (b.period_type === 'annual') {
      start = yearStart;
      end = yearEnd;
      daysTotal = 365;
      const startDt = parseISODate(yearStart);
      daysElapsed = Math.max(1, Math.floor((dt - startDt) / 86400000) + 1);
    }

    const txRows = db.prepare(`
      SELECT t.id, t.tx_type, t.amount_cents, t.currency, t.category_id
      FROM transactions t
      WHERE t.user_id = ? AND t.tx_type IN ('expense', 'refund') AND t.tx_date >= ? AND t.tx_date <= ?
    `).all(userId, start, end);

    const splitRows = db.prepare(`
      SELECT s.transaction_id, s.amount_cents, s.category_id
      FROM transaction_splits s
      JOIN transactions t ON t.id = s.transaction_id
      WHERE s.user_id = ? AND t.tx_type = 'expense' AND t.tx_date >= ? AND t.tx_date <= ?
    `).all(userId, start, end);
    const splitsByTx = new Map();
    for (const s of splitRows) {
      if (!splitsByTx.has(s.transaction_id)) splitsByTx.set(s.transaction_id, []);
      splitsByTx.get(s.transaction_id).push(s);
    }

    let spentCents = 0;
    for (const tx of txRows) {
      const targetCurrency = b.currency;
      const txRate = getRateMap(db, userId, targetCurrency);
      const splits = splitsByTx.get(tx.id);
      if (tx.tx_type === 'expense' && splits && splits.length > 0) {
        for (const s of splits) {
          if (b.category_id === null || s.category_id === b.category_id) {
            const conv = convertToBase(s.amount_cents, tx.currency, targetCurrency, txRate);
            if (conv.converted) spentCents += conv.cents;
          }
        }
      } else if (b.category_id === null || tx.category_id === b.category_id) {
        const conv = convertToBase(tx.amount_cents, tx.currency, targetCurrency, txRate);
        if (!conv.converted) continue;
        if (tx.tx_type === 'expense') spentCents += conv.cents;
        else if (tx.tx_type === 'refund') spentCents -= conv.cents;
      }
    }
    if (spentCents < 0) spentCents = 0;

    const remainingCents = b.amount_cents - spentCents;
    const pctUsed = b.amount_cents > 0 ? Math.round((spentCents * 1000) / b.amount_cents) / 10 : 0;
    const daysLeft = Math.max(1, daysTotal - daysElapsed + 1);
    const safePerDayCents = remainingCents > 0 ? Math.floor(remainingCents / daysLeft) : 0;
    const projectedCents = daysElapsed > 0 ? Math.round((spentCents / daysElapsed) * daysTotal) : spentCents;

    return {
      ...b,
      period_start: start,
      period_end: end,
      spent_cents: spentCents,
      remaining_cents: remainingCents,
      pct_used: pctUsed,
      safe_per_day_cents: safePerDayCents,
      projected_cents: projectedCents,
      status: pctUsed >= 100 ? 'exceeded' : pctUsed >= 80 ? 'warning' : 'ok',
    };
  });
}

function computeGoalsProgress(db, userId, baseCurrency = 'LKR') {
  const { accounts } = computeAccountBalances(db, userId, { baseCurrency });
  const accMap = new Map(accounts.map((a) => [a.id, a]));
  const rows = db.prepare(`
    SELECT g.id, g.name, g.target_amount_cents, g.manual_saved_cents, g.linked_account_id,
           g.target_date, g.monthly_contribution_cents, g.currency,
           a.name AS linked_account_name, a.currency AS linked_account_currency
    FROM financial_goals g
    LEFT JOIN accounts a ON a.id = g.linked_account_id
    WHERE g.user_id = ?
    ORDER BY g.id ASC
  `).all(userId);

  return rows.map((g) => {
    let savedCents = g.manual_saved_cents;
    if (g.linked_account_id && accMap.has(g.linked_account_id)) {
      const acc = accMap.get(g.linked_account_id);
      if (acc.currency === g.currency) {
        savedCents = Math.max(0, acc.balance_cents);
      } else if (acc.base_balance_cents !== null && g.currency === baseCurrency) {
        savedCents = Math.max(0, acc.base_balance_cents);
      }
    }
    const pct = g.target_amount_cents > 0 ? Math.min(100, Math.round((savedCents * 1000) / g.target_amount_cents) / 10) : 0;
    const remainingCents = Math.max(0, g.target_amount_cents - savedCents);
    let monthsEstimate = null;
    if (remainingCents === 0) monthsEstimate = 0;
    else if (g.monthly_contribution_cents > 0) {
      monthsEstimate = Math.ceil(remainingCents / g.monthly_contribution_cents);
    }
    return {
      ...g,
      current_saved_cents: savedCents,
      remaining_cents: remainingCents,
      pct_complete: pct,
      months_to_goal: monthsEstimate,
      linked_counts_in_net_worth: Boolean(g.linked_account_id),
    };
  });
}

function generateInsights(db, userId, baseCurrency, rateMap, budgets, summary, refToday = todayISO()) {
  const insights = [];
  const curB = monthBoundsISO(refToday);
  const prevEnd = addDaysISO(curB.start, -1);
  const prevB = monthBoundsISO(prevEnd);

  const curCat = computeCategoryBreakdown(db, userId, curB.start, curB.end, baseCurrency, rateMap);
  const prevCat = computeCategoryBreakdown(db, userId, prevB.start, prevB.end, baseCurrency, rateMap);
  const prevMap = new Map(prevCat.map((c) => [c.name, c.amount_cents]));

  for (const c of curCat.slice(0, 5)) {
    const prevAmt = prevMap.get(c.name) || 0;
    if (prevAmt > 0 && c.amount_cents > prevAmt) {
      const pct = Math.round(((c.amount_cents - prevAmt) * 100) / prevAmt);
      if (pct >= 15) {
        insights.push({
          type: 'warning',
          title: `${c.name} spending up ${pct}%`,
          detail: `Compared to last month (${c.name}), you have spent ${pct}% more this month.`,
        });
      }
    }
  }

  for (const b of budgets) {
    if (b.status === 'exceeded') {
      insights.push({
        type: 'danger',
        title: `Budget exceeded: ${b.name}`,
        detail: `You are at ${b.pct_used}% of your ${b.period_type} budget for ${b.name}.`,
      });
    } else if (b.status === 'warning') {
      insights.push({
        type: 'warning',
        title: `Approaching budget: ${b.name}`,
        detail: `You have used ${b.pct_used}% of your ${b.period_type} ${b.name} budget.`,
      });
    }
  }

  if (summary.this_month.income_cents > 0) {
    const rate = summary.this_month.savings_rate_pct;
    if (rate >= 20) {
      insights.push({
        type: 'positive',
        title: `Strong savings rate: ${rate}%`,
        detail: 'Your monthly net cash flow is at least 20% of your recorded income.',
      });
    } else if (rate < 0) {
      insights.push({
        type: 'danger',
        title: 'Spending exceeds income this month',
        detail: 'Your recorded expenses are higher than your recorded income for this month.',
      });
    }
  }

  const uncatCount = db.prepare(`
    SELECT COUNT(*) AS cnt FROM transactions
    WHERE user_id = ? AND tx_type = 'expense' AND category_id IS NULL
  `).get(userId).cnt;
  if (uncatCount > 0) {
    insights.push({
      type: 'info',
      title: `${uncatCount} uncategorized expense${uncatCount === 1 ? '' : 's'}`,
      detail: 'Categorizing them improves your charts and budget accuracy.',
    });
  }

  if (insights.length === 0) {
    insights.push({
      type: 'info',
      title: 'Add transactions for live insights',
      detail: 'FINORA generates insights strictly from your recorded data — nothing is invented.',
    });
  }

  return insights.slice(0, 6);
}

function computeDashboard(db, userId, { period = 'this_month', start = null, end = null, baseCurrency = 'LKR' } = {}) {
  const refToday = todayISO();
  const range = getPeriodRange(period, start, end, refToday);
  const rateMap = getRateMap(db, userId, baseCurrency);
  const { accounts, missingCurrencies } = computeAccountBalances(db, userId, { baseCurrency });

  let bankBalanceCents = 0;
  let cashBalanceCents = 0;
  let savingsBalanceCents = 0;
  let totalAssetsCents = 0;
  let creditCardDebtCents = 0;
  let otherLiabilitiesCents = 0;

  for (const acc of accounts) {
    if (acc.base_balance_cents === null) continue;
    if (acc.is_liability) {
      if (acc.account_type === 'credit_card') creditCardDebtCents += Math.max(0, acc.base_balance_cents);
      else otherLiabilitiesCents += Math.max(0, acc.base_balance_cents);
    } else {
      totalAssetsCents += acc.base_balance_cents;
      if (acc.group === 'cash') cashBalanceCents += acc.base_balance_cents;
      else if (acc.group === 'savings') savingsBalanceCents += acc.base_balance_cents;
      else bankBalanceCents += acc.base_balance_cents;
    }
  }

  const totalLiabilitiesCents = creditCardDebtCents + otherLiabilitiesCents;
  const netWorthCents = totalAssetsCents - totalLiabilitiesCents;
  const availableMoneyCents = bankBalanceCents + cashBalanceCents;

  const periodFlow = summarizeFlow(db, userId, range.start, range.end, baseCurrency, rateMap);
  const todayFlow = summarizeFlow(db, userId, refToday, refToday, baseCurrency, rateMap);
  const weekFlow = summarizeFlow(db, userId, addDaysISO(refToday, -6), refToday, baseCurrency, rateMap);
  const monthB = monthBoundsISO(refToday);
  const thisMonthFlow = summarizeFlow(db, userId, monthB.start, monthB.end, baseCurrency, rateMap);
  const yearStart = `${refToday.slice(0, 4)}-01-01`;
  const yearEnd = `${refToday.slice(0, 4)}-12-31`;
  const yearFlow = summarizeFlow(db, userId, yearStart, yearEnd, baseCurrency, rateMap);

  const categoryBreakdown = computeCategoryBreakdown(db, userId, range.start, range.end, baseCurrency, rateMap);
  const monthlySeries = computeMonthlySeries(db, userId, baseCurrency, rateMap, 6, refToday);
  const budgets = computeBudgetsStatus(db, userId, baseCurrency, refToday);
  const goals = computeGoalsProgress(db, userId, baseCurrency);

  const insights = generateInsights(
    db,
    userId,
    baseCurrency,
    rateMap,
    budgets,
    { this_month: thisMonthFlow },
    refToday
  );

  const recentTransactions = db.prepare(`
    SELECT t.id, t.tx_type, t.amount_cents, t.currency, t.tx_date, t.tx_time,
           t.merchant, t.description, t.account_id, t.to_account_id, t.category_id,
           t.reference_number, t.notes, t.tags, t.source, t.reconciliation_status,
           a.name AS account_name, ta.name AS to_account_name,
           c.name AS category_name, c.icon AS category_icon
    FROM transactions t
    JOIN accounts a ON a.id = t.account_id
    LEFT JOIN accounts ta ON ta.id = t.to_account_id
    LEFT JOIN categories c ON c.id = t.category_id
    WHERE t.user_id = ?
    ORDER BY t.tx_date DESC, t.id DESC
    LIMIT 8
  `).all(userId);

  const pendingSmsCount = db.prepare(`
    SELECT COUNT(*) AS cnt FROM sms_ingestion_events
    WHERE user_id = ? AND status = 'pending_review'
  `).get(userId).cnt;

  return {
    base_currency: baseCurrency,
    period: range,
    balances: {
      available_money_cents: availableMoneyCents,
      bank_balance_cents: bankBalanceCents,
      cash_balance_cents: cashBalanceCents,
      savings_balance_cents: savingsBalanceCents,
      total_assets_cents: totalAssetsCents,
      credit_card_debt_cents: creditCardDebtCents,
      other_liabilities_cents: otherLiabilitiesCents,
      total_liabilities_cents: totalLiabilitiesCents,
      net_worth_cents: netWorthCents,
      missing_currencies: missingCurrencies,
    },
    cashflow: {
      period: periodFlow,
      today: todayFlow,
      week: weekFlow,
      this_month: thisMonthFlow,
      this_year: yearFlow,
    },
    accounts,
    category_breakdown: categoryBreakdown,
    monthly_series: monthlySeries,
    budgets,
    goals,
    insights,
    recent_transactions: recentTransactions,
    pending_sms_count: pendingSmsCount,
  };
}

module.exports = {
  isLiabilityType,
  getAccountGroup,
  todayISO,
  parseISODate,
  addDaysISO,
  monthBoundsISO,
  getPeriodRange,
  getRateMap,
  convertToBase,
  computeAccountBalances,
  summarizeFlow,
  computeCategoryBreakdown,
  computeMonthlySeries,
  computeBudgetsStatus,
  computeGoalsProgress,
  computeDashboard,
};
