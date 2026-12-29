'use strict';

const net = require('node:net');
const tls = require('node:tls');

/**
 * Minimal zero-dependency SMTP client for weekly report emails.
 * Configure via environment variables:
 *   SMTP_HOST, SMTP_PORT (default 587), SMTP_SECURE ('1' for 465 SSL),
 *   SMTP_USER, SMTP_PASS, SMTP_FROM
 *
 * Never fakes delivery: if not configured, returns { status: 'not_configured', note }.
 */
function getSmtpConfig() {
  const host = (process.env.SMTP_HOST || '').trim();
  const port = Number.parseInt(process.env.SMTP_PORT || '587', 10);
  const secure = process.env.SMTP_SECURE === '1' || port === 465;
  const user = (process.env.SMTP_USER || '').trim();
  const pass = process.env.SMTP_PASS || '';
  const from = (process.env.SMTP_FROM || user || '').trim();
  const configured = Boolean(host && from && (!user || pass));
  return { host, port, secure, user, pass, from, configured };
}

function dotStuff(str) {
  return String(str).replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
}

function encodeHeader(str) {
  return String(str).replace(/[\r\n]+/g, ' ').trim();
}

function readReply(socket, bufferState) {
  return new Promise((resolve, reject) => {
    const check = () => {
      const lines = bufferState.buf.split('\r\n');
      for (let i = 0; i < lines.length - 1; i += 1) {
        const line = lines[i];
        // Final line of SMTP reply has space after 3-digit status code
        if (/^\d{3} /.test(line)) {
          const reply = lines.slice(0, i + 1).join('\r\n');
          bufferState.buf = lines.slice(i + 1).join('\r\n');
          socket.removeListener('data', onData);
          socket.removeListener('error', onErr);
          const code = Number(line.slice(0, 3));
          resolve({ code, reply });
          return true;
        }
      }
      return false;
    };
    const onData = (chunk) => {
      bufferState.buf += chunk.toString('utf8');
      check();
    };
    const onErr = (err) => {
      socket.removeListener('data', onData);
      reject(err);
    };
    if (!check()) {
      socket.on('data', onData);
      socket.once('error', onErr);
    }
  });
}

async function sendEmail({ to, subject, text, html = null }) {
  const cfg = getSmtpConfig();
  if (!cfg.configured) {
    return {
      status: 'not_configured',
      note: 'Email SMTP is not configured on this server (set SMTP_HOST, SMTP_USER, SMTP_PASS, SMTP_FROM). Saved in-app notification instead.',
    };
  }

  let socket = null;
  try {
    socket = await new Promise((resolve, reject) => {
      const opts = { host: cfg.host, port: cfg.port };
      const s = cfg.secure ? tls.connect(opts, () => resolve(s)) : net.connect(opts, () => resolve(s));
      s.setTimeout(12000, () => {
        s.destroy(new Error('SMTP connection timed out.'));
      });
      s.once('error', reject);
    });

    const state = { buf: '' };
    const expect = async (cmd, okCodes) => {
      if (cmd !== null) socket.write(`${cmd}\r\n`);
      const res = await readReply(socket, state);
      if (!okCodes.includes(res.code)) {
        throw new Error(`SMTP error (${res.code}): ${res.reply}`);
      }
      return res;
    };

    await expect(null, [220]);
    await expect('EHLO finora.local', [250]);

    if (cfg.user && cfg.pass) {
      await expect('AUTH LOGIN', [334]);
      await expect(Buffer.from(cfg.user).toString('base64'), [334]);
      await expect(Buffer.from(cfg.pass).toString('base64'), [235]);
    }

    await expect(`MAIL FROM:<${cfg.from}>`, [250]);
    await expect(`RCPT TO:<${to}>`, [250, 251]);
    await expect('DATA', [354]);

    const boundary = `finora-${Date.now()}`;
    const safeTo = encodeHeader(to);
    const safeFrom = encodeHeader(cfg.from);
    const safeSubj = encodeHeader(subject);
    const msgLines = [
      `From: "Miss. Finora" <${safeFrom}>`,
      `To: <${safeTo}>`,
      `Subject: ${safeSubj}`,
      `Date: ${new Date().toUTCString()}`,
      'MIME-Version: 1.0',
    ];

    if (html) {
      msgLines.push(`Content-Type: multipart/alternative; boundary="${boundary}"`, '');
      msgLines.push(`--${boundary}`, 'Content-Type: text/plain; charset="utf-8"', '', dotStuff(text), '');
      msgLines.push(`--${boundary}`, 'Content-Type: text/html; charset="utf-8"', '', dotStuff(html), '');
      msgLines.push(`--${boundary}--`);
    } else {
      msgLines.push('Content-Type: text/plain; charset="utf-8"', '', dotStuff(text));
    }

    socket.write(`${msgLines.join('\r\n')}\r\n.\r\n`);
    await expect(null, [250]);
    try { await expect('QUIT', [221]); } catch { /* ignore */ }
    socket.end();

    return { status: 'sent', note: `Sent to ${to} via ${cfg.host}.` };
  } catch (err) {
    if (socket) socket.destroy();
    return { status: 'failed', note: err.message || 'SMTP send failed.' };
  }
}

module.exports = {
  getSmtpConfig,
  sendEmail,
};
