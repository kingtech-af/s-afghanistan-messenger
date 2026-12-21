'use strict';
/**
 * S+ — SMS verification codes (phone signup), zero dependencies.
 *
 * Providers (env), first match wins:
 *  - Twilio:  TWILIO_ACCOUNT_SID + TWILIO_AUTH_TOKEN + TWILIO_FROM
 *             (TWILIO_FROM = a Twilio number like +1..., or a Messaging
 *             Service SID starting with MG). Paid: trial credit exists but
 *             trial accounts can only SMS verified numbers; real use needs
 *             a paid account + a purchased sender number.
 *  - Vonage:  VONAGE_API_KEY + VONAGE_API_SECRET + VONAGE_FROM
 *             (paid per message; trial credit for testing).
 *  - Webhook: SMS_WEBHOOK_URL (+ optional SMS_WEBHOOK_TOKEN bearer) —
 *             POST {to, code, text} as JSON to any gateway/relay you run.
 * SMS_VERIFICATION=off force-disables even if a provider is set.
 * Without a provider, phone signup is refused with a clear error —
 * the server never pretends a code was sent.
 */
function smsConfig(env = process.env) {
  const forcedOff = String(env.SMS_VERIFICATION || '').toLowerCase() === 'off';
  let provider = null;
  if (env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM) provider = 'twilio';
  else if (env.VONAGE_API_KEY && env.VONAGE_API_SECRET && env.VONAGE_FROM) provider = 'vonage';
  else if (env.SMS_WEBHOOK_URL) provider = 'webhook';
  return {
    provider,
    enabled: Boolean(provider) && !forcedOff,
    twilioSid: env.TWILIO_ACCOUNT_SID || '',
    twilioToken: env.TWILIO_AUTH_TOKEN || '',
    twilioFrom: env.TWILIO_FROM || '',
    twilioApiUrl: env.TWILIO_API_URL || '', // tests only: override API base
    vonageKey: env.VONAGE_API_KEY || '',
    vonageSecret: env.VONAGE_API_SECRET || '',
    vonageFrom: env.VONAGE_FROM || '',
    vonageApiUrl: env.VONAGE_API_URL || '', // tests only
    webhookUrl: env.SMS_WEBHOOK_URL || '',
    webhookToken: env.SMS_WEBHOOK_TOKEN || '',
  };
}

function smsText(code, ttlMinutes) {
  return `S+ code: ${code} (valid ${ttlMinutes} min). Do not share it.`;
}

async function sendViaTwilio(cfg, to, text, fetchImpl) {
  const base = cfg.twilioApiUrl ||
    `https://api.twilio.com/2010-04-01/Accounts/${cfg.twilioSid}`;
  const form = new URLSearchParams({ To: to, Body: text });
  if (cfg.twilioFrom.startsWith('MG')) form.set('MessagingServiceSid', cfg.twilioFrom);
  else form.set('From', cfg.twilioFrom);
  const res = await fetchImpl(`${base}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' +
        Buffer.from(`${cfg.twilioSid}:${cfg.twilioToken}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Twilio SMS failed: HTTP ${res.status}`);
}

async function sendViaVonage(cfg, to, text, fetchImpl) {
  const res = await fetchImpl(cfg.vonageApiUrl || 'https://rest.nexmo.com/sms/json', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key: cfg.vonageKey,
      api_secret: cfg.vonageSecret,
      from: cfg.vonageFrom,
      to: to.replace(/^\+/, ''),
      text,
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Vonage SMS failed: HTTP ${res.status}`);
  const json = await res.json().catch(() => null);
  const msg = json && json.messages && json.messages[0];
  if (msg && String(msg.status) !== '0') {
    throw new Error(`Vonage SMS failed: ${msg['error-text'] || msg.status}`);
  }
}

async function sendViaWebhook(cfg, to, code, text, fetchImpl) {
  const res = await fetchImpl(cfg.webhookUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(cfg.webhookToken
        ? { Authorization: `Bearer ${cfg.webhookToken}` } : {}),
    },
    body: JSON.stringify({ to, code, text }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`SMS webhook failed: HTTP ${res.status}`);
}

/** Send a verification SMS. Rejects on provider failure. */
async function sendVerificationSms(to, code, ttlMinutes, opts = {}) {
  const cfg = opts.config || smsConfig();
  const fetchImpl = opts.fetchImpl || fetch;
  const text = smsText(code, ttlMinutes);
  if (cfg.provider === 'twilio') await sendViaTwilio(cfg, to, text, fetchImpl);
  else if (cfg.provider === 'vonage') await sendViaVonage(cfg, to, text, fetchImpl);
  else if (cfg.provider === 'webhook') await sendViaWebhook(cfg, to, code, text, fetchImpl);
  else throw new Error('no SMS provider configured');
}

module.exports = { smsConfig, sendVerificationSms, smsText };
