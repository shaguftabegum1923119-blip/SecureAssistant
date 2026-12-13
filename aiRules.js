'use strict';
// AI routing, cost and cap rules (owner's decisions 5 Dec 2026). No Firebase here, and no network unless the
// caller passes a fetch function, so test-ai.js can run everything with fakes.
// Env variable NAMES used (values are never read into logs): GEMINI_API_KEY, GEMINI_MODEL, ANTHROPIC_API_KEY,
// ANTHROPIC_MODEL_SONNET, ANTHROPIC_MODEL_HAIKU, AI_COST_CAP_SHARE, AI_FREE_DAILY_CAP_INR, AI_GLOBAL_DAILY_CAP_INR, AI_USD_INR.
const crypto = require('crypto');
const { cfg: PRICING, estimateCostUsd } = require('./aiPricing');

const num = (v, def) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : def; };

// ---------- models and prices ----------
const MODELS = {
  sonnet: process.env.ANTHROPIC_MODEL_SONNET || PRICING.models.sonnet.id,
  haiku: process.env.ANTHROPIC_MODEL_HAIKU || PRICING.models.haiku.id,
  gemini: process.env.GEMINI_MODEL || PRICING.models.gemini.id
};
// Claude Haiku 5.5 and Sonnet 5.5 think by default, and thinking counts toward max_tokens. Our caps are sized for a
// short answer only (250 tokens, 5 for the live check), so the thinking could use them up and the reply would end
// before any text: an empty answer, then "Abdul Wahab is busy" (502) when the fallback also fails (docs/WAHAB_502.md).
// Thinking is turned off for these two models, as the older models ran. Haiku 5.5 takes { type: 'disabled' } (fine at
// its default effort, medium); Sonnet 5.5 refuses that and takes { type: 'between_tools' } (fine at its default, high).
// Any other model name gets no thinking field, as before.
const THINKING_OFF = {
  'claude-haiku-5-5': { type: 'disabled' },
  'claude-sonnet-5-5': { type: 'between_tools' }
};
const thinkingOff = model => THINKING_OFF[String(model || '')] || null;
// USD per 1 million tokens now live in config/ai_pricing.json (checked on the providers' official pages, 7 Dec 2026).
// This table is kept for the old callers; aiPricing.estimateCostUsd is the real cost function.
const PRICE_USD_PER_M = {
  sonnet: { in: PRICING.models.sonnet.inputPerM, out: PRICING.models.sonnet.outputPerM },
  haiku: { in: PRICING.models.haiku.inputPerM, out: PRICING.models.haiku.outputPerM },
  gemini: { in: PRICING.models.gemini.inputPerM, out: PRICING.models.gemini.outputPerM }
};
const USD_INR = num(process.env.AI_USD_INR, PRICING.usdInr || 95);

// Rupee cost of one answer from the token counts the provider returned.
function costInr(kind, usage) {
  if (!PRICE_USD_PER_M[kind] || !usage) return 0;
  const usd = estimateCostUsd(kind, usage.inputTokens, usage.outputTokens, usage.searchCount || 0, usage.paidSearches == null ? null : usage.paidSearches);
  return Math.round(usd * USD_INR * 10000) / 10000;
}

// ---------- caps ----------
const CAP_SHARE = num(process.env.AI_COST_CAP_SHARE, 0.25);       // about a quarter of what the customer pays per day
const FREE_DAILY_CAP_INR = num(process.env.AI_FREE_DAILY_CAP_INR, 0.5); // a customer without a plan (support chat only)
const GLOBAL_DAILY_CAP_INR = num(process.env.AI_GLOBAL_DAILY_CAP_INR, 500);
const GLOBAL_ALERT_SHARE = 0.8;

// Per-customer daily AI budget in rupees. getPrice is core.js getPrice (count, billingType) -> { payable, days }.
function customerCapInr(u, now, getPrice) {
  const active = !!(u && u.isPro && (!u.planExpiry || u.planExpiry > now));
  if (!active) return FREE_DAILY_CAP_INR;
  const p = getPrice(u.cameraCount || 1, u.billingType);
  const perDay = p.payable / (p.days || 30);
  return Math.round(perDay * CAP_SHARE * 100) / 100;
}

// spentInr = what this customer used today. Returns true when no more AI calls are allowed today.
const customerCapReached = (spentInr, capInr) => (spentInr || 0) >= capInr;
const globalCapReached = (spentInr, capInr = GLOBAL_DAILY_CAP_INR) => (spentInr || 0) >= capInr;
// The owner alert at 80 percent is sent once per day: alreadyAlerted is the flag stored for that day.
const shouldAlertGlobal = (spentInr, alreadyAlerted, capInr = GLOBAL_DAILY_CAP_INR) =>
  !alreadyAlerted && (spentInr || 0) >= capInr * GLOBAL_ALERT_SHARE;

