'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Minimal zero-dependency .env loader (never overwrites already-set env vars).
 * Keeps API keys & SMTP secrets strictly server-side.
 */
function loadEnvFile(envPath) {
  if (!envPath || !fs.existsSync(envPath)) return false;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Z0-9_]+$/i.test(key)) continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
  return true;
}

function getDefaultEnvPath() {
  return path.resolve(__dirname, '..', '.env');
}

module.exports = { loadEnvFile, getDefaultEnvPath };
