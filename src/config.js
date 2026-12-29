'use strict';

const path = require('node:path');
const { loadEnvFile, getDefaultEnvPath } = require('./env');

// Load .env from project root if present (keeps API keys & SMTP secrets out of code).
loadEnvFile(getDefaultEnvPath());

const ROOT_DIR = path.resolve(__dirname, '..');

const NODE_ENV = process.env.NODE_ENV || 'development';

const CONFIG = {
  PORT: Number.parseInt(process.env.PORT || '3000', 10),
  HOST: process.env.HOST || (NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1'),
  DB_PATH: process.env.FINORA_DB_PATH || path.join(ROOT_DIR, 'data', 'finora.db'),
  SESSION_COOKIE: 'finora_sid',
  SESSION_TTL_MS: 1000 * 60 * 60 * 24 * 7, // 7 days
  MAX_BODY_BYTES: 1024 * 1024, // 1 MB
  RATE_LIMIT_WINDOW_MS: 1000 * 60 * 15, // 15 min
  RATE_LIMIT_MAX_AUTH: 30,
  DEFAULT_CURRENCY: 'LKR',
  DEFAULT_TIMEZONE: 'Asia/Colombo',
  DEFAULT_COUNTRY: 'LK',
  NODE_ENV,
};

const SUPPORTED_CURRENCIES = [
  { code: 'LKR', symbol: 'Rs.', name: 'Sri Lankan Rupee' },
  { code: 'USD', symbol: '$', name: 'US Dollar' },
  { code: 'EUR', symbol: '€', name: 'Euro' },
  { code: 'GBP', symbol: '£', name: 'British Pound' },
  { code: 'AUD', symbol: 'A$', name: 'Australian Dollar' },
  { code: 'INR', symbol: '₹', name: 'Indian Rupee' },
  { code: 'SGD', symbol: 'S$', name: 'Singapore Dollar' },
  { code: 'AED', symbol: 'AED', name: 'UAE Dirham' },
];

const CURRENCY_CODES = new Set(SUPPORTED_CURRENCIES.map((c) => c.code));

const ACCOUNT_TYPES = [
  { value: 'savings', label: 'Savings Account', isLiability: false, group: 'bank' },
  { value: 'current', label: 'Current Account', isLiability: false, group: 'bank' },
  { value: 'salary', label: 'Salary Account', isLiability: false, group: 'bank' },
  { value: 'fixed_deposit', label: 'Fixed Deposit', isLiability: false, group: 'savings' },
  { value: 'foreign_currency', label: 'Foreign Currency Account', isLiability: false, group: 'bank' },
  { value: 'digital_wallet', label: 'Digital Wallet', isLiability: false, group: 'bank' },
  { value: 'cash', label: 'Cash Wallet', isLiability: false, group: 'cash' },
  { value: 'credit_card', label: 'Credit Card', isLiability: true, group: 'liability' },
  { value: 'loan', label: 'Loan / Debt', isLiability: true, group: 'liability' },
  { value: 'other', label: 'Other Account', isLiability: false, group: 'other' },
];

const ACCOUNT_TYPE_MAP = new Map(ACCOUNT_TYPES.map((t) => [t.value, t]));

const SRI_LANKAN_BANKS = [
  'Bank of Ceylon (BOC)',
  "People's Bank",
  'Commercial Bank',
  'Hatton National Bank (HNB)',
  'Sampath Bank',
  'National Savings Bank (NSB)',
  'Seylan Bank',
  'NDB Bank',
  'DFCC Bank',
  'Nations Trust Bank',
  'HSBC Sri Lanka',
  'Standard Chartered',
  'Union Bank',
  'Cargills Bank',
  'Amana Bank',
  'FriMi',
  'Dialog Finance (Genie)',
  'Cash / Hand',
  'Other',
];

const DEFAULT_CATEGORIES = [
  // Income
  { name: 'Salary', kind: 'income', group: 'Income', icon: '💼' },
  { name: 'Freelancing', kind: 'income', group: 'Income', icon: '🧑‍💻' },
  { name: 'Business Income', kind: 'income', group: 'Income', icon: '🏢' },
  { name: 'Rental Income', kind: 'income', group: 'Income', icon: '🏠' },
  { name: 'Interest Income', kind: 'income', group: 'Income', icon: '🏦' },
  { name: 'Dividends', kind: 'income', group: 'Income', icon: '📈' },
  { name: 'Capital Gains', kind: 'income', group: 'Income', icon: '💰' },
  { name: 'Gifts', kind: 'income', group: 'Income', icon: '🎁' },
  { name: 'Refunds', kind: 'income', group: 'Income', icon: '↩️' },
  { name: 'Other Income', kind: 'income', group: 'Income', icon: '➕' },
  // Expense - Housing
  { name: 'Rent', kind: 'expense', group: 'Housing', icon: '🏠' },
  { name: 'Mortgage', kind: 'expense', group: 'Housing', icon: '🏦' },
  { name: 'Maintenance', kind: 'expense', group: 'Housing', icon: '🛠️' },
  // Expense - Food
  { name: 'Groceries', kind: 'expense', group: 'Food', icon: '🛒' },
  { name: 'Restaurants', kind: 'expense', group: 'Food', icon: '🍽️' },
  { name: 'Takeaway', kind: 'expense', group: 'Food', icon: '🥡' },
  { name: 'Coffee & Snacks', kind: 'expense', group: 'Food', icon: '☕' },
  // Expense - Transport
  { name: 'Fuel', kind: 'expense', group: 'Transport', icon: '⛽' },
  { name: 'PickMe / Uber', kind: 'expense', group: 'Transport', icon: '🚕' },
  { name: 'Public Transport', kind: 'expense', group: 'Transport', icon: '🚌' },
  { name: 'Vehicle Maintenance', kind: 'expense', group: 'Transport', icon: '🔧' },
  // Expense - Utilities
  { name: 'Electricity', kind: 'expense', group: 'Utilities', icon: '⚡' },
  { name: 'Water', kind: 'expense', group: 'Utilities', icon: '💧' },
  { name: 'Internet', kind: 'expense', group: 'Utilities', icon: '📶' },
  { name: 'Mobile Bills', kind: 'expense', group: 'Utilities', icon: '📱' },
  { name: 'Gas', kind: 'expense', group: 'Utilities', icon: '🔥' },
  // Expense - Healthcare
  { name: 'Hospital', kind: 'expense', group: 'Healthcare', icon: '🏥' },
  { name: 'Pharmacy', kind: 'expense', group: 'Healthcare', icon: '💊' },
  { name: 'Medical Consultations', kind: 'expense', group: 'Healthcare', icon: '🩺' },
  // Expense - Shopping
  { name: 'Clothing', kind: 'expense', group: 'Shopping', icon: '👕' },
  { name: 'Electronics', kind: 'expense', group: 'Shopping', icon: '💻' },
  { name: 'Household Items', kind: 'expense', group: 'Shopping', icon: '🧴' },
  { name: 'Personal Care', kind: 'expense', group: 'Shopping', icon: '🪥' },
  // Expense - Education
  { name: 'Education & Courses', kind: 'expense', group: 'Education', icon: '🎓' },
  { name: 'Books', kind: 'expense', group: 'Education', icon: '📚' },
  // Expense - Entertainment
  { name: 'Movies & Events', kind: 'expense', group: 'Entertainment', icon: '🎬' },
  { name: 'Subscriptions', kind: 'expense', group: 'Entertainment', icon: '📺' },
  // Expense - Financial
  { name: 'Loan Repayments', kind: 'expense', group: 'Financial', icon: '💳' },
  { name: 'Bank Charges', kind: 'expense', group: 'Financial', icon: '🧾' },
  { name: 'Insurance', kind: 'expense', group: 'Financial', icon: '🛡️' },
  // Expense - Personal
  { name: 'Travel', kind: 'expense', group: 'Personal', icon: '✈️' },
  { name: 'Gifts & Donations', kind: 'expense', group: 'Personal', icon: '🎗️' },
  { name: 'Miscellaneous', kind: 'expense', group: 'Personal', icon: '📦' },
];

const DEFAULT_MERCHANT_KEYWORDS = [
  { keyword: 'pickme', category: 'PickMe / Uber' },
  { keyword: 'uber', category: 'PickMe / Uber' },
  { keyword: 'keells', category: 'Groceries' },
  { keyword: 'cargills', category: 'Groceries' },
  { keyword: 'arpico', category: 'Groceries' },
  { keyword: 'laugfs', category: 'Groceries' },
  { keyword: 'glomark', category: 'Groceries' },
  { keyword: 'spar', category: 'Groceries' },
  { keyword: 'dialog', category: 'Mobile Bills' },
  { keyword: 'mobitel', category: 'Mobile Bills' },
  { keyword: 'hutch', category: 'Mobile Bills' },
  { keyword: 'airtel', category: 'Mobile Bills' },
  { keyword: 'slt', category: 'Internet' },
  { keyword: 'netflix', category: 'Subscriptions' },
  { keyword: 'spotify', category: 'Subscriptions' },
  { keyword: 'youtube', category: 'Subscriptions' },
  { keyword: 'hospital', category: 'Hospital' },
  { keyword: 'asiri', category: 'Hospital' },
  { keyword: 'nawaloka', category: 'Hospital' },
  { keyword: 'durdans', category: 'Hospital' },
  { keyword: 'pharmacy', category: 'Pharmacy' },
  { keyword: 'union chemists', category: 'Pharmacy' },
  { keyword: 'ceb', category: 'Electricity' },
  { keyword: 'leco', category: 'Electricity' },
  { keyword: 'electricity', category: 'Electricity' },
  { keyword: 'water board', category: 'Water' },
  { keyword: 'nwsdb', category: 'Water' },
  { keyword: 'ceypetco', category: 'Fuel' },
  { keyword: 'ioc', category: 'Fuel' },
  { keyword: 'sinopec', category: 'Fuel' },
];

module.exports = {
  ROOT_DIR,
  CONFIG,
  SUPPORTED_CURRENCIES,
  CURRENCY_CODES,
  ACCOUNT_TYPES,
  ACCOUNT_TYPE_MAP,
  SRI_LANKAN_BANKS,
  DEFAULT_CATEGORIES,
  DEFAULT_MERCHANT_KEYWORDS,
};