const CAP_REPLY = 'You have used today\'s assistant time. Please come back tomorrow - it resets at midnight in your time zone. For payment or login trouble you can still send a support ticket.';
const BUSY_REPLY = 'The assistant is resting for today because of very high use. Please come back tomorrow. For payment or login trouble you can still send a support ticket.';

// ---------- question type ----------
// Deep or sensitive: legal, police, medical, money disputes and similar -> Claude Sonnet.
const DEEP_RE = /(fir\b|police|court|case|legal|law|lawyer|medical|doctor|hospital|emergency|fraud|cheat|chori|theft|tax|gst|dispute|complaint|consumer|insurance|contract|वकील|कानून|अदालत|पुलिस|डॉक्टर|शिकायत)/i;
// A photo that asks for a deep look also goes to Sonnet; other photos use Haiku.
const DEEP_PHOTO_RE = /(in detail|detailed|analy[sz]e|analysis|compare|explain fully|forensic|vistar|poori jaankari|poora batao)/i;
// Questions about the customer's own numbers need their data -> never "light" (that data does not go to Gemini).
const DATA_RE = /(my |mera|meri|mere|footfall|sales|sale\b|customer|busy|rush|bheed|report|today|aaj|kal|yesterday|week|hafte|month|mahine|count|ginti|camera \d|alert|kitne|how many|where is|where's|whereabouts|last seen|who |kahan|kahaan|kidhar|kaun|status|missing|laapata|emergency|identify|pehchan|person|people|categor)/i;
const LIGHT_MAX_CHARS = 300;

// 'light' = short general text, no photo, no own data, not deep (these answers can be cached).
// 'ordinary' = everything else that is not deep.  'deep' = sensitive or long.
// Since 6 Dec 2026 the ladder itself lives in aiRouter.js (Haiku first). tier is only used here for the cache and for support chat.
function classify(message, hasPhoto) {
  const m = String(message || '');
  if (hasPhoto) return DEEP_RE.test(m) || DEEP_PHOTO_RE.test(m) ? 'deep' : 'ordinary';
  if (DEEP_RE.test(m) || m.length > 600) return 'deep';
  if (m.length <= LIGHT_MAX_CHARS && !DATA_RE.test(m)) return 'light';
  return 'ordinary';
}

// The ordered list of tries for the support chat (Wahab uses aiRouter.decide). geminiReady = GEMINI_API_KEY is set.
// Photos never go to Gemini. Claude first (Haiku, or Sonnet for deep); if Claude fails -> Gemini once (text only).
function routePlan(tier, hasPhoto, geminiReady) {
  const claude = tier === 'deep' ? 'sonnet' : 'haiku';
  if (hasPhoto) return [{ provider: 'claude', kind: claude }];
  const plan = [{ provider: 'claude', kind: claude }];
  if (geminiReady) plan.push({ provider: 'gemini', kind: 'gemini', search: false });
  return plan;
}

// Walks the plan. call(step) -> { text, usage } or throws. Returns the first good answer with its cost,
// or throws the last error. Every try that failed is listed (for counts in the logs, never the text).
async function runPlan(plan, call) {
  const failed = [];
  let lastErr = null;
  for (const step of plan) {
    try {
      const out = await call(step);
      const text = String((out && out.text) || '').trim();
      if (!text) throw Object.assign(new Error('empty answer'), { code: 'EMPTY' });
      return { text, kind: step.kind, provider: step.provider, usage: out.usage || {}, truncated: !!out.truncated, searchCount: (out.usage && out.usage.searchCount) || 0, costInr: costInr(step.kind, out.usage), failed };
    } catch (e) { lastErr = e; failed.push({ provider: step.provider, kind: step.kind, code: e.code || e.status || 'ERR' }); }
  }
  throw Object.assign(lastErr || new Error('no AI provider'), { failed });
}

// ---------- cache for repeated common questions ----------
// Only light questions (general, no photo, no own data) and the fixed FAQ questions are cached.
const normalize = q => String(q || '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim();
const cacheKey = (scope, lang, q) => crypto.createHash('sha256').update(`${scope}|${lang || 'en'}|${normalize(q)}`).digest('hex');
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const cacheFresh = (entry, now) => !!(entry && entry.reply && now - (entry.at || 0) < CACHE_TTL_MS);

// ---------- providers (real HTTP; keys come from the env variables, never logged) ----------
function makeProviders(fetchFn, env = process.env) {
  const geminiReady = () => !!env.GEMINI_API_KEY;
  // Error code for a failed call. CREDIT_EMPTY = the prepaid balance is zero (Anthropic: HTTP 400 "credit balance is too low";
  // Gemini: HTTP 402). The body text is only tested, never logged or kept.
  async function errorCode(provider, r) {
    if (provider === 'gemini' && r.status === 402) return 'CREDIT_EMPTY';
    if (provider === 'gemini' && r.status === 429) return 'LIMIT';
    if (provider === 'claude' && (r.status === 400 || r.status === 402) && typeof r.text === 'function') {
      try { if (/credit balance/i.test(String(await r.text()))) return 'CREDIT_EMPTY'; } catch (e) { /* ignore */ }
    }
    return 'HTTP_' + r.status;
  }
  async function claude(kind, system, history, content, maxTokens) {
    if (!env.ANTHROPIC_API_KEY) throw Object.assign(new Error('Claude not configured'), { code: 'NO_KEY' });
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 40000);
    try {
      const r = await fetchFn('https://api.anthropic.com/v1/messages', {
        method: 'POST', signal: ctl.signal,
        headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: MODELS[kind], max_tokens: maxTokens, system, messages: [...history, { role: 'user', content }],
          ...(thinkingOff(MODELS[kind]) ? { thinking: thinkingOff(MODELS[kind]) } : {})
        })
      });
      if (!r.ok) throw Object.assign(new Error('Claude HTTP ' + r.status), { code: await errorCode('claude', r) });
      const out = await r.json();
      const text = (out.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
      return { text, truncated: out.stop_reason === 'max_tokens', usage: { inputTokens: (out.usage && out.usage.input_tokens) || 0, outputTokens: (out.usage && out.usage.output_tokens) || 0 } };
    } catch (e) { if (e.name === 'AbortError') e.code = 'TIMEOUT'; throw e; } finally { clearTimeout(timer); }
  }
  // search = true turns on Google Search grounding for this one call.
  async function gemini(system, history, text, maxTokens, search = false) {
    if (!env.GEMINI_API_KEY) throw Object.assign(new Error('Gemini not configured'), { code: 'NO_KEY' });
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 20000);
    try {
      const contents = history.map(h => ({ role: h.role === 'assistant' ? 'model' : 'user', parts: [{ text: String(h.content) }] }));
      contents.push({ role: 'user', parts: [{ text }] });
      const r = await fetchFn(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODELS.gemini)}:generateContent`, {
        method: 'POST', signal: ctl.signal,
        headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
        body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents, generationConfig: { maxOutputTokens: maxTokens }, ...(search ? { tools: [{ google_search: {} }] } : {}) })
      });
      if (!r.ok) throw Object.assign(new Error('Gemini HTTP ' + r.status), { code: await errorCode('gemini', r) });
      const out = await r.json();
      const c = (out.candidates || [])[0];
      const t = c && c.content && Array.isArray(c.content.parts) ? c.content.parts.map(p => p.text || '').join('') : '';
      const um = out.usageMetadata || {};
      const queries = search && c && c.groundingMetadata && Array.isArray(c.groundingMetadata.webSearchQueries) ? c.groundingMetadata.webSearchQueries.length : 0;
      return { text: t, truncated: !!(c && c.finishReason === 'MAX_TOKENS'), usage: { inputTokens: um.promptTokenCount || 0, outputTokens: (um.candidatesTokenCount || 0) + (um.thoughtsTokenCount || 0), searchCount: queries } };
    } catch (e) { if (e.name === 'AbortError') e.code = 'TIMEOUT'; throw e; } finally { clearTimeout(timer); }
  }
  // One call for a step of the plan. content = Claude content blocks (text, or image + text); text = plain text.
  const callStep = ({ system, history, content, text, maxTokens }) => step =>
    step.provider === 'gemini' ? gemini(system, history, text, maxTokens, !!step.search) : claude(step.kind, system, history, content, maxTokens);
  return { geminiReady, claude, gemini, callStep };
}

module.exports = {
  MODELS, PRICE_USD_PER_M, USD_INR, CAP_SHARE, FREE_DAILY_CAP_INR, GLOBAL_DAILY_CAP_INR, GLOBAL_ALERT_SHARE,
  CAP_REPLY, BUSY_REPLY, LIGHT_MAX_CHARS, CACHE_TTL_MS,
  costInr, customerCapInr, customerCapReached, globalCapReached, shouldAlertGlobal,
  DEEP_RE, classify, routePlan, runPlan, normalize, cacheKey, cacheFresh, makeProviders, thinkingOff
};
