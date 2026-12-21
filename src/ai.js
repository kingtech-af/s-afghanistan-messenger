'use strict';
/**
 * Arabzada AI provider chain (zero dependencies).
 *
 * Why this exists: the original keyless Pollinations GET route broke
 * provider-side (2026-12-21: every real generation returned HTTP 400
 * "Invalid model or alias: openai/gpt-6-luna:classic", so Arabzada always
 * answered "not answering right now"). No single free keyless endpoint is
 * reliable, so we try several genuinely free, no-card, no-key
 * OpenAI-compatible providers in order, with per-attempt timeouts, a total
 * time budget, short circuit breakers after rate limits, and a small
 * exact-match cache. Real model answers only — never canned text.
 *
 * Order:
 *  1. Keyed provider if AI_API_KEY is set (e.g. free Groq key; AI_BASE_URL
 *     / AI_MODEL override). Retried once on transient failure.
 *  2. Kilo Gateway free models (api.kilo.ai, no key): several :free models.
 *  3. OVHcloud AI Endpoints anonymous tier (rate-limited shared pool).
 *  4. LLM7 anonymous tier (Bearer unused, model "turbo").
 *  5. Pollinations Classic POST /openai (last resort; 1 reply/45s/IP).
 *
 * Env overrides: AI_KILO_MODELS / AI_OVH_MODELS (comma-separated),
 * AI_TIMEOUT_MS (per attempt, default 25000), AI_BUDGET_MS (total,
 * default 80000), AI_CACHE_TTL_MS (default 600000).
 */
const crypto = require('node:crypto');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const splitEnv = (v, fallback) => {
  const list = String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
  return list.length ? list : fallback;
};

function providerList(env = process.env) {
  const list = [];
  if (env.AI_API_KEY) {
    list.push({
      name: 'keyed',
      url: (env.AI_BASE_URL || 'https://api.groq.com/openai/v1')
        .replace(/\/$/, '') + '/chat/completions',
      model: env.AI_MODEL || 'llama-3.3-70b-versatile',
      headers: { Authorization: `Bearer ${env.AI_API_KEY}` },
      retries: 1,
    });
  }
  // Strongest free models first (live-tested 2026-12-21 for fa/ps/ar/en
  // quality + speed): Solar Mini 4.5 (34B MoE, fast, good Persian/Arabic),
  // Kilo auto-free router, INTELLECT-4, OpenRouter free router; small
  // models only as last-resort fallbacks.
  for (const model of splitEnv(env.AI_KILO_MODELS, [
    'upstage/solar-mini-4-5-free',
    'kilo-auto/free',
  ])) {
    list.push({
      name: 'kilo-free',
      url: 'https://api.kilo.ai/api/gateway/v1/chat/completions',
      model, headers: {}, retries: 0,
    });
  }
  for (const model of splitEnv(env.AI_OVH_MODELS,
    ['DeepSeek-V4.1-Flash-1017', 'Qwen3.8-27B', 'Meta-Llama-3_3-70B-Instruct', 'gpt-oss-20b'])) {
    list.push({
      name: 'ovh-free',
      url: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions',
      model, headers: {}, retries: 0,
    });
  }
  for (const model of splitEnv(env.AI_KILO_MODELS_2, [
    'prime-intellect/intellect-4:free',
    'openrouter/free',
    'recursive/flint-v1.1:free',
  ])) {
    list.push({
      name: 'kilo-free-2',
      url: 'https://api.kilo.ai/api/gateway/v1/chat/completions',
      model, headers: {}, retries: 0,
    });
  }
  list.push({
    name: 'llm7-free',
    url: 'https://api.llm7.io/v1/chat/completions',
    model: 'turbo',
    headers: { Authorization: 'Bearer unused' },
    retries: 0,
  });
  list.push({
    name: 'pollinations-free',
    url: 'https://text.pollinations.ai/openai',
    model: 'openai',
    headers: {}, retries: 0,
    // Pollinations Classic rejects requests carrying a system role with a
    // broken-alias 400; fold the instructions into the first user turn.
    foldSystem: true,
  });
  return list;
}

/* Exact-match cache + per-provider circuit breaker (in-memory; a Render
 * restart simply clears both). */
