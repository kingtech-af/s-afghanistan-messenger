'use strict';
/**
 * S+ v2.23 — free social login (Google + Facebook), server-side OAuth 2.0
 * authorization-code flow. No SDKs, no cost: the app opens
 *   GET /auth/google/start  (or /auth/facebook/start)
 * in the phone browser, the provider redirects back to
 *   GET /auth/<provider>/callback
 * and the server finally redirects to the app deep link
 *   splus://auth?code=<one-time code>
 * The app exchanges that code once via POST /api/auth/exchange for a
 * normal S+ session token. Provider secrets never leave the server.
 *
 * Setup (free, one time — see SOCIAL-LOGIN-FA.md):
 *   Google:   GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET
 *             (Google Cloud Console > APIs & Services > Credentials >
 *              OAuth client ID, type "Web application"; authorized redirect
 *              URI: <PUBLIC_BASE_URL>/auth/google/callback)
 *   Facebook: FACEBOOK_APP_ID + FACEBOOK_APP_SECRET
 *             (developers.facebook.com > Create App > Facebook Login;
 *              Valid OAuth Redirect URI:
 *              <PUBLIC_BASE_URL>/auth/facebook/callback)
 *   PUBLIC_BASE_URL defaults to the live Render URL.
 * Without the env vars the provider reports "not configured" honestly
 * (auth-options googleLogin/facebookLogin = false) and email login is
 * completely unaffected.
 */
const crypto = require('node:crypto');

const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL ||
  'https://s-afghanistan-messenger.onrender.com').replace(/\/+$/, '');

const PROVIDERS = {
  google: {
    clientId: process.env.GOOGLE_CLIENT_ID || '',
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
    authUrl: process.env.GOOGLE_AUTH_URL ||
      'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: process.env.GOOGLE_TOKEN_URL ||
      'https://oauth2.googleapis.com/token',
    userinfoUrl: process.env.GOOGLE_USERINFO_URL ||
      'https://openidconnect.googleapis.com/v1/userinfo',
    scope: 'openid email profile',
  },
  facebook: {
    clientId: process.env.FACEBOOK_APP_ID || '',
    clientSecret: process.env.FACEBOOK_APP_SECRET || '',
    authUrl: process.env.FACEBOOK_AUTH_URL ||
      'https://www.facebook.com/v21.0/dialog/oauth',
    tokenUrl: process.env.FACEBOOK_TOKEN_URL ||
      'https://graph.facebook.com/v21.0/oauth/access_token',
    userinfoUrl: process.env.FACEBOOK_USERINFO_URL ||
      'https://graph.facebook.com/v21.0/me?fields=id,name,email',
    scope: 'public_profile,email',
  },
};

const configured = (name) =>
  Boolean(PROVIDERS[name] && PROVIDERS[name].clientId &&
    PROVIDERS[name].clientSecret);

const redirectUri = (name) => `${PUBLIC_BASE_URL}/auth/${name}/callback`;

/* Signed, expiring state (CSRF protection without server storage, so it
 * survives Render free-tier restarts between start and callback). */
const STATE_SECRET = process.env.OAUTH_STATE_SECRET ||
  PROVIDERS.google.clientSecret || PROVIDERS.facebook.clientSecret ||
  'splus-oauth-state';
const b64url = (buf) => Buffer.from(buf).toString('base64url');
function makeState(provider) {
  const payload = b64url(JSON.stringify({
    p: provider, exp: Date.now() + 10 * 60 * 1000,
    n: crypto.randomBytes(12).toString('base64url'),
  }));
  const sig = crypto.createHmac('sha256', STATE_SECRET)
    .update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
function checkState(provider, state) {
  if (typeof state !== 'string') return false;
  const [payload, sig] = state.split('.');
  if (!payload || !sig) return false;
  const expected = crypto.createHmac('sha256', STATE_SECRET)
    .update(payload).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return data.p === provider && data.exp > Date.now();
  } catch { return false; }
}

function authorizeUrl(provider) {
  const c = PROVIDERS[provider];
  const q = new URLSearchParams({
    client_id: c.clientId,
    redirect_uri: redirectUri(provider),
    response_type: 'code',
    scope: c.scope,
    state: makeState(provider),
  });
  if (provider === 'google') {
    q.set('access_type', 'online');
    q.set('prompt', 'select_account');
  }
  return `${c.authUrl}?${q.toString()}`;
}

async function fetchJson(url, options) {
  const res = await fetch(url, options);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON error body */ }
  if (!res.ok) {
    const detail = (json && (json.error_description ||
      (json.error && json.error.message) || json.error)) || text.slice(0, 200);
    throw new Error(`provider HTTP ${res.status}: ${detail}`);
  }
  return json;
}

/* Exchange the authorization code and fetch the profile.
 * Returns { providerId, email|null, emailVerified, displayName }. */
async function fetchProfile(provider, code) {
  const c = PROVIDERS[provider];
  let accessToken;
  if (provider === 'google') {
    const tok = await fetchJson(c.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code, client_id: c.clientId, client_secret: c.clientSecret,
        redirect_uri: redirectUri(provider), grant_type: 'authorization_code',
      }).toString(),
    });
    accessToken = tok.access_token;
  } else {
    const q = new URLSearchParams({
      client_id: c.clientId, client_secret: c.clientSecret,
      redirect_uri: redirectUri(provider), code,
    });
    const tok = await fetchJson(`${c.tokenUrl}?${q.toString()}`);
    accessToken = tok.access_token;
  }
  if (!accessToken) throw new Error('provider returned no access token');
  const profile = await fetchJson(c.userinfoUrl, {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  const providerId = String(profile.sub || profile.id || '');
  if (!providerId) throw new Error('provider profile has no id');
  const email = typeof profile.email === 'string' &&
    profile.email.includes('@')
    ? profile.email.trim().toLowerCase() : null;
  return {
    providerId,
    email,
    // Google states it explicitly; Facebook only returns confirmed emails.
    emailVerified: provider === 'google'
      ? profile.email_verified === true : Boolean(email),
    displayName: typeof profile.name === 'string'
      ? profile.name.trim().slice(0, 64) : '',
  };
}

module.exports = { PROVIDERS, configured, authorizeUrl, checkState, fetchProfile, redirectUri, PUBLIC_BASE_URL };
