(() => {
  'use strict';

  const THEME_KEY = 'finora_theme';
  const SNOW_KEY = 'finora_xmas_snow';
  const VIEW_TITLES = {
    overview: 'Overview',
    transactions: 'Transactions',
    accounts: 'Accounts',
    budgets: 'Budgets & Goals',
    sms: 'SMS Import & Review',
    settings: 'Settings',
  };

  const CHART_COLORS = [
    '#097355', '#b8dbd3', '#34d399', '#000000',
    '#10b981', '#5eead4', '#065740', '#93bcb1',
  ];

  const state = {
    user: null,
    meta: { currencies: [], account_types: [], banks: [] },
    accounts: [],
    categories: [],
    currentView: 'overview',
    txPage: 1,
    txEditingId: null,
    splitRows: [],
    authMode: 'login',
  };

  // ---------- Helpers ----------
  const $ = (id) => document.getElementById(id);

  function esc(val) {
    return String(val ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }

  function formatCents(cents, currency) {
    const cur = currency || state.user?.preferred_currency || 'LKR';
    const safe = Number.isSafeInteger(cents) ? cents : Math.trunc(Number(cents) || 0);
    const neg = safe < 0;
    const abs = Math.abs(safe);
    const whole = Math.floor(abs / 100);
    const frac = String(abs % 100).padStart(2, '0');
    const grouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    const prefix = cur === 'LKR' ? 'Rs.' : cur;
    return `${neg ? '-' : ''}${prefix} ${grouped}.${frac}`;
  }

  function centsToPlainInput(cents) {
    if (!Number.isSafeInteger(cents)) return '';
    const neg = cents < 0;
    const abs = Math.abs(cents);
    return `${neg ? '-' : ''}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
  }

  function parseClientAmountToCents(raw, { allowZero = false } = {}) {
    const s = String(raw ?? '').trim().replaceAll(',', '');
    const m = /^(\d{1,12})(?:\.(\d{1,2}))?$/.exec(s);
    if (!m) throw new Error('Enter a valid amount (e.g. 1250.50).');
    const cents = Number(m[1]) * 100 + Number((m[2] || '').padEnd(2, '0'));
    if (!allowZero && cents === 0) throw new Error('Amount must be greater than zero.');
    return cents;
  }

  function todayColombo() {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Colombo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const y = parts.find((p) => p.type === 'year').value;
    const mo = parts.find((p) => p.type === 'month').value;
    const d = parts.find((p) => p.type === 'day').value;
    return `${y}-${mo}-${d}`;
  }

  function toast(msg, isError = false) {
    const box = $('toast-container');
    const el = document.createElement('div');
    el.className = `toast${isError ? ' error' : ''}`;
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => el.remove(), 3600);
  }

  function showErr(id, msg) {
    const el = $(id);
    if (!el) return;
    if (!msg) {
      el.textContent = '';
      el.classList.add('hidden');
    } else {
      el.textContent = msg;
      el.classList.remove('hidden');
    }
  }

  async function api(path, options = {}) {
    const init = {
      method: options.method || 'GET',
      headers: { ...(options.headers || {}) },
      credentials: 'same-origin',
    };
    if (options.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    const res = await fetch(path, init);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  // ---------- Theme & Privacy ----------
  function applyTheme(theme) {
    const t = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', t);
    try { localStorage.setItem(THEME_KEY, t); } catch { /* ignore */ }
    const icon = t === 'dark' ? '☀️' : '🌙';
    const label = t === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
    for (const id of ['theme-toggle', 'auth-theme-toggle']) {
      const btn = $(id);
      if (btn) {
        btn.textContent = icon;
        btn.title = label;
        btn.setAttribute('aria-label', label);
      }
    }
  }

  async function toggleTheme() {
    const cur = document.documentElement.getAttribute('data-theme') || 'dark';
    const next = cur === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    if (state.user) {
      state.user.theme = next;
      api('/api/me', { method: 'PATCH', body: { theme: next } }).catch(() => {});
    }
  }

  function applyPrivacy(enabled) {
    document.body.classList.toggle('privacy-mode', Boolean(enabled));
    const btn = $('privacy-toggle');
    if (btn) {
      btn.textContent = enabled ? '🙈' : '👁️';
      btn.title = enabled ? 'Show balances' : 'Hide balances';
    }
    const drawerBtn = $('drawer-privacy-btn');
    if (drawerBtn) {
      drawerBtn.textContent = enabled ? '🙈 Balances Hidden' : '👁️ Privacy';
      drawerBtn.setAttribute('aria-pressed', String(Boolean(enabled)));
    }
  }

  async function togglePrivacy() {
    const next = !document.body.classList.contains('privacy-mode');
    applyPrivacy(next);
    if (state.user) {
      state.user.privacy_mode = next;
      api('/api/me', { method: 'PATCH', body: { privacy_mode: next } }).catch(() => {});
    }
  }

  // ---------- Xmas Snow Effect ----------
  const snowCtrl = { raf: null, flakes: [], enabled: true, ctx: null, w: 0, h: 0 };

  function resizeSnow() {
    const canvas = $('snow-canvas');
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    snowCtrl.w = window.innerWidth;
    snowCtrl.h = window.innerHeight;
    canvas.width = Math.floor(snowCtrl.w * dpr);
    canvas.height = Math.floor(snowCtrl.h * dpr);
    snowCtrl.ctx = canvas.getContext('2d');
    if (snowCtrl.ctx) snowCtrl.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const targetCount = snowCtrl.w < 640 ? 45 : 85;
    while (snowCtrl.flakes.length < targetCount) {
      snowCtrl.flakes.push(makeFlake(true));
    }
    if (snowCtrl.flakes.length > targetCount) {
      snowCtrl.flakes.length = targetCount;
    }
  }

  function makeFlake(randomY = false) {
    return {
      x: Math.random() * (snowCtrl.w || window.innerWidth),
      y: randomY ? Math.random() * (snowCtrl.h || window.innerHeight) : -8 - Math.random() * 20,
      r: 1.2 + Math.random() * 2.8,
      vy: 0.45 + Math.random() * 1.15,
      vx: (Math.random() - 0.5) * 0.45,
      wobble: Math.random() * Math.PI * 2,
      wobbleSpeed: 0.008 + Math.random() * 0.015,
      alpha: 0.45 + Math.random() * 0.5,
    };
  }

  function tickSnow() {
    if (!snowCtrl.enabled || !snowCtrl.ctx) {
      snowCtrl.raf = null;
      return;
    }
    const ctx = snowCtrl.ctx;
    const isLight = document.documentElement.getAttribute('data-theme') === 'light';
    ctx.clearRect(0, 0, snowCtrl.w, snowCtrl.h);

    for (let i = 0; i < snowCtrl.flakes.length; i += 1) {
      const f = snowCtrl.flakes[i];
      f.wobble += f.wobbleSpeed;
      f.y += f.vy;
      f.x += f.vx + Math.sin(f.wobble) * 0.35;

      if (f.y > snowCtrl.h + 10) {
        snowCtrl.flakes[i] = makeFlake(false);
        continue;
      }
      if (f.x < -10) f.x = snowCtrl.w + 10;
      if (f.x > snowCtrl.w + 10) f.x = -10;

      ctx.beginPath();
      ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
      ctx.fillStyle = isLight
        ? `rgba(9, 115, 85, ${(f.alpha * 0.42).toFixed(2)})`
        : `rgba(184, 219, 211, ${f.alpha.toFixed(2)})`;
      ctx.fill();
    }
    snowCtrl.raf = window.requestAnimationFrame(tickSnow);
  }

  function applySnow(enabled) {
    snowCtrl.enabled = Boolean(enabled);
    document.documentElement.classList.toggle('xmas-mode', snowCtrl.enabled);
    try { localStorage.setItem(SNOW_KEY, snowCtrl.enabled ? '1' : '0'); } catch { /* ignore */ }
    for (const id of ['snow-toggle', 'auth-snow-toggle']) {
      const btn = $(id);
      if (btn) {
        btn.classList.toggle('active-snow', snowCtrl.enabled);
        btn.title = snowCtrl.enabled ? 'Turn off Christmas snow' : 'Turn on Christmas snow';
        btn.setAttribute('aria-pressed', String(snowCtrl.enabled));
      }
    }
    const drawerSnow = $('drawer-snow-btn');
    if (drawerSnow) {
      drawerSnow.textContent = snowCtrl.enabled ? '❄️ Snow On' : '❄️ Snow Off';
      drawerSnow.setAttribute('aria-pressed', String(snowCtrl.enabled));
    }
    const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (snowCtrl.enabled && !reduced) {
      resizeSnow();
      if (!snowCtrl.raf) snowCtrl.raf = window.requestAnimationFrame(tickSnow);
    } else {
      if (snowCtrl.raf) {
        window.cancelAnimationFrame(snowCtrl.raf);
        snowCtrl.raf = null;
      }
      if (snowCtrl.ctx) snowCtrl.ctx.clearRect(0, 0, snowCtrl.w, snowCtrl.h);
    }
  }

  function toggleSnow() {
    applySnow(!snowCtrl.enabled);
  }

  // ---------- Navigation & Mobile Drawer ----------
  function openDrawer() {
    const sidebar = $('app-sidebar');
    const backdrop = $('sidebar-backdrop');
    const menuBtn = $('mobile-menu-btn');
    const closeBtn = $('sidebar-close-btn');
    if (!sidebar) return;
    sidebar.classList.add('open');
    if (backdrop) backdrop.classList.add('open');
    document.body.classList.add('drawer-open');
    if (menuBtn) menuBtn.setAttribute('aria-expanded', 'true');
    if (closeBtn) closeBtn.focus();
  }

  function closeDrawer(restoreFocus = false) {
    const sidebar = $('app-sidebar');
    const backdrop = $('sidebar-backdrop');
    const menuBtn = $('mobile-menu-btn');
    if (!sidebar || !sidebar.classList.contains('open')) return;
    sidebar.classList.remove('open');
    if (backdrop) backdrop.classList.remove('open');
    document.body.classList.remove('drawer-open');
    if (menuBtn) {
      menuBtn.setAttribute('aria-expanded', 'false');
      if (restoreFocus) menuBtn.focus();
    }
  }

  function switchView(view) {
    if (!VIEW_TITLES[view]) return;
    state.currentView = view;
    $('page-title').textContent = VIEW_TITLES[view];
    closeDrawer(false);

    document.querySelectorAll('.view').forEach((v) => v.classList.add('hidden'));
    const target = $(`view-${view}`);
    if (target) target.classList.remove('hidden');

    document.querySelectorAll('[data-view]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.view === view);
    });

    if (view === 'overview') loadDashboard();
    if (view === 'transactions') loadTransactions();
    if (view === 'accounts') loadAccounts();
    if (view === 'budgets') loadBudgetsAndGoals();
    if (view === 'sms') loadSmsQueue();
    if (view === 'settings') loadSettings();
  }

  // ---------- Meta & Reference Data ----------
  function fillSelect(el, items, { valueKey = 'value', labelKey = 'label', placeholder = null } = {}) {
    if (!el) return;
    const prev = el.value;
    const opts = [];
    if (placeholder !== null) {
      opts.push(`<option value="">${esc(placeholder)}</option>`);
    }
    for (const item of items) {
      const val = typeof item === 'string' ? item : item[valueKey];
      const lbl = typeof item === 'string' ? item : item[labelKey];
      opts.push(`<option value="${esc(val)}">${esc(lbl)}</option>`);
    }
    el.innerHTML = opts.join('');
    if (prev && [...el.options].some((o) => o.value === prev)) {
      el.value = prev;
    }
  }

  async function loadMeta() {
    const meta = await api('/api/meta');
    state.meta = meta;
    const curItems = meta.currencies.map((c) => ({ value: c.code, label: `${c.code} — ${c.name}` }));
    fillSelect($('ob-currency'), curItems);
    fillSelect($('acc-currency'), curItems);
    fillSelect($('set-currency'), curItems);
    fillSelect($('fx-from'), curItems);
    fillSelect($('acc-type'), meta.account_types.map((t) => ({ value: t.value, label: t.label })));
    fillSelect($('acc-bank'), meta.banks);
    fillSelect($('sms-bank-hint'), meta.banks, { placeholder: 'Auto-detect' });
  }

  async function refreshAccountsAndCategories() {
    const [accData, catData] = await Promise.all([
      api('/api/accounts?include_archived=1'),
      api('/api/categories'),
    ]);
    state.accounts = accData.accounts || [];
    state.categories = catData.categories || [];
    populateAccountSelects();
    populateCategorySelects();
  }

  function populateAccountSelects() {
    const active = state.accounts.filter((a) => !a.is_archived);
    const items = active.map((a) => ({
      value: String(a.id),
      label: `${a.name} (${a.currency}${a.is_liability ? ' • Debt' : ''})`,
    }));
    fillSelect($('tx-account'), items, { placeholder: active.length ? null : 'Add an account first' });
    fillSelect($('tx-to-account'), items, { placeholder: 'Select destination' });
    fillSelect($('filter-account'), items, { placeholder: 'All accounts' });
    fillSelect($('g-account'), items, { placeholder: 'Manual tracking' });
    fillSelect($('sms-imp-account'), items, { placeholder: 'Select account' });
    fillSelect($('sms-imp-to'), items, { placeholder: 'Select destination' });
  }

  function populateCategorySelects() {
    const txType = $('tx-type')?.value || 'expense';
    const wantedKind = txType === 'income' ? 'income' : 'expense';
    const filtered = state.categories
      .filter((c) => c.kind === wantedKind)
      .map((c) => ({ value: String(c.id), label: `${c.icon} ${c.name}` }));

    fillSelect($('tx-category'), filtered, { placeholder: 'Uncategorized' });

    const allCats = [
      { value: 'uncategorized', label: 'Uncategorized' },
      ...state.categories.map((c) => ({ value: String(c.id), label: `${c.icon} ${c.name} (${c.kind})` })),
    ];
    fillSelect($('filter-category'), allCats, { placeholder: 'All categories' });

    const expCats = state.categories
      .filter((c) => c.kind === 'expense')
      .map((c) => ({ value: String(c.id), label: `${c.icon} ${c.name}` }));
    fillSelect($('b-category'), expCats, { placeholder: 'All expenses' });
  }

  // ---------- Auth ----------
  function setAuthMode(mode) {
    state.authMode = mode;
    const isReg = mode === 'register';
    $('tab-login').classList.toggle('active', !isReg);
    $('tab-register').classList.toggle('active', isReg);
    $('tab-login').setAttribute('aria-selected', String(!isReg));
    $('tab-register').setAttribute('aria-selected', String(isReg));
    $('name-field').classList.toggle('hidden', !isReg);
    $('auth-title').textContent = isReg ? 'Create your FINORA account' : 'Welcome back';
    $('auth-subtitle').textContent = isReg
      ? 'Free personal finance hub for Sri Lanka. Your data stays isolated and private.'
      : 'Track your LKR accounts, cards, cash, budgets, and goals in one secure place.';
    $('auth-submit').textContent = isReg ? 'Create account' : 'Sign In';
    $('auth-password').setAttribute('autocomplete', isReg ? 'new-password' : 'current-password');
    showErr('auth-error', '');
  }

  async function onAuthSubmit(e) {
    e.preventDefault();
    showErr('auth-error', '');
    const email = $('auth-email').value.trim();
    const password = $('auth-password').value;
    const displayName = $('auth-name').value.trim();
    try {
      const endpoint = state.authMode === 'register' ? '/api/auth/register' : '/api/auth/login';
      const body = state.authMode === 'register'
        ? { email, password, display_name: displayName }
        : { email, password };
      const data = await api(endpoint, { method: 'POST', body });
      state.user = data.user;
      await enterApp();
    } catch (err) {
      showErr('auth-error', err.message);
    }
  }

  async function logout() {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    state.user = null;
    $('app-view').classList.add('hidden');
    $('auth-view').classList.remove('hidden');
    $('finora-fab').classList.add('hidden');
    $('finora-panel').classList.add('hidden');
    $('notif-panel').classList.add('hidden');
    $('auth-password').value = '';
  }

  async function enterApp() {
    $('auth-view').classList.add('hidden');
    $('app-view').classList.remove('hidden');
    $('finora-fab').classList.remove('hidden');

    // Saved local theme takes precedence, otherwise fall back to server theme (dark default).
    let storedTheme = null;
    try { storedTheme = localStorage.getItem(THEME_KEY); } catch { /* ignore */ }
    applyTheme(storedTheme || state.user.theme || 'dark');
    applyPrivacy(Boolean(state.user.privacy_mode));

    $('user-display-name').textContent = state.user.display_name;
    $('user-email-label').textContent = state.user.email;
    $('user-avatar').textContent = (state.user.display_name || 'U')[0].toUpperCase();

    await loadMeta();
    await refreshAccountsAndCategories();

    $('ob-currency').value = state.user.preferred_currency || 'LKR';
    $('onboarding-card').classList.toggle('hidden', Boolean(state.user.onboarding_completed));
    resetTxForm();
    loadNotifications();
    switchView('overview');

    // Automatically open interactive Welcome Modal once for first-time users
    if (!state.user.tour_completed) {
      setTimeout(() => {
        if (state.user && !state.user.tour_completed) {
          getTourInstance().openWelcome();
        }
      }, 420);
    }
  }

  let finoraTour = null;

  function markTourCompleted() {
    if (!state.user) return;
    state.user.tour_completed = true;
    api('/api/me', { method: 'PATCH', body: { tour_completed: true } }).catch(() => {});
  }

  function getTourInstance() {
    if (finoraTour) return finoraTour;
    finoraTour = window.createFinoraTour({
      userName: () => state.user?.display_name || 'there',
      steps: [
        {
          icon: '📊',
          title: 'Your Live Financial Overview',
          body: 'See Net Worth, Available Money (Bank + Cash), Income, Expenses, and Credit Card debt at a glance. All math runs in exact integer cents — zero rounding drift.',
          view: 'overview',
          selector: '.kpi-grid',
          placement: 'auto',
        },
        {
          icon: '⚡',
          title: 'Periods & Quick Actions',
          body: 'Switch periods from Today to Custom Range, or jump straight into adding an Expense, Income, or own-account Transfer in one click.',
          view: 'overview',
          selector: '.toolbar',
          placement: 'bottom',
        },
        {
          icon: '✏️',
          title: 'Add, Edit & Split Transactions',
          body: 'Log transactions here. Click Edit on any row to fill this exact form, Save changes with full validation, or Cancel safely. Transfers never count as income or expense.',
          view: 'transactions',
          selector: '#tx-form-card',
          placement: 'auto',
        },
        {
          icon: '🏦',
          title: 'Accounts & Credit Cards',
          body: 'Add Sri Lankan bank accounts, Cash Wallets, Fixed Deposits, foreign currency accounts, and Credit Cards. Cards are tracked as liabilities so Net Worth stays accurate.',
          view: 'accounts',
          selector: '#view-accounts .card',
          placement: 'auto',
        },
        {
          icon: '🎯',
          title: 'Budgets & Savings Goals',
          body: 'Set weekly, monthly, or annual spending limits with safe-to-spend/day tracking, and link savings goals to accounts without double-counting.',
          view: 'budgets',
          selector: '#view-budgets .two-col',
          placement: 'auto',
        },
        {
          icon: '📩',
          title: 'Sri Lankan Bank SMS Import',
          body: 'Paste alerts from BOC, Commercial, HNB, Sampath, FriMi & more. OTPs are automatically blocked, duplicates are flagged, and nothing is silently discarded.',
          view: 'sms',
          selector: '#view-sms .card',
          placement: 'auto',
        },
        {
          icon: '🔔',
          title: 'Notifications, Snow & Theme',
          body: 'Check weekly report alerts in the Bell, toggle Christmas Snow (❄️), blur balances in Privacy Mode (👁️), or switch Dark/Light mode anytime.',
          view: 'overview',
          selector: '.topbar-actions',
          placement: 'bottom',
        },
        {
          icon: '✨',
          title: 'Meet Miss. Finora',
          body: 'Your always-ready guide! Click here anytime for /help commands, live summaries, weekly reports, or to ask financial questions with Live AI.',
          view: 'overview',
          selector: '#finora-fab',
          placement: 'left',
        },
      ],
      onBeforeStep: async (step) => {
        if (step.view && state.currentView !== step.view) {
          switchView(step.view);
        }
      },
      onFinish: () => {
        markTourCompleted();
        switchView('overview');
        toast('Tour complete! Welcome to FINORA 🎉');
      },
      onSkip: () => {
        markTourCompleted();
        toast('Tour skipped. You can restart it anytime in Settings.');
      },
    });
    return finoraTour;
  }

  // ---------- Onboarding ----------
  async function submitOnboarding(e) {
    e.preventDefault();
    try {
      const patch = {
        preferred_currency: $('ob-currency').value,
        onboarding_completed: true,
      };
      if ($('ob-income').value.trim()) patch.monthly_income = $('ob-income').value.trim();
      if ($('ob-salary-day').value.trim()) patch.salary_day = Number($('ob-salary-day').value);
      const updated = await api('/api/me', { method: 'PATCH', body: patch });
      state.user = updated.user;

      const accName = $('ob-account-name').value.trim();
      if (accName) {
        await api('/api/accounts', {
          method: 'POST',
          body: {
            name: accName,
            account_type: 'savings',
            bank_name: 'Commercial Bank',
            currency: state.user.preferred_currency,
            opening_balance: $('ob-account-bal').value.trim() || '0',
          },
        });
      }
      await refreshAccountsAndCategories();
      $('onboarding-card').classList.add('hidden');
      toast('Setup saved.');
      loadDashboard();
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function skipOnboarding() {
    try {
      const updated = await api('/api/me', { method: 'PATCH', body: { onboarding_completed: true } });
      state.user = updated.user;
      $('onboarding-card').classList.add('hidden');
    } catch (err) {
      toast(err.message, true);
    }
  }

  // ---------- Dashboard & Charts ----------
  async function loadDashboard() {
    const period = $('dash-period').value;
    const qs = new URLSearchParams({ period });
    if (period === 'custom') {
      if ($('dash-start').value) qs.set('start', $('dash-start').value);
      if ($('dash-end').value) qs.set('end', $('dash-end').value);
    }
    try {
      const d = await api(`/api/dashboard?${qs.toString()}`);
      const cur = d.base_currency;
      const b = d.balances;
      const cf = d.cashflow;

      $('kpi-net-worth').textContent = formatCents(b.net_worth_cents, cur);
      $('kpi-available').textContent = formatCents(b.available_money_cents, cur);
      $('kpi-available-sub').textContent = `Bank ${formatCents(b.bank_balance_cents, cur)} • Cash ${formatCents(b.cash_balance_cents, cur)}`;
      $('kpi-income').textContent = formatCents(cf.period.income_cents, cur);
      $('kpi-expense').textContent = formatCents(cf.period.expense_cents, cur);
      $('kpi-net-flow').textContent = formatCents(cf.period.net_cash_flow_cents, cur);
      $('kpi-net-flow').className = `kpi-value money ${cf.period.net_cash_flow_cents >= 0 ? 'text-positive' : 'text-danger'}`;
      $('kpi-savings-rate').textContent = cf.period.savings_rate_pct === null
        ? 'Savings rate: —'
        : `Savings rate: ${cf.period.savings_rate_pct}%`;
      $('kpi-liabilities').textContent = formatCents(b.total_liabilities_cents, cur);
      $('kpi-liabilities-sub').textContent = `Cards ${formatCents(b.credit_card_debt_cents, cur)} • Other ${formatCents(b.other_liabilities_cents, cur)}`;

      $('strip-today').textContent = formatCents(cf.today.expense_cents, cur);
      $('strip-week').textContent = formatCents(cf.week.expense_cents, cur);
      $('strip-month').textContent = formatCents(cf.this_month.expense_cents, cur);
      $('strip-year').textContent = formatCents(cf.this_year.expense_cents, cur);
      $('strip-cash').textContent = formatCents(b.cash_balance_cents, cur);
      $('strip-bank').textContent = formatCents(b.bank_balance_cents, cur);

      $('breakdown-period-label').textContent = d.period.label;

      const missing = b.missing_currencies || [];
      if (missing.length > 0) {
        $('missing-rate-banner').textContent = `Missing exchange rate for ${missing.join(', ')}. Add rates in Settings to include them in ${cur} totals.`;
        $('missing-rate-banner').classList.remove('hidden');
      } else {
        $('missing-rate-banner').classList.add('hidden');
      }

      const smsBadge = $('nav-sms-badge');
      if (d.pending_sms_count > 0) {
        smsBadge.textContent = String(d.pending_sms_count);
        smsBadge.classList.remove('hidden');
      } else {
        smsBadge.classList.add('hidden');
      }

      renderMonthlyChart(d.monthly_series || [], cur);
      renderCategoryChart(d.category_breakdown || [], cur);
      renderInsights(d.insights || []);
      renderRecentTransactions(d.recent_transactions || []);
    } catch (err) {
      toast(err.message, true);
    }
  }

  function renderMonthlyChart(series, cur) {
    const el = $('chart-monthly');
    if (!series.length || series.every((s) => s.income_cents === 0 && s.expense_cents === 0)) {
      el.innerHTML = '<div class="empty-state">Add income or expenses to see your 6-month trend.</div>';
      return;
    }
    const maxVal = Math.max(100, ...series.map((s) => Math.max(s.income_cents, s.expense_cents)));
    const W = 480;
    const H = 195;
    const padB = 28;
    const padT = 14;
    const plotH = H - padB - padT;
    const slotW = W / series.length;
    const barW = Math.min(22, slotW * 0.3);

    const bars = series.map((s, i) => {
      const cx = i * slotW + slotW / 2;
      const ih = Math.round((s.income_cents / maxVal) * plotH);
      const eh = Math.round((s.expense_cents / maxVal) * plotH);
      const iy = H - padB - ih;
      const ey = H - padB - eh;
      return `
        <g>
          <rect x="${cx - barW - 2}" y="${iy}" width="${barW}" height="${Math.max(2, ih)}" rx="4" fill="#4ade80">
            <title>${esc(s.label)} Income: ${esc(formatCents(s.income_cents, cur))}</title>
          </rect>
          <rect x="${cx + 2}" y="${ey}" width="${barW}" height="${Math.max(2, eh)}" rx="4" fill="#fb7185">
            <title>${esc(s.label)} Expense: ${esc(formatCents(s.expense_cents, cur))}</title>
          </rect>
          <text x="${cx}" y="${H - 8}" text-anchor="middle" fill="var(--muted)" font-size="11">${esc(s.label)}</text>
        </g>
      `;
    }).join('');

    el.innerHTML = `
      <svg class="svg-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Income versus expenses chart">
        <line x1="0" y1="${H - padB}" x2="${W}" y2="${H - padB}" stroke="var(--border)" stroke-width="1" />
        ${bars}
      </svg>
      <div class="legend-row small muted">
        <span class="legend-left"><span class="legend-dot" style="background:#4ade80"></span>Income</span>
        <span class="legend-left"><span class="legend-dot" style="background:#fb7185"></span>Expenses</span>
      </div>
    `;
  }

  function renderCategoryChart(items, cur) {
    const el = $('chart-categories');
    const total = items.reduce((sum, x) => sum + x.amount_cents, 0);
    if (!items.length || total <= 0) {
      el.innerHTML = '<div class="empty-state">No expenses recorded for this period.</div>';
      return;
    }
    const top = items.slice(0, 6);
    const radius = 58;
    const circumference = 2 * Math.PI * radius;
    let offset = 0;

    const slices = top.map((item, idx) => {
      const frac = item.amount_cents / total;
      const len = frac * circumference;
      const color = CHART_COLORS[idx % CHART_COLORS.length];
      const seg = `<circle r="${radius}" cx="80" cy="80" fill="transparent" stroke="${color}" stroke-width="22"
        stroke-dasharray="${len.toFixed(2)} ${circumference.toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}"
        transform="rotate(-90 80 80)">
        <title>${esc(item.name)}: ${esc(formatCents(item.amount_cents, cur))}</title>
      </circle>`;
      offset += len;
      return seg;
    }).join('');

    const legend = top.map((item, idx) => {
      const pct = Math.round((item.amount_cents * 1000) / total) / 10;
      const color = CHART_COLORS[idx % CHART_COLORS.length];
      return `
        <div class="legend-row">
          <span class="legend-left">
            <span class="legend-dot" style="background:${color}"></span>
            <span>${esc(item.icon)} ${esc(item.name)}</span>
          </span>
          <span class="money"><strong>${esc(formatCents(item.amount_cents, cur))}</strong> <span class="muted">(${pct}%)</span></span>
        </div>
      `;
    }).join('');

    el.innerHTML = `
      <div class="donut-chart-wrap">
        <svg class="donut-svg" width="160" height="160" viewBox="0 0 160 160" role="img" aria-label="Expense category breakdown">
          ${slices}
          <text x="80" y="76" text-anchor="middle" fill="var(--muted)" font-size="11">Total</text>
          <text x="80" y="94" text-anchor="middle" fill="var(--text)" font-size="12" font-weight="700" class="money">${esc(formatCents(total, cur))}</text>
        </svg>
        <div class="legend-list">${legend}</div>
      </div>
    `;
  }

  function renderInsights(insights) {
    const el = $('insights-list');
    el.innerHTML = insights.map((i) => `
      <li class="insight-item ${esc(i.type)}">
        <strong>${esc(i.title)}</strong>
        <span>${esc(i.detail)}</span>
      </li>
    `).join('');
  }

  function renderRecentTransactions(rows) {
    const el = $('recent-tx-list');
    if (!rows.length) {
      el.innerHTML = '<div class="empty-state">No transactions yet. Click "+ Add" to record your first entry.</div>';
      return;
    }
    el.innerHTML = rows.map((tx) => {
      const sign = tx.tx_type === 'income' || tx.tx_type === 'refund' ? '+' : tx.tx_type === 'transfer' ? '⇄ ' : '-';
      const cls = tx.tx_type === 'income' || tx.tx_type === 'refund'
        ? 'text-positive'
        : tx.tx_type === 'transfer' ? 'muted' : 'text-danger';
      const title = tx.merchant || tx.description || (tx.tx_type === 'transfer' ? `${tx.account_name} → ${tx.to_account_name}` : tx.category_name || tx.tx_type);
      return `
        <div class="tx-compact-row">
          <div class="tx-compact-main">
            <div class="tx-compact-title">${esc(title)}</div>
            <div class="tx-compact-meta">${esc(tx.tx_date)} • ${esc(tx.account_name)}${tx.to_account_name ? ` → ${esc(tx.to_account_name)}` : ''}</div>
          </div>
          <div class="money ${cls}" style="font-weight:700;white-space:nowrap;">${sign}${esc(formatCents(tx.amount_cents, tx.currency))}</div>
        </div>
      `;
    }).join('');
  }

  // ---------- Transactions Form (Add + Edit) ----------
  function syncTxTypeUI() {
    const txType = $('tx-type').value;
    const isTransfer = txType === 'transfer';
    $('tx-to-account-field').classList.toggle('hidden', !isTransfer);
    $('tx-category-field').classList.toggle('hidden', isTransfer);
    $('tx-account-label').textContent = isTransfer ? 'From Account' : 'Account';
    $('tx-toggle-split').classList.toggle('hidden', txType !== 'expense');
    if (txType !== 'expense') {
      $('tx-split-section').classList.add('hidden');
      state.splitRows = [];
    }
    populateCategorySelects();
  }

  function renderSplitRows() {
    const wrap = $('split-rows');
    const expCats = state.categories.filter((c) => c.kind === 'expense');
    wrap.innerHTML = state.splitRows.map((row, idx) => `
      <div class="split-row" data-idx="${idx}">
        <select data-split="cat">
          <option value="">Uncategorized</option>
          ${expCats.map((c) => `<option value="${c.id}" ${String(row.category_id || '') === String(c.id) ? 'selected' : ''}>${esc(c.icon)} ${esc(c.name)}</option>`).join('')}
        </select>
        <input data-split="amount" type="text" inputmode="decimal" placeholder="0.00" value="${esc(row.amount)}" />
        <input data-split="desc" type="text" placeholder="Item note" value="${esc(row.description)}" />
        <button class="btn btn-ghost btn-xs" type="button" data-split-remove="${idx}">✕</button>
      </div>
    `).join('');

    let totalSplit = 0;
    let invalid = false;
    for (const r of state.splitRows) {
      if (!String(r.amount || '').trim()) continue;
      try { totalSplit += parseClientAmountToCents(r.amount); } catch { invalid = true; }
    }
    let parentCents = null;
    try { parentCents = parseClientAmountToCents($('tx-amount').value); } catch { /* ignore */ }
    if (invalid) {
      $('split-summary').textContent = 'Check split amounts (up to 2 decimals).';
    } else if (parentCents !== null) {
      const diff = parentCents - totalSplit;
      $('split-summary').textContent = `Split total: ${centsToPlainInput(totalSplit)} / ${centsToPlainInput(parentCents)} (${diff === 0 ? 'Balanced' : `Diff: ${centsToPlainInput(diff)}`})`;
    } else {
      $('split-summary').textContent = `Split total: ${centsToPlainInput(totalSplit)}`;
    }
  }

  function readSplitRowsFromDOM() {
    const out = [];
    document.querySelectorAll('#split-rows .split-row').forEach((el) => {
      out.push({
        category_id: el.querySelector('[data-split="cat"]').value || null,
        amount: el.querySelector('[data-split="amount"]').value.trim(),
        description: el.querySelector('[data-split="desc"]').value.trim(),
      });
    });
    state.splitRows = out;
    return out;
  }

  function resetTxForm() {
    state.txEditingId = null;
    state.splitRows = [];
    $('tx-edit-id').value = '';
    $('tx-form').reset();
    $('tx-type').value = 'expense';
    $('tx-date').value = todayColombo();
    $('tx-status').value = 'cleared';
    $('tx-form-title').textContent = 'Add Transaction';
    $('tx-editing-badge').classList.add('hidden');
    $('tx-submit-btn').textContent = 'Add transaction';
    $('tx-cancel-btn').classList.add('hidden');
    $('tx-split-section').classList.add('hidden');
    $('split-rows').innerHTML = '';
    $('split-summary').textContent = '';
    showErr('tx-form-error', '');
    syncTxTypeUI();
    highlightEditingRow();
  }

  function highlightEditingRow() {
    document.querySelectorAll('#tx-tbody tr').forEach((tr) => {
      tr.classList.toggle('tx-editing-row', state.txEditingId !== null && Number(tr.dataset.id) === state.txEditingId);
    });
  }

  async function startEditTransaction(id) {
    try {
      const data = await api(`/api/transactions/${id}`);
      const tx = data.transaction;
      state.txEditingId = tx.id;
      $('tx-edit-id').value = String(tx.id);
      $('tx-type').value = tx.tx_type;
      syncTxTypeUI();
      $('tx-amount').value = centsToPlainInput(tx.amount_cents);
      $('tx-date').value = tx.tx_date;
      $('tx-time').value = tx.tx_time || '';
      $('tx-account').value = String(tx.account_id);
      $('tx-to-account').value = tx.to_account_id ? String(tx.to_account_id) : '';
      $('tx-category').value = tx.category_id ? String(tx.category_id) : '';
      $('tx-merchant').value = tx.merchant || '';
      $('tx-description').value = tx.description || '';
      $('tx-ref').value = tx.reference_number || '';
      $('tx-tags').value = tx.tags || '';
      $('tx-status').value = tx.reconciliation_status || 'cleared';
      $('tx-notes').value = tx.notes || '';
      $('tx-remember-merchant').checked = false;

      if (tx.splits && tx.splits.length > 0) {
        state.splitRows = tx.splits.map((s) => ({
          category_id: s.category_id,
          amount: centsToPlainInput(s.amount_cents),
          description: s.description || '',
        }));
        $('tx-split-section').classList.remove('hidden');
        renderSplitRows();
      } else {
        state.splitRows = [];
        $('tx-split-section').classList.add('hidden');
      }

      $('tx-form-title').textContent = 'Edit Transaction';
      $('tx-editing-badge').classList.remove('hidden');
      $('tx-submit-btn').textContent = 'Save changes';
      $('tx-cancel-btn').classList.remove('hidden');
      showErr('tx-form-error', '');
      highlightEditingRow();
      $('tx-form-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
      $('tx-amount').focus();
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function onTxSubmit(e) {
    e.preventDefault();
    showErr('tx-form-error', '');

    const txType = $('tx-type').value;
    const amountRaw = $('tx-amount').value.trim();
    const txDate = $('tx-date').value;
    const accountId = $('tx-account').value;
    const toAccountId = $('tx-to-account').value;

    try {
      parseClientAmountToCents(amountRaw);
      if (!txDate) throw new Error('Transaction date is required.');
      if (!accountId) throw new Error('Please create or select an account first.');
      if (txType === 'transfer') {
        if (!toAccountId) throw new Error('Please select a destination account.');
        if (toAccountId === accountId) throw new Error('Source and destination accounts must be different.');
      }

      const payload = {
        tx_type: txType,
        amount: amountRaw,
        tx_date: txDate,
        tx_time: $('tx-time').value || null,
        account_id: Number(accountId),
        to_account_id: txType === 'transfer' ? Number(toAccountId) : null,
        category_id: txType === 'transfer' ? null : ($('tx-category').value ? Number($('tx-category').value) : null),
        merchant: $('tx-merchant').value.trim(),
        description: $('tx-description').value.trim(),
        reference_number: $('tx-ref').value.trim() || null,
        tags: $('tx-tags').value.trim() || null,
        reconciliation_status: $('tx-status').value,
        notes: $('tx-notes').value.trim() || null,
        remember_merchant: $('tx-remember-merchant').checked,
      };

      if (txType === 'expense' && !$('tx-split-section').classList.contains('hidden')) {
        const rows = readSplitRowsFromDOM().filter((r) => r.amount);
        payload.splits = rows.map((r) => ({
          category_id: r.category_id ? Number(r.category_id) : null,
          amount: r.amount,
          description: r.description,
        }));
      } else if (state.txEditingId) {
        payload.splits = [];
      }

      if (state.txEditingId) {
        await api(`/api/transactions/${state.txEditingId}`, { method: 'PUT', body: payload });
        toast('Transaction updated.');
      } else {
        await api('/api/transactions', { method: 'POST', body: payload });
        toast('Transaction added.');
      }

      resetTxForm();
      await refreshAccountsAndCategories();
      await loadTransactions();
    } catch (err) {
      showErr('tx-form-error', err.message);
    }
  }

  async function loadTransactions() {
    const qs = new URLSearchParams({
      page: String(state.txPage),
      limit: '20',
      sort: $('filter-sort').value,
    });
    const q = $('filter-q').value.trim();
    if (q) qs.set('q', q);
    if ($('filter-type').value) qs.set('type', $('filter-type').value);
    if ($('filter-account').value) qs.set('account_id', $('filter-account').value);
    if ($('filter-category').value) qs.set('category_id', $('filter-category').value);
    if ($('filter-start').value) qs.set('start', $('filter-start').value);
    if ($('filter-end').value) qs.set('end', $('filter-end').value);

    try {
      const data = await api(`/api/transactions?${qs.toString()}`);
      const rows = data.transactions || [];
      const p = data.pagination;
      $('tx-page-info').textContent = `Page ${p.page} of ${p.pages} (${p.total} total)`;
      $('tx-prev-page').disabled = p.page <= 1;
      $('tx-next-page').disabled = p.page >= p.pages;

      if (!rows.length) {
        $('tx-tbody').innerHTML = '';
        $('tx-table-wrap').classList.add('hidden');
        $('tx-empty').classList.remove('hidden');
        return;
      }
      $('tx-table-wrap').classList.remove('hidden');
      $('tx-empty').classList.add('hidden');

      $('tx-tbody').innerHTML = rows.map((tx) => {
        const sign = tx.tx_type === 'income' || tx.tx_type === 'refund' ? '+' : tx.tx_type === 'transfer' ? '⇄ ' : '-';
        const cls = tx.tx_type === 'income' || tx.tx_type === 'refund'
          ? 'text-positive'
          : tx.tx_type === 'transfer' ? 'muted' : 'text-danger';
        const mainText = tx.merchant || tx.description || (tx.tx_type === 'transfer' ? 'Internal transfer' : tx.tx_type);
        const subParts = [];
        if (tx.description && tx.merchant) subParts.push(tx.description);
        if (tx.reference_number) subParts.push(`Ref: ${tx.reference_number}`);
        if (tx.tags) subParts.push(`#${tx.tags}`);
        if (tx.split_count > 0) subParts.push(`Split (${tx.split_count})`);
        if (tx.reconciliation_status === 'pending') subParts.push('Pending');
        if (tx.source === 'sms') subParts.push('SMS');

        const accLabel = tx.to_account_name
          ? `${tx.account_name} → ${tx.to_account_name}`
          : tx.account_name;
        const catLabel = tx.tx_type === 'transfer'
          ? '<span class="pill">Transfer</span>'
          : tx.category_name
            ? `${esc(tx.category_icon || '')} ${esc(tx.category_name)}`
            : '<span class="muted">Uncategorized</span>';

        return `
          <tr data-id="${tx.id}" class="${state.txEditingId === tx.id ? 'tx-editing-row' : ''}">
            <td data-col="date" style="white-space:nowrap;">${esc(tx.tx_date)}${tx.tx_time ? `<div class="tx-sub">${esc(tx.tx_time.slice(0, 5))}</div>` : ''}</td>
            <td data-col="details">
              <strong>${esc(mainText)}</strong>
              ${subParts.length ? `<div class="tx-sub">${esc(subParts.join(' • '))}</div>` : ''}
            </td>
            <td data-col="account">${esc(accLabel)}</td>
            <td data-col="category">${catLabel}</td>
            <td data-col="amount" class="num money ${cls}"><strong>${sign}${esc(formatCents(tx.amount_cents, tx.currency))}</strong></td>
            <td class="actions-col">
              <div class="row-actions">
                <button class="btn btn-secondary btn-xs" type="button" data-action="edit" data-id="${tx.id}">Edit</button>
                <button class="btn btn-ghost btn-xs" type="button" data-action="dup" data-id="${tx.id}" title="Duplicate">Copy</button>
                <button class="btn btn-danger btn-xs" type="button" data-action="del" data-id="${tx.id}">Delete</button>
              </div>
            </td>
          </tr>
        `;
      }).join('');
    } catch (err) {
      toast(err.message, true);
    }
  }

  // ---------- Accounts ----------
  function syncAccTypeUI() {
    const type = $('acc-type').value;
    const isCard = type === 'credit_card';
    const isDebt = isCard || type === 'loan';
    $('acc-limit-field').classList.toggle('hidden', !isCard);
    $('acc-opening-label').textContent = isDebt ? 'Opening amount owed' : 'Opening balance';
  }

  function resetAccForm() {
    $('acc-edit-id').value = '';
    $('acc-form').reset();
    $('acc-currency').value = state.user?.preferred_currency || 'LKR';
    $('acc-form-title').textContent = 'Add Account';
    $('acc-submit-btn').textContent = 'Add account';
    $('acc-cancel-btn').classList.add('hidden');
    showErr('acc-form-error', '');
    syncAccTypeUI();
  }

  async function loadAccounts() {
    const showArch = $('show-archived-accounts').checked;
    try {
      const data = await api(`/api/accounts?include_archived=${showArch ? '1' : '0'}`);
      const accs = data.accounts || [];
      if (!accs.length) {
        $('accounts-grid').innerHTML = '<div class="card empty-state" style="grid-column:1/-1;">No accounts yet. Add your bank accounts, cash wallet, or credit card above.</div>';
        return;
      }
      const typeLabels = new Map(state.meta.account_types.map((t) => [t.value, t.label]));
      $('accounts-grid').innerHTML = accs.map((a) => `
        <div class="card account-card ${a.is_archived ? 'archived' : ''}">
          <div class="card-header" style="margin-bottom:0.2rem;">
            <div>
              <strong>${esc(a.name)}</strong>
              <div class="small muted">${esc(a.bank_name)} • ${esc(typeLabels.get(a.account_type) || a.account_type)}${a.masked_identifier ? ` • ${esc(a.masked_identifier)}` : ''}</div>
            </div>
            <span class="pill ${a.is_liability ? 'pill-warn' : 'pill-accent'}">${a.is_liability ? 'Liability' : esc(a.currency)}</span>
          </div>
          <div class="account-balance money ${a.is_liability ? 'text-warn' : ''}">
            ${esc(formatCents(a.balance_cents, a.currency))}
          </div>
          ${a.is_liability ? '<div class="small muted">Current balance owed</div>' : ''}
          ${a.credit_limit_cents ? `<div class="small muted">Limit: <span class="money">${esc(formatCents(a.credit_limit_cents, a.currency))}</span></div>` : ''}
          <div class="account-meta-row">
            <span>Month in: <strong class="money text-positive">${esc(formatCents(a.month_inflows_cents, a.currency))}</strong></span>
            <span>Out: <strong class="money text-danger">${esc(formatCents(a.month_outflows_cents, a.currency))}</strong></span>
          </div>
          <div class="form-actions" style="margin-top:0.4rem;">
            <button class="btn btn-secondary btn-xs" type="button" data-acc-edit="${a.id}">Edit</button>
            <button class="btn btn-ghost btn-xs" type="button" data-acc-del="${a.id}">${a.is_archived ? 'Archived' : 'Archive / Delete'}</button>
          </div>
        </div>
      `).join('');
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function onAccSubmit(e) {
    e.preventDefault();
    showErr('acc-form-error', '');
    const editId = $('acc-edit-id').value;
    const payload = {
      name: $('acc-name').value.trim(),
      account_type: $('acc-type').value,
      bank_name: $('acc-bank').value,
      currency: $('acc-currency').value,
      opening_balance: $('acc-opening').value.trim() || '0',
      masked_identifier: $('acc-masked').value.trim() || null,
      credit_limit: $('acc-type').value === 'credit_card' ? ($('acc-limit').value.trim() || null) : null,
    };
    try {
      if (editId) {
        await api(`/api/accounts/${editId}`, { method: 'PUT', body: payload });
        toast('Account updated.');
      } else {
        await api('/api/accounts', { method: 'POST', body: payload });
        toast('Account added.');
      }
      resetAccForm();
      await refreshAccountsAndCategories();
      await loadAccounts();
    } catch (err) {
      showErr('acc-form-error', err.message);
    }
  }

  // ---------- Budgets & Goals ----------
  async function loadBudgetsAndGoals() {
    try {
      const [bData, gData] = await Promise.all([api('/api/budgets'), api('/api/goals')]);
      const budgets = bData.budgets || [];
      const goals = gData.goals || [];

      $('budgets-list').innerHTML = budgets.length ? budgets.map((b) => {
        const cls = b.status === 'exceeded' ? 'danger' : b.status === 'warning' ? 'warn' : '';
        return `
          <div class="progress-item">
            <div class="progress-top">
              <div>
                <strong>${esc(b.name)}</strong>
                <div class="small muted">${esc(b.period_type)} • ${esc(b.category_name || 'All expenses')}</div>
              </div>
              <button class="btn btn-ghost btn-xs" type="button" data-budget-del="${b.id}">Delete</button>
            </div>
            <div class="bar-track"><div class="bar-fill ${cls}" style="width:${Math.min(100, b.pct_used)}%"></div></div>
            <div class="account-meta-row">
              <span class="money">${esc(formatCents(b.spent_cents, b.currency))} / ${esc(formatCents(b.amount_cents, b.currency))} (${b.pct_used}%)</span>
              <span class="money">Safe/day: ${esc(formatCents(b.safe_per_day_cents, b.currency))}</span>
            </div>
            <div class="small muted">Remaining: <strong class="money">${esc(formatCents(b.remaining_cents, b.currency))}</strong> • Projected: <span class="money">${esc(formatCents(b.projected_cents, b.currency))}</span></div>
          </div>
        `;
      }).join('') : '<div class="empty-state">No budgets yet. Create one above.</div>';

      $('goals-list').innerHTML = goals.length ? goals.map((g) => `
        <div class="progress-item">
          <div class="progress-top">
            <div>
              <strong>${esc(g.name)}</strong>
              <div class="small muted">${g.linked_account_name ? `Linked: ${esc(g.linked_account_name)} (no double-count)` : 'Manual savings tracking'}${g.target_date ? ` • By ${esc(g.target_date)}` : ''}</div>
            </div>
            <button class="btn btn-ghost btn-xs" type="button" data-goal-del="${g.id}">Delete</button>
          </div>
          <div class="bar-track"><div class="bar-fill positive" style="width:${Math.min(100, g.pct_complete)}%"></div></div>
          <div class="account-meta-row">
            <span class="money">${esc(formatCents(g.current_saved_cents, g.currency))} / ${esc(formatCents(g.target_amount_cents, g.currency))} (${g.pct_complete}%)</span>
            <span>${g.months_to_goal !== null ? `${g.months_to_goal} mo left` : '—'}</span>
          </div>
          ${!g.linked_account_id ? `
            <div class="form-actions" style="margin-top:0.5rem;">
              <button class="btn btn-secondary btn-xs" type="button" data-goal-add="${g.id}">+ Add contribution</button>
            </div>
          ` : ''}
        </div>
      `).join('') : '<div class="empty-state">No goals yet. Add your first financial goal above.</div>';
    } catch (err) {
      toast(err.message, true);
    }
  }

  // ---------- SMS Import ----------
  async function loadSmsQueue() {
    try {
      const data = await api('/api/sms');
      const events = data.events || [];
      if (!events.length) {
        $('sms-queue').innerHTML = '<div class="empty-state">No parsed SMS messages yet. Paste a bank transaction alert above.</div>';
        return;
      }
      $('sms-queue').innerHTML = events.map((ev) => {
        const badgeCls = ev.status === 'imported' ? 'pill-positive'
          : ev.status === 'duplicate' ? 'pill-warn'
            : ev.status === 'ignored' ? '' : 'pill-accent';
        return `
          <div class="sms-card">
            <div class="progress-top">
              <div>
                <strong>${esc(ev.bank_name || 'Unknown Bank')}</strong>
                <span class="pill ${badgeCls}" style="margin-left:0.4rem;">${esc(ev.status.replace('_', ' '))}</span>
                <span class="pill" style="margin-left:0.3rem;">Confidence: ${ev.confidence_score}%</span>
              </div>
              <span class="small muted">${esc(ev.parsed_date || '')}</span>
            </div>
            <div class="sms-raw">${esc(ev.raw_text_sanitized)}</div>
            <div class="small muted">
              Type: <strong>${esc(ev.parsed_tx_type || '?')}</strong> •
              Amount: <strong class="money">${ev.parsed_amount_cents ? esc(formatCents(ev.parsed_amount_cents, ev.parsed_currency || 'LKR')) : 'Not detected'}</strong>
              ${ev.parsed_merchant ? ` • Merchant: <strong>${esc(ev.parsed_merchant)}</strong>` : ''}
              ${ev.parsed_ref ? ` • Ref: ${esc(ev.parsed_ref)}` : ''}
            </div>
            ${ev.reason ? `<div class="small text-warn" style="margin-top:0.3rem;">${esc(ev.reason)}</div>` : ''}
            ${ev.status === 'pending_review' || ev.status === 'duplicate' ? `
              <div class="form-actions" style="margin-top:0.55rem;">
                <button class="btn btn-primary btn-xs" type="button" data-sms-review="${ev.id}">Review & import</button>
                <button class="btn btn-ghost btn-xs" type="button" data-sms-ignore="${ev.id}">Ignore</button>
              </div>
            ` : ''}
          </div>
        `;
      }).join('');
    } catch (err) {
      toast(err.message, true);
    }
  }

  function openSmsModal(ev, suggestedCatId = null) {
    $('sms-event-id').value = String(ev.id);
    $('sms-modal-raw').textContent = ev.raw_text_sanitized;
    $('sms-imp-type').value = ev.parsed_tx_type || 'expense';
    $('sms-imp-amount').value = ev.parsed_amount_cents ? centsToPlainInput(ev.parsed_amount_cents) : '';
    $('sms-imp-date').value = ev.parsed_date || todayColombo();
    $('sms-imp-merchant').value = ev.parsed_merchant || '';
    $('sms-imp-ref').value = ev.parsed_ref || '';

    const isTransfer = $('sms-imp-type').value === 'transfer';
    $('sms-imp-to-wrap').classList.toggle('hidden', !isTransfer);
    $('sms-imp-cat-wrap').classList.toggle('hidden', isTransfer);

    const catKind = $('sms-imp-type').value === 'income' ? 'income' : 'expense';
    fillSelect(
      $('sms-imp-cat'),
      state.categories.filter((c) => c.kind === catKind).map((c) => ({ value: String(c.id), label: `${c.icon} ${c.name}` })),
      { placeholder: 'Uncategorized' }
    );
    if (suggestedCatId) $('sms-imp-cat').value = String(suggestedCatId);

    if (ev.reason) {
      $('sms-modal-warn').textContent = ev.reason;
      $('sms-modal-warn').classList.remove('hidden');
    } else {
      $('sms-modal-warn').classList.add('hidden');
    }
    $('sms-modal').showModal();
  }

  // ---------- Settings ----------
  async function loadSettings() {
    $('set-name').value = state.user.display_name;
    $('set-currency').value = state.user.preferred_currency;
    $('set-income').value = state.user.monthly_income_cents ? centsToPlainInput(state.user.monthly_income_cents) : '';
    $('set-salary-day').value = state.user.salary_day || '';
    $('set-weekly-notif').checked = state.user.weekly_report_enabled !== false;
    $('set-weekly-email').checked = Boolean(state.user.email_reports_enabled);

    try {
      const [fxData, logData] = await Promise.all([api('/api/exchange-rates'), api('/api/audit-logs')]);
      const rates = fxData.rates || [];
      $('fx-list').innerHTML = rates.length ? rates.map((r) => `
        <div class="mini-row">
          <span><strong>1 ${esc(r.from_currency)}</strong> = ${(r.rate_micros / 1_000_000).toFixed(4)} ${esc(r.to_currency)}</span>
          <span class="pill">${esc(r.source_label)} • ${esc(r.effective_date)}</span>
        </div>
      `).join('') : '<div class="small muted">No exchange rates entered yet.</div>';

      const logs = logData.logs || [];
      $('audit-list').innerHTML = logs.length ? logs.map((l) => `
        <div class="mini-row">
          <span><strong>${esc(l.action)}</strong> (${esc(l.entity_type)})</span>
          <span class="muted">${esc(l.created_at)}</span>
        </div>
      `).join('') : '<div class="small muted">No audit logs yet.</div>';
    } catch (err) {
      toast(err.message, true);
    }
  }

  // ---------- Notifications & Weekly Reports ----------
  async function loadNotifications() {
    try {
      const data = await api('/api/notifications');
      const items = data.notifications || [];
      const badge = $('notif-badge');
      if (data.unread_count > 0) {
        badge.textContent = String(data.unread_count > 9 ? '9+' : data.unread_count);
        badge.classList.remove('hidden');
      } else {
        badge.classList.add('hidden');
      }

      $('notif-list').innerHTML = items.length ? items.map((n) => `
        <button class="notif-item ${n.is_read ? '' : 'unread'}" type="button" data-notif-id="${n.id}" data-notif-view="${esc(n.action_view || '')}">
          <strong>${esc(n.title)}</strong>
          <span>${esc(n.message)}</span>
          <small>${esc(n.created_at)}</small>
        </button>
      `).join('') : '<div class="small muted" style="padding:0.6rem;">No notifications yet.</div>';
    } catch { /* ignore */ }
  }

  async function openReportsModal() {
    $('notif-panel').classList.add('hidden');
    try {
      const data = await api('/api/reports/weekly');
      $('reports-smtp-status').textContent = data.smtp_configured
        ? 'SMTP email delivery is configured. Reports also arrive as system notifications.'
        : 'SMTP email is not configured on this server yet — reports are delivered via system notifications and saved below for viewing/copying.';
      const reports = data.reports || [];
      $('reports-list').innerHTML = reports.length ? reports.map((r) => `
        <div class="sms-card">
          <div class="progress-top">
            <strong>Week: ${esc(r.week_start)} → ${esc(r.week_end)}</strong>
            <span class="pill ${r.email_status === 'sent' ? 'pill-positive' : 'pill-accent'}">Email: ${esc(r.email_status.replace('_', ' '))}</span>
          </div>
          <pre class="report-pre">${esc(r.summary_text)}</pre>
          ${r.email_note ? `<div class="small muted">${esc(r.email_note)}</div>` : ''}
          <div class="form-actions" style="margin-top:0.45rem;">
            <button class="btn btn-secondary btn-xs" type="button" data-copy-report="${r.id}">Copy report text</button>
          </div>
        </div>
      `).join('') : '<div class="empty-state">No weekly reports generated yet. Click "Generate Weekly Report Now" to create your first one with Miss. Finora.</div>';
      $('reports-modal').showModal();
    } catch (err) {
      toast(err.message, true);
    }
  }

  // ---------- Miss. Finora Assistant ----------
  function updateAiBadge(aiStatus) {
    const badge = $('finora-ai-badge');
    if (!badge || !aiStatus) return;
    if (aiStatus.configured) {
      badge.textContent = `Live: ${aiStatus.provider_label}`;
      badge.className = 'pill pill-positive';
      badge.title = `Model: ${aiStatus.model}`;
    } else {
      badge.textContent = 'Local Mode';
      badge.className = 'pill';
      badge.title = 'Add GEMINI_API_KEY or OPENAI_API_KEY in .env to enable Live AI';
    }
  }

  function renderAssistantMessages(messages) {
    const box = $('finora-messages');
    const items = messages.length ? messages : [{
      role: 'assistant',
      content: `Hi ${state.user?.display_name || 'there'}! I'm Miss. Finora ✨\n\nAsk me anything about your finances, or try slash commands:\n• /help — all commands\n• /balance — account balances & Net Worth\n• /summary — monthly report\n• /spend 850 PickMe — prefill an expense\n• /weekly — generate weekly report`,
      actions: [
        { label: '/help', prompt: '/help' },
        { label: '/tour', prompt: '/tour' },
        { label: '/summary', prompt: '/summary' },
        { label: 'Weekly Report', open: 'weekly_report' },
      ],
    }];

    box.innerHTML = items.map((m) => {
      const actionsHtml = (m.role === 'assistant' && Array.isArray(m.actions) && m.actions.length)
        ? `<div class="mf-actions">${m.actions.map((a) => {
          if (a.href) return `<a class="chip-btn" href="${esc(a.href)}">${esc(a.label)}</a>`;
          if (a.view) return `<button class="chip-btn" type="button" data-mf-view="${esc(a.view)}">${esc(a.label)}</button>`;
          if (a.open) return `<button class="chip-btn" type="button" data-mf-open="${esc(a.open)}">${esc(a.label)}</button>`;
          if (a.prompt) return `<button class="chip-btn" type="button" data-mf-prompt="${esc(a.prompt)}">${esc(a.label)}</button>`;
          if (a.prefill_tx) return `<button class="chip-btn" type="button" data-mf-prefill="${esc(JSON.stringify(a.prefill_tx))}">${esc(a.label)}</button>`;
          if (a.ui_cmd) return `<button class="chip-btn" type="button" data-mf-uicmd="${esc(JSON.stringify(a.ui_cmd))}">${esc(a.label)}</button>`;
          return '';
        }).join('')}</div>`
        : '';
      return `<div class="mf-msg ${esc(m.role)}">${esc(m.content)}${actionsHtml}</div>`;
    }).join('');
    box.scrollTop = box.scrollHeight;
  }

  async function loadAssistant() {
    try {
      const data = await api('/api/assistant/messages');
      if (data.ai_status) updateAiBadge(data.ai_status);
      renderAssistantMessages(data.messages || []);
    } catch { /* ignore */ }
  }

  async function sendToMissFinora(text) {
    const clean = String(text || '').trim();
    if (!clean) return;
    $('finora-input').value = '';
    const sendBtn = $('finora-form').querySelector('button[type="submit"]');
    if (sendBtn) { sendBtn.disabled = true; sendBtn.textContent = '...'; }
    try {
      const res = await api('/api/assistant/chat', { method: 'POST', body: { message: clean } });
      if (res.ai_status) updateAiBadge(res.ai_status);
      const eff = res.reply?.client_effect;
      if (eff) {
        if (eff.theme) {
          applyTheme(eff.theme);
          api('/api/me', { method: 'PATCH', body: { theme: eff.theme } }).catch(() => {});
        }
        if (eff.snow !== undefined) applySnow(eff.snow);
        if (eff.privacy !== undefined) {
          applyPrivacy(eff.privacy);
          api('/api/me', { method: 'PATCH', body: { privacy_mode: eff.privacy } }).catch(() => {});
        }
      }
      if (clean.toLowerCase().startsWith('/weekly')) loadNotifications();
      await loadAssistant();
    } catch (err) {
      toast(err.message, true);
    } finally {
      if (sendBtn) { sendBtn.disabled = false; sendBtn.textContent = 'Send'; }
    }
  }

  // ---------- Wire Events ----------
  function bindEvents() {
    // Theme, Privacy & Xmas Snow
    $('theme-toggle').addEventListener('click', toggleTheme);
    $('auth-theme-toggle').addEventListener('click', toggleTheme);
    $('settings-theme-btn').addEventListener('click', toggleTheme);
    $('privacy-toggle').addEventListener('click', togglePrivacy);
    $('drawer-privacy-btn')?.addEventListener('click', togglePrivacy);
    $('settings-privacy-btn').addEventListener('click', togglePrivacy);
    $('snow-toggle').addEventListener('click', toggleSnow);
    $('drawer-snow-btn')?.addEventListener('click', toggleSnow);
    $('auth-snow-toggle').addEventListener('click', toggleSnow);
    window.addEventListener('resize', () => {
      if (snowCtrl.enabled) resizeSnow();
      if (window.innerWidth > 1023) closeDrawer(false);
    });

    // Mobile hamburger drawer
    $('mobile-menu-btn')?.addEventListener('click', () => {
      const isOpen = $('app-sidebar')?.classList.contains('open');
      if (isOpen) closeDrawer(true);
      else openDrawer();
    });
    $('sidebar-close-btn')?.addEventListener('click', () => closeDrawer(true));
    $('sidebar-backdrop')?.addEventListener('click', () => closeDrawer(true));
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && $('app-sidebar')?.classList.contains('open')) {
        closeDrawer(true);
      }
    });

    // Auth
    $('tab-login').addEventListener('click', () => setAuthMode('login'));
    $('tab-register').addEventListener('click', () => setAuthMode('register'));
    $('auth-form').addEventListener('submit', onAuthSubmit);
    $('sidebar-logout').addEventListener('click', logout);

    // Nav
    document.querySelectorAll('[data-view]').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.view));
    });
    document.querySelectorAll('[data-goto]').forEach((btn) => {
      btn.addEventListener('click', () => {
        switchView(btn.dataset.goto);
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
    });
    $('quick-add-btn').addEventListener('click', () => {
      resetTxForm();
      switchView('transactions');
      $('tx-amount').focus();
    });
    document.querySelectorAll('[data-quick]').forEach((btn) => {
      btn.addEventListener('click', () => {
        resetTxForm();
        $('tx-type').value = btn.dataset.quick;
        syncTxTypeUI();
        switchView('transactions');
        $('tx-amount').focus();
      });
    });

    // Onboarding
    $('onboarding-form').addEventListener('submit', submitOnboarding);
    $('onboarding-skip').addEventListener('click', skipOnboarding);

    // Dashboard period
    $('dash-period').addEventListener('change', () => {
      const custom = $('dash-period').value === 'custom';
      $('dash-start').classList.toggle('hidden', !custom);
      $('dash-end').classList.toggle('hidden', !custom);
      $('dash-apply').classList.toggle('hidden', !custom);
      if (!custom) loadDashboard();
    });
    $('dash-apply').addEventListener('click', loadDashboard);

    // Transactions form
    $('tx-type').addEventListener('change', syncTxTypeUI);
    $('tx-form').addEventListener('submit', onTxSubmit);
    $('tx-cancel-btn').addEventListener('click', () => {
      resetTxForm();
      toast('Edit cancelled.');
    });
    $('tx-amount').addEventListener('input', () => {
      if (!$('tx-split-section').classList.contains('hidden')) {
        readSplitRowsFromDOM();
        renderSplitRows();
      }
    });
    $('tx-toggle-split').addEventListener('click', () => {
      const sec = $('tx-split-section');
      const open = sec.classList.contains('hidden');
      sec.classList.toggle('hidden', !open);
      if (open && state.splitRows.length === 0) {
        state.splitRows = [{ category_id: '', amount: '', description: '' }, { category_id: '', amount: '', description: '' }];
        renderSplitRows();
      }
    });
    $('add-split-row').addEventListener('click', () => {
      readSplitRowsFromDOM();
      state.splitRows.push({ category_id: '', amount: '', description: '' });
      renderSplitRows();
    });
    $('split-rows').addEventListener('click', (e) => {
      const rm = e.target.closest('[data-split-remove]');
      if (!rm) return;
      readSplitRowsFromDOM();
      state.splitRows.splice(Number(rm.dataset.splitRemove), 1);
      renderSplitRows();
    });
    $('split-rows').addEventListener('input', () => {
      readSplitRowsFromDOM();
      // Update summary without destroying input focus
      let totalSplit = 0;
      let invalid = false;
      for (const r of state.splitRows) {
        if (!r.amount) continue;
        try { totalSplit += parseClientAmountToCents(r.amount); } catch { invalid = true; }
      }
      let parentCents = null;
      try { parentCents = parseClientAmountToCents($('tx-amount').value); } catch { /* ignore */ }
      if (invalid) $('split-summary').textContent = 'Check split amounts (up to 2 decimals).';
      else if (parentCents !== null) {
        const diff = parentCents - totalSplit;
        $('split-summary').textContent = `Split total: ${centsToPlainInput(totalSplit)} / ${centsToPlainInput(parentCents)} (${diff === 0 ? 'Balanced' : `Diff: ${centsToPlainInput(diff)}`})`;
      }
    });

    // Transaction filters & actions
    const reloadTx = () => { state.txPage = 1; loadTransactions(); };
    $('filter-q').addEventListener('input', debounce(reloadTx, 250));
    ['filter-type', 'filter-account', 'filter-category', 'filter-start', 'filter-end', 'filter-sort'].forEach((id) => {
      $(id).addEventListener('change', reloadTx);
    });
    $('filter-reset').addEventListener('click', () => {
      $('filter-q').value = '';
      $('filter-type').value = '';
      $('filter-account').value = '';
      $('filter-category').value = '';
      $('filter-start').value = '';
      $('filter-end').value = '';
      $('filter-sort').value = 'date_desc';
      reloadTx();
    });
    $('tx-prev-page').addEventListener('click', () => { if (state.txPage > 1) { state.txPage -= 1; loadTransactions(); } });
    $('tx-next-page').addEventListener('click', () => { state.txPage += 1; loadTransactions(); });
    $('export-csv-btn').addEventListener('click', () => { window.location.href = '/api/transactions/export.csv'; });

    $('tx-tbody').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const id = Number(btn.dataset.id);
      const action = btn.dataset.action;
      if (action === 'edit') {
        await startEditTransaction(id);
      } else if (action === 'dup') {
        try {
          await api(`/api/transactions/${id}/duplicate`, { method: 'POST' });
          toast('Transaction duplicated.');
          loadTransactions();
        } catch (err) { toast(err.message, true); }
      } else if (action === 'del') {
        if (!window.confirm('Delete this transaction permanently?')) return;
        try {
          await api(`/api/transactions/${id}`, { method: 'DELETE' });
          if (state.txEditingId === id) resetTxForm();
          toast('Transaction deleted.');
          await refreshAccountsAndCategories();
          loadTransactions();
        } catch (err) { toast(err.message, true); }
      }
    });

    // Accounts
    $('acc-type').addEventListener('change', syncAccTypeUI);
    $('acc-form').addEventListener('submit', onAccSubmit);
    $('acc-cancel-btn').addEventListener('click', resetAccForm);
    $('show-archived-accounts').addEventListener('change', loadAccounts);
    $('accounts-grid').addEventListener('click', async (e) => {
      const editBtn = e.target.closest('[data-acc-edit]');
      if (editBtn) {
        const acc = state.accounts.find((a) => a.id === Number(editBtn.dataset.accEdit));
        if (!acc) return;
        $('acc-edit-id').value = String(acc.id);
        $('acc-name').value = acc.name;
        $('acc-type').value = acc.account_type;
        syncAccTypeUI();
        $('acc-bank').value = acc.bank_name;
        $('acc-currency').value = acc.currency;
        $('acc-opening').value = centsToPlainInput(acc.opening_balance_cents);
        $('acc-masked').value = acc.masked_identifier || '';
        $('acc-limit').value = acc.credit_limit_cents ? centsToPlainInput(acc.credit_limit_cents) : '';
        $('acc-form-title').textContent = 'Edit Account';
        $('acc-submit-btn').textContent = 'Save account';
        $('acc-cancel-btn').classList.remove('hidden');
        $('acc-name').focus();
        return;
      }
      const delBtn = e.target.closest('[data-acc-del]');
      if (delBtn) {
        if (!window.confirm('Delete this account (or archive it if it has transactions)?')) return;
        try {
          const res = await api(`/api/accounts/${delBtn.dataset.accDel}`, { method: 'DELETE' });
          toast(res.message || 'Account deleted.');
          await refreshAccountsAndCategories();
          loadAccounts();
        } catch (err) { toast(err.message, true); }
      }
    });

    // Budgets & Goals
    $('budget-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      showErr('budget-error', '');
      try {
        await api('/api/budgets', {
          method: 'POST',
          body: {
            name: $('b-name').value.trim(),
            period_type: $('b-period').value,
            category_id: $('b-category').value ? Number($('b-category').value) : null,
            amount: $('b-amount').value.trim(),
          },
        });
        $('budget-form').reset();
        toast('Budget created.');
        loadBudgetsAndGoals();
      } catch (err) { showErr('budget-error', err.message); }
    });
    $('goal-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      showErr('goal-error', '');
      try {
        await api('/api/goals', {
          method: 'POST',
          body: {
            name: $('g-name').value.trim(),
            target_amount: $('g-target').value.trim(),
            manual_saved: $('g-saved').value.trim() || '0',
            monthly_contribution: $('g-monthly').value.trim() || '0',
            linked_account_id: $('g-account').value ? Number($('g-account').value) : null,
            target_date: $('g-date').value || null,
          },
        });
        $('goal-form').reset();
        toast('Goal created.');
        loadBudgetsAndGoals();
      } catch (err) { showErr('goal-error', err.message); }
    });
    $('budgets-list').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-budget-del]');
      if (!btn) return;
      try {
        await api(`/api/budgets/${btn.dataset.budgetDel}`, { method: 'DELETE' });
        toast('Budget deleted.');
        loadBudgetsAndGoals();
      } catch (err) { toast(err.message, true); }
    });
    $('goals-list').addEventListener('click', async (e) => {
      const del = e.target.closest('[data-goal-del]');
      if (del) {
        try {
          await api(`/api/goals/${del.dataset.goalDel}`, { method: 'DELETE' });
          toast('Goal deleted.');
          loadBudgetsAndGoals();
        } catch (err) { toast(err.message, true); }
      }
      const add = e.target.closest('[data-goal-add]');
      if (add) {
        const amt = window.prompt('Contribution amount to add:');
        if (!amt) return;
        try {
          await api(`/api/goals/${add.dataset.goalAdd}`, { method: 'PATCH', body: { add_contribution: amt } });
          toast('Contribution added.');
          loadBudgetsAndGoals();
        } catch (err) { toast(err.message, true); }
      }
    });

    // SMS
    $('sms-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      showErr('sms-error', '');
      try {
        const res = await api('/api/sms/parse', {
          method: 'POST',
          body: { text: $('sms-text').value.trim(), bank_hint: $('sms-bank-hint').value || null },
        });
        $('sms-text').value = '';
        await loadSmsQueue();
        if (res.event.status === 'pending_review') {
          openSmsModal(res.event, res.suggested_category_id);
        } else {
          toast(res.duplicate?.reason || 'Added to review queue.');
        }
      } catch (err) {
        showErr('sms-error', err.message);
      }
    });
    $('sms-queue').addEventListener('click', async (e) => {
      const rev = e.target.closest('[data-sms-review]');
      if (rev) {
        const data = await api('/api/sms');
        const ev = (data.events || []).find((x) => x.id === Number(rev.dataset.smsReview));
        if (ev) openSmsModal(ev);
        return;
      }
      const ign = e.target.closest('[data-sms-ignore]');
      if (ign) {
        await api(`/api/sms/${ign.dataset.smsIgnore}/ignore`, { method: 'POST' });
        loadSmsQueue();
      }
    });
    $('sms-imp-type').addEventListener('change', () => {
      const t = $('sms-imp-type').value;
      $('sms-imp-to-wrap').classList.toggle('hidden', t !== 'transfer');
      $('sms-imp-cat-wrap').classList.toggle('hidden', t === 'transfer');
    });
    $('sms-modal-close').addEventListener('click', () => $('sms-modal').close());
    $('sms-modal-cancel').addEventListener('click', () => $('sms-modal').close());
    $('sms-import-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const evId = $('sms-event-id').value;
      const t = $('sms-imp-type').value;
      try {
        await api(`/api/sms/${evId}/import`, {
          method: 'POST',
          body: {
            tx_type: t,
            amount: $('sms-imp-amount').value.trim(),
            tx_date: $('sms-imp-date').value,
            account_id: Number($('sms-imp-account').value),
            to_account_id: t === 'transfer' ? Number($('sms-imp-to').value) : null,
            category_id: t === 'transfer' ? null : ($('sms-imp-cat').value ? Number($('sms-imp-cat').value) : null),
            merchant: $('sms-imp-merchant').value.trim(),
            reference_number: $('sms-imp-ref').value.trim() || null,
          },
        });
        $('sms-modal').close();
        toast('SMS transaction imported.');
        await refreshAccountsAndCategories();
        loadSmsQueue();
      } catch (err) {
        toast(err.message, true);
      }
    });

    // Settings
    $('settings-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      showErr('settings-error', '');
      try {
        const res = await api('/api/me', {
          method: 'PATCH',
          body: {
            display_name: $('set-name').value.trim(),
            preferred_currency: $('set-currency').value,
            monthly_income: $('set-income').value.trim() || '0',
            salary_day: $('set-salary-day').value ? Number($('set-salary-day').value) : null,
          },
        });
        state.user = res.user;
        $('user-display-name').textContent = state.user.display_name;
        toast('Preferences saved.');
        loadSettings();
      } catch (err) { showErr('settings-error', err.message); }
    });
    $('cat-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/categories', {
          method: 'POST',
          body: {
            name: $('cat-name').value.trim(),
            kind: $('cat-kind').value,
            icon: $('cat-icon').value.trim() || '🏷️',
          },
        });
        $('cat-form').reset();
        await refreshAccountsAndCategories();
        toast('Category added.');
      } catch (err) { toast(err.message, true); }
    });
    $('fx-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/exchange-rates', {
          method: 'POST',
          body: {
            from_currency: $('fx-from').value,
            to_currency: state.user.preferred_currency,
            rate: $('fx-rate').value.trim(),
            source_label: $('fx-source').value,
          },
        });
        $('fx-rate').value = '';
        toast('Exchange rate saved.');
        loadSettings();
      } catch (err) { toast(err.message, true); }
    });
    $('delete-account-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!window.confirm('Permanently delete your FINORA account and all data? This cannot be undone.')) return;
      try {
        await api('/api/me', { method: 'DELETE', body: { password: $('del-password').value } });
        toast('Account deleted.');
        logout();
      } catch (err) { toast(err.message, true); }
    });

    // Weekly report settings checkboxes
    $('set-weekly-notif').addEventListener('change', async () => {
      try {
        const res = await api('/api/me', { method: 'PATCH', body: { weekly_report_enabled: $('set-weekly-notif').checked } });
        state.user = res.user;
        toast('Weekly notification preference saved.');
      } catch (err) { toast(err.message, true); }
    });
    $('set-weekly-email').addEventListener('change', async () => {
      try {
        const res = await api('/api/me', { method: 'PATCH', body: { email_reports_enabled: $('set-weekly-email').checked } });
        state.user = res.user;
        toast('Email report preference saved.');
      } catch (err) { toast(err.message, true); }
    });
    $('settings-reports-btn').addEventListener('click', openReportsModal);
    $('settings-restart-tour-btn').addEventListener('click', () => {
      getTourInstance().openWelcome();
    });

    // Notifications bell
    $('notif-toggle').addEventListener('click', (e) => {
      e.stopPropagation();
      const panel = $('notif-panel');
      const willOpen = panel.classList.contains('hidden');
      panel.classList.toggle('hidden', !willOpen);
      if (willOpen) loadNotifications();
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.notif-wrap')) $('notif-panel').classList.add('hidden');
    });
    $('notif-read-all').addEventListener('click', async () => {
      await api('/api/notifications/read-all', { method: 'POST' });
      loadNotifications();
    });
    $('notif-open-reports').addEventListener('click', openReportsModal);
    $('notif-list').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-notif-id]');
      if (!btn) return;
      await api(`/api/notifications/${btn.dataset.notifId}/read`, { method: 'POST' });
      loadNotifications();
      const view = btn.dataset.notifView;
      $('notif-panel').classList.add('hidden');
      if (view === 'weekly_report') openReportsModal();
      else if (view && VIEW_TITLES[view]) switchView(view);
    });

    // Weekly reports modal
    $('reports-modal-close').addEventListener('click', () => $('reports-modal').close());
    $('generate-weekly-btn').addEventListener('click', async () => {
      try {
        const res = await api('/api/reports/weekly/generate', { method: 'POST' });
        toast(`Weekly report ready (Email: ${res.report.email_status.replace('_', ' ')}).`);
        loadNotifications();
        openReportsModal();
      } catch (err) { toast(err.message, true); }
    });
    $('reports-list').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-copy-report]');
      if (!btn) return;
      const pre = btn.closest('.sms-card')?.querySelector('.report-pre');
      if (!pre) return;
      try {
        await navigator.clipboard.writeText(pre.textContent);
        toast('Weekly report copied.');
      } catch {
        toast('Select the report text to copy it.', true);
      }
    });

    // Miss. Finora floating widget
    $('finora-fab').addEventListener('click', async () => {
      const panel = $('finora-panel');
      const willOpen = panel.classList.contains('hidden');
      panel.classList.toggle('hidden', !willOpen);
      if (willOpen) {
        await loadAssistant();
        $('finora-input').focus();
      }
    });
    $('finora-close').addEventListener('click', () => $('finora-panel').classList.add('hidden'));
    $('finora-clear').addEventListener('click', async () => {
      if (!window.confirm('Clear your chat history with Miss. Finora?')) return;
      await api('/api/assistant/messages', { method: 'DELETE' });
      renderAssistantMessages([]);
    });
    $('finora-form').addEventListener('submit', (e) => {
      e.preventDefault();
      sendToMissFinora($('finora-input').value);
    });
    $('finora-panel').addEventListener('click', (e) => {
      const promptBtn = e.target.closest('[data-mf-prompt]');
      if (promptBtn) {
        sendToMissFinora(promptBtn.dataset.mfPrompt);
        return;
      }
      const viewBtn = e.target.closest('[data-mf-view]');
      if (viewBtn) {
        switchView(viewBtn.dataset.mfView);
        $('finora-panel').classList.add('hidden');
        return;
      }
      const openBtn = e.target.closest('[data-mf-open]');
      if (openBtn && openBtn.dataset.mfOpen === 'weekly_report') {
        openReportsModal();
        return;
      }
      const prefillBtn = e.target.closest('[data-mf-prefill]');
      if (prefillBtn) {
        try {
          const pf = JSON.parse(prefillBtn.dataset.mfPrefill);
          resetTxForm();
          if (pf.tx_type) $('tx-type').value = pf.tx_type;
          syncTxTypeUI();
          if (pf.amount) $('tx-amount').value = pf.amount;
          if (pf.merchant) $('tx-merchant').value = pf.merchant;
          if (pf.tx_date) $('tx-date').value = pf.tx_date;
          $('finora-panel').classList.add('hidden');
          switchView('transactions');
          $('tx-amount').focus();
          toast('Prefilled — review account & category, then save.');
        } catch { /* ignore */ }
        return;
      }
      const uiBtn = e.target.closest('[data-mf-uicmd]');
      if (uiBtn) {
        try {
          const cmd = JSON.parse(uiBtn.dataset.mfUicmd);
          if (cmd.theme) applyTheme(cmd.theme);
          if (cmd.snow !== undefined) applySnow(cmd.snow);
          if (cmd.privacy !== undefined) applyPrivacy(cmd.privacy);
        } catch { /* ignore */ }
      }
    });
  }

  function debounce(fn, ms) {
    let t;
    return (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), ms);
    };
  }

  // ---------- Boot ----------
  async function init() {
    let storedTheme = 'dark';
    let storedSnow = true;
    try {
      storedTheme = localStorage.getItem(THEME_KEY) || 'dark';
      const rawSnow = localStorage.getItem(SNOW_KEY);
      if (rawSnow !== null) storedSnow = rawSnow === '1';
    } catch { /* ignore */ }
    applyTheme(storedTheme);
    applySnow(storedSnow);
    bindEvents();

    try {
      const me = await api('/api/me');
      state.user = me.user;
      await enterApp();
    } catch {
      $('auth-view').classList.remove('hidden');
      $('app-view').classList.add('hidden');
    }
  }

  init();
})();