const cache = new Map(); // key -> { reply, provider, at }
const breaker = new Map(); // provider name -> retry-after timestamp (ms)

function cacheKey({ system, history, message }) {
  return crypto.createHash('sha256')
    .update(JSON.stringify([system, history, message])).digest('hex');
}

class AiError extends Error {
  constructor(message, { status = 0, rateLimited = false } = {}) {
    super(message);
    this.status = status;
    this.rateLimited = rateLimited;
  }
}

async function attempt(provider, messages, timeoutMs, fetchImpl) {
  const msgs = provider.foldSystem
    ? messages.filter((m) => m.role !== 'system').map((m, i) => (i === 0
      ? { role: 'user', content:
          messages.find((s) => s.role === 'system')?.content +
          '\n\n' + m.content }
      : m))
    : messages;
  let res;
  try {
    res = await fetchImpl(provider.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json',
        'User-Agent': 'SPlus-Arabzada/1.0', ...provider.headers },
      body: JSON.stringify({
        model: provider.model,
        messages: msgs,
        // Reasoning models spend tokens thinking; 700 was not always
        // enough to reach visible content.
        max_tokens: 1600,
        temperature: 0.4,
        top_p: 0.9,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new AiError(`${provider.name} network: ${err.message}`);
  }
  if (!res.ok) {
    const rateLimited = res.status === 402 || res.status === 429;
    if (rateLimited) {
      const retryAfter = parseInt(res.headers?.get?.('retry-after') || '', 10);
      breaker.set(provider.name,
        Date.now() + (Number.isFinite(retryAfter)
          ? Math.min(retryAfter, 300) * 1000 : 60 * 1000));
    }
    throw new AiError(`${provider.name} HTTP ${res.status}`,
      { status: res.status, rateLimited });
  }
  let json;
  try { json = await res.json(); } catch {
    throw new AiError(`${provider.name} bad JSON`);
  }
  const content = json.choices?.[0]?.message?.content;
  const reply = typeof content === 'string' ? content.trim() : '';
  if (!reply) throw new AiError(`${provider.name} empty reply`);
  return reply;
}

/**
 * Ask the chain. Returns { reply, provider }.
 * Throws AiError with .rateLimited=true only when every provider that
 * could be tried was rate-limited/quota-exhausted.
 */
async function askAi({ system, history = [], message },
  { env = process.env, fetchImpl = fetch, now = Date.now } = {}) {
  const key = cacheKey({ system, history, message });
  const ttl = parseInt(env.AI_CACHE_TTL_MS || '600000', 10);
  const hit = cache.get(key);
  if (hit && now() - hit.at < ttl) {
    return { reply: hit.reply, provider: hit.provider, cached: true };
  }
  const messages = [{ role: 'system', content: system },
    ...history, { role: 'user', content: message }];
  const perAttempt = parseInt(env.AI_TIMEOUT_MS || '25000', 10);
  const deadline = now() + parseInt(env.AI_BUDGET_MS || '80000', 10);
  const failures = [];
  for (const provider of providerList(env)) {
    if ((breaker.get(provider.name) || 0) > now()) {
      failures.push(new AiError(`${provider.name} circuit open`,
        { rateLimited: true }));
      continue;
    }
    for (let i = 0; i <= provider.retries; i++) {
      const remaining = deadline - now();
      if (remaining <= 1000) break;
      try {
        const reply = await attempt(provider, messages,
          Math.min(perAttempt, remaining), fetchImpl);
        cache.set(key, { reply, provider: provider.name, at: now() });
        if (cache.size > 200) cache.delete(cache.keys().next().value);
        return { reply, provider: provider.name, cached: false };
      } catch (err) {
        failures.push(err);
        console.error('[ai] ' + err.message);
        // Backoff before a same-provider retry; brief pause otherwise.
        const pause = i < provider.retries ? 800 * (i + 1) : 200;
        if (now() + pause < deadline) await sleep(pause);
        if (err.rateLimited) break; // retrying same provider won't help
      }
    }
  }
  const allRateLimited = failures.length > 0 &&
    failures.every((f) => f.rateLimited);
  throw new AiError(
    'all AI providers failed: ' + failures.map((f) => f.message).join('; '),
    { rateLimited: allRateLimited });
}

module.exports = { askAi, providerList, AiError,
  _test: { cache, breaker } };
