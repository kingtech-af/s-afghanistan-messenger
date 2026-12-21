'use strict';
/**
 * Verification-email sending, zero npm dependencies.
 *
 * Providers (first configured wins):
 *  1. Resend HTTPS API — set RESEND_API_KEY (+ EMAIL_FROM).
 *     Free tier (Dec 2026): 3,000 emails/month, max 100/day.
 *     Without a verified domain, Resend only delivers from
 *     onboarding@resend.dev to the account owner's own address, so a
 *     public launch needs a verified sending domain (see README).
 *  2. SMTP — set SMTP_HOST + SMTP_USER + SMTP_PASS (+ SMTP_PORT,
 *     EMAIL_FROM). Works with a Gmail App Password (smtp.gmail.com,
 *     port 465 implicit TLS or 587 STARTTLS; ~500 recipients/day on a
 *     free Gmail account). Hand-rolled minimal SMTP client over
 *     node:tls / node:net — AUTH LOGIN only, one recipient, plain text.
 *
 * If neither provider is configured, email verification is DISABLED and
 * registration behaves exactly as before (immediate token), so deploying
 * this code before setting up a provider never breaks signup.
 * EMAIL_VERIFICATION=off force-disables even if a provider is set.
 */
const net = require('node:net');
const tls = require('node:tls');

const cleanEnv = (v) => String(v || '').trim().replace(/^["']|["']$/g, '').trim();
function emailConfig(env = process.env) {
  const resendKey = cleanEnv(env.RESEND_API_KEY);
  const smtpHost = cleanEnv(env.SMTP_HOST);
  const smtpUser = cleanEnv(env.SMTP_USER);
  const smtpPass = cleanEnv(env.SMTP_PASS);
  const from = cleanEnv(env.EMAIL_FROM);
  let provider = null;
  if (resendKey) provider = 'resend';
  else if (smtpHost && smtpUser && smtpPass) provider = 'smtp';
  const forcedOff = /^(off|0|false|no)$/i.test((env.EMAIL_VERIFICATION || '').trim());
  return {
    provider,
    enabled: Boolean(provider) && !forcedOff,
    resendKey,
    resendUrl: (env.RESEND_API_URL || 'https://api.resend.com/emails').trim(),
    smtpHost,
    smtpPort: parseInt(env.SMTP_PORT || '465', 10) || 465,
    smtpUser,
    smtpPass,
    from: from || (provider === 'smtp' ? smtpUser : 'S+ <onboarding@resend.dev>'),
  };
}

function verificationMessage(code, ttlMinutes) {
  return {
    subject: `S+ — کد تأیید ایمیل: ${code}`,
    text:
      `سلام!\n\nکد تأیید ایمیل شما در برنامه S+:\n\n${code}\n\n` +
      `این کد تا ${ttlMinutes} دقیقه معتبر است. اگر شما حساب نساخته‌اید، این ایمیل را نادیده بگیرید و کد را به هیچ‌کس ندهید.\n\n` +
      `Your S+ email verification code is ${code} (valid for ${ttlMinutes} minutes). ` +
      `If you did not create an account, ignore this email and never share the code.`,
  };
}

async function sendViaResend(cfg, to, code, ttlMinutes, fetchImpl) {
  const msg = verificationMessage(code, ttlMinutes);
  const doFetch = fetchImpl || globalThis.fetch;
  const res = await doFetch(cfg.resendUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.resendKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ from: cfg.from, to: [to], subject: msg.subject, text: msg.text }),
    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout
      ? AbortSignal.timeout(15000)
      : undefined,
  });
  if (!res.ok) {
    // Never include the code or API key in errors/logs.
    throw new Error(`Resend send failed: HTTP ${res.status}`);
  }
}

/* Minimal SMTP client: greeting, EHLO, optional STARTTLS, AUTH LOGIN,
 * MAIL FROM / RCPT TO / DATA. Enough for Gmail and standard providers. */
function smtpSend(cfg, to, code, ttlMinutes) {
  const msg = verificationMessage(code, ttlMinutes);
  const fromAddr = (/<([^>]+)>/.exec(cfg.from) || [])[1] || cfg.smtpUser;
  const implicitTls = cfg.smtpPort === 465;
  const subjectB64 = Buffer.from(msg.subject, 'utf8').toString('base64');
  const bodyB64 = Buffer.from(msg.text.replace(/\n/g, '\r\n'), 'utf8').toString('base64')
    .replace(/(.{76})/g, '$1\r\n');
  const data =
    `From: ${cfg.from}\r\nTo: ${to}\r\nDate: ${new Date().toUTCString()}\r\n` +
    `Message-ID: <${Date.now()}.${Math.random().toString(36).slice(2)}@s-plus>\r\n` +
    `Subject: =?UTF-8?B?${subjectB64}?=\r\n` +
    'MIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n' +
    `Content-Transfer-Encoding: base64\r\n\r\n${bodyB64}\r\n.\r\n`;

  return new Promise((resolve, reject) => {
    let socket;
    let buffer = '';
    let step = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* ignore */ }
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const send = (line) => socket.write(line + '\r\n');
    // Steps expect these reply-code prefixes, in order.
    const steps = [
      { expect: '220', act: () => send(`EHLO s-plus`) },
      { expect: '250', act: () => { // EHLO reply (may be multiline; handled below)
          if (!implicitTls) send('STARTTLS');
          else send('AUTH LOGIN');
        } },
      ...(implicitTls ? [] : [
        { expect: '220', act: () => { // upgrade socket to TLS, then EHLO again
            socket.removeAllListeners('data');
            const plain = socket;
            socket = tls.connect({ socket: plain, servername: cfg.smtpHost }, () => {
              socket.on('data', onData);
              send('EHLO s-plus');
            });
            socket.on('error', fail);
          } },
        { expect: '250', act: () => send('AUTH LOGIN') },
      ]),
      { expect: '334', act: () => send(Buffer.from(cfg.smtpUser).toString('base64')) },
      { expect: '334', act: () => send(Buffer.from(cfg.smtpPass).toString('base64')) },
      { expect: '235', act: () => send(`MAIL FROM:<${fromAddr}>`) },
      { expect: '250', act: () => send(`RCPT TO:<${to}>`) },
      { expect: '250', act: () => send('DATA') },
      { expect: '354', act: () => socket.write(data) },
      { expect: '250', act: () => send('QUIT') },
      { expect: '221', act: () => {
          settled = true;
          try { socket.end(); } catch { /* ignore */ }
          resolve();
        } },
    ];
    function onData(chunk) {
      buffer += chunk.toString('utf8');
      let idx;
      while ((idx = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        // Multiline replies: "250-..." continues, "250 ..." ends.
        if (/^\d{3}-/.test(line)) continue;
        const current = steps[step];
        if (!current) return;
        if (!line.startsWith(current.expect)) {
          return fail(new Error(`SMTP error at step ${step}: ${line.slice(0, 120)}`));
        }
        step += 1;
        try { current.act(); } catch (err) { return fail(err); }
        if (settled) return;
      }
    }
    socket = implicitTls
      ? tls.connect(cfg.smtpPort, cfg.smtpHost, { servername: cfg.smtpHost })
      : net.connect(cfg.smtpPort, cfg.smtpHost);
    socket.setTimeout(15000, () => fail(new Error('SMTP timeout')));
    socket.on('error', fail);
    socket.on('data', onData);
  });
}

/**
 * Send a verification code. Resolves true if sent, false if verification
 * is disabled (no provider). Rejects on provider failure — caller decides
 * how to surface it (account exists; user can resend).
 */
async function sendVerificationEmail(to, code, ttlMinutes, opts = {}) {
  const cfg = opts.config || emailConfig(opts.env);
  if (!cfg.enabled) return false;
  if (cfg.provider === 'resend') await sendViaResend(cfg, to, code, ttlMinutes, opts.fetchImpl);
  else {
    try { await smtpSend(cfg, to, code, ttlMinutes); }
    catch (err) {
      // Brevo/Gmail also accept implicit TLS on 465; if 587 STARTTLS is
      // blocked/rejected by the host, retry once on 465 before giving up.
      if (cfg.smtpPort === 587) {
        console.error(`[email] SMTP 587 failed (${err.message}); retrying 465`);
        await smtpSend({ ...cfg, smtpPort: 465 }, to, code, ttlMinutes);
      } else throw err;
    }
  }
  return true;
}

module.exports = { emailConfig, sendVerificationEmail, verificationMessage };
