'use strict';
// Cost guard rules (pure functions, no database, no network). Values come from config/ai_pricing.json (env names can
// override: AI_DAILY_BUDGET_USD, AI_MONTHLY_BUDGET_USD, AI_POOL_WEEKLY_SHARE, AI_USD_INR,
// AI_SEARCH_MONTHLY_LIMIT, AI_SEARCH_DAILY_LIMIT).
//
// Owner plan, 8 Dec 2026: there is NO limit on the number of questions and no separate Sonnet count. A customer has one
// monthly pool of AI cost (about a quarter of the plan price) that Claude, Gemini and search all spend from, and a
// weekly slice of that pool. The cost of each answer comes from the real token counts and config/ai_pricing.json.
const { cfg, estimateCostUsd } = require('./aiPricing');
const { isTesterDoc } = require('./testerPlan');

const numOrNull = v => { if (v === undefined || v === null || v === '') return null; const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : null; };
const pick = (envName, cfgValue, env) => { const e = numOrNull(env[envName]); return e != null ? e : numOrNull(cfgValue); };

function limits(env = process.env) {
  return {
    dailyBudgetUsd: pick('AI_DAILY_BUDGET_USD', cfg.budgets.dailyUsd, env),
    monthlyBudgetUsd: pick('AI_MONTHLY_BUDGET_USD', cfg.budgets.monthlyUsd, env),
    allowanceBaseRupees: numOrNull(cfg.limits.allowanceBaseRupees) ?? 25,
    allowanceExtraCameraRupees: numOrNull(cfg.limits.allowanceExtraCameraRupees) ?? 3,
    allowanceBaseCameras: numOrNull(cfg.limits.allowanceBaseCameras) ?? 2,
    weeklyShare: pick('AI_POOL_WEEKLY_SHARE', cfg.limits.weeklyShare, env),
    usdInr: pick('AI_USD_INR', cfg.usdInr, env) || 95,
    searchMonthly: pick('AI_SEARCH_MONTHLY_LIMIT', cfg.search.gemini.monthlyLimit, env),
    searchDaily: pick('AI_SEARCH_DAILY_LIMIT', cfg.search.gemini.dailyLimit, env),
    maxInputChars: numOrNull(cfg.limits.maxInputChars) || 2000,
    // Short by default: a low output cap, and a higher one only for a detail request (aiRouter.answerCap). The chat history sent to
    // the model is small: the newest few messages, each cut short, and at most maxHistoryChars in all.
    maxHistoryChars: numOrNull(cfg.limits.maxHistoryChars) || 1200,
    maxHistoryMessages: numOrNull(cfg.limits.maxHistoryMessages) || 6,
    maxHistoryMessageChars: numOrNull(cfg.limits.maxHistoryMessageChars) || 400,
    maxOutputTokens: numOrNull(cfg.limits.maxOutputTokens) || 250,
    maxOutputTokensDetail: numOrNull(cfg.limits.maxOutputTokensDetail) || 700,
    warnShare: numOrNull(cfg.limits.budgetWarnShare) || 0.8
  };
}

// Whole-app budgets. level: 'ok' | 'warn' (80 percent: Sonnet off) | 'full' (100 percent: friendly "try later").
function budgetState(spend, lim) {
  const ratio = (used, cap) => (cap && cap > 0 ? (used || 0) / cap : 0);
  const r = Math.max(ratio(spend.dayUsd, lim.dailyBudgetUsd), ratio(spend.monthUsd, lim.monthlyBudgetUsd));
  const level = r >= 1 ? 'full' : r >= lim.warnShare ? 'warn' : 'ok';
  return { level, ratio: r, sonnetOff: level !== 'ok', blocked: level === 'full' };
}

// ---------- the customer's allowance (a pool of AI cost) ----------
const planActive = (u, now) => !!(u && ((u.isPro && (!u.planExpiry || u.planExpiry > now)) || isTesterDoc(u, now)));

// Price of the customer's plan for 30 days in rupees (yearly plans are turned into their 30-day price).
function planPriceFor30Days(u, getPrice) {
  const p = getPrice(u.cameraCount || 1, u.billingType);
  return (p.payable / (p.days || 30)) * 30;
}

// The monthly pool in rupees (owner decision 17 Dec 2026): a base amount for 1-2 cameras plus a fixed amount for each camera
// from the third on (3 cameras = 28, 5 = 34, 10 = 49). It does not depend on the plan price, so a price change or a tier
// change never changes the pool. The constants live in config/ai_pricing.json (limits.allowance*).
function monthlyPoolRupees(cameraCount, lim) {
  const n = Math.max(1, Math.floor(Number(cameraCount) || 1));
  return lim.allowanceBaseRupees + lim.allowanceExtraCameraRupees * Math.max(0, n - lim.allowanceBaseCameras);
}

// The monthly pool in US dollars. null = no plan (the paid pool does not apply).
function monthlyPoolUsd(u, now, getPrice, lim) {
  if (!planActive(u, now)) return null;
  return monthlyPoolRupees(u.cameraCount, lim) / lim.usdInr;
}

// Start of the next UTC week (Monday 00:00) and of the next UTC month, as ISO dates (for the "resets on" message).
function nextWeekStart(now) {
  const d = new Date(now);
  const dow = (d.getUTCDay() + 6) % 7; // Monday = 0
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + (7 - dow))).toISOString().slice(0, 10);
}
function nextMonthStart(now) {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
}
// A key for the week, for the ledger totals: the Monday date of that week.
function weekKey(now) {
  const d = new Date(now);
  const dow = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - dow)).toISOString().slice(0, 10);
}

// What is left before this answer. spent = { weekUsd, monthUsd } (what the customer already used, from the ledger).
// minNeedUsd = the smallest cost this answer could have (Haiku with the real input size).
function allowanceState({ u, now, getPrice, lim, spent, minNeedUsd = 0 }) {
  const pool = monthlyPoolUsd(u, now, getPrice, lim);
  if (pool == null) return { applies: false, blocked: null };
  const weekPool = pool * lim.weeklyShare;
  const monthLeft = pool - (spent.monthUsd || 0);
  const weekLeft = weekPool - (spent.weekUsd || 0);
  let blocked = null, resetsOn = null;
  if (monthLeft <= minNeedUsd) { blocked = 'month'; resetsOn = nextMonthStart(now); }
  else if (weekLeft <= minNeedUsd) { blocked = 'week'; resetsOn = nextWeekStart(now); }
  return { applies: true, blocked, resetsOn, poolUsd: pool, weekPoolUsd: weekPool, monthLeftUsd: monthLeft, weekLeftUsd: weekLeft };
}

// Smallest cost of an answer: Haiku with the real input size and a short output.
const minAnswerUsd = inputChars => estimateCostUsd('haiku', Math.ceil(inputChars / 3), 150);

// Google Search use. Stops at the configured monthly or daily limit (default 5,000 a month = the free amount).
function searchState(searches, lim) {
  if (lim.searchMonthly != null && (searches.month || 0) >= lim.searchMonthly) return { allowed: false, reason: 'monthly_limit' };
  if (lim.searchDaily != null && (searches.day || 0) >= lim.searchDaily) return { allowed: false, reason: 'daily_limit' };
  return { allowed: true, reason: null };
}

// How many of this call's searches are beyond the free monthly amount (for the cost).
const paidSearches = (monthBefore, count) => Math.max(0, (monthBefore || 0) + count - Math.max(monthBefore || 0, cfg.search.gemini.freeMonthly));

// Keep the newest history that fits in maxChars (oldest messages are dropped first).
function trimHistory(history, maxChars) {
  const out = [];
  let used = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const len = String(history[i].content || '').length;
    if (used + len > maxChars) break;
    used += len;
    out.unshift(history[i]);
  }
  while (out.length && out[0].role === 'assistant') out.shift(); // a conversation must start with the customer
  return out;
}

// If an answer was cut by the output limit, cut it back to the last complete sentence (or line).
function trimToSentence(text) {
  const t = String(text || '').trimEnd();
  const m = t.match(/^[\s\S]*[.!?।。！？…\n]/);
  if (!m || m[0].length < t.length * 0.4) return t; // no good place to cut: keep it
  return m[0].trimEnd();
}

const TRY_LATER_REPLY = 'Please try again later. The assistant is busy right now. For payment or login trouble you can still send a support ticket.';
const NO_LIVE_NOTE = 'Live information could not be checked right now, so this answer may not be up to date.';
// English fallback texts; the app shows its own translated text from the fields period and resetsOn.
const allowanceReply = (period, resetsOn) =>
  `You have used your assistant allowance for this ${period}. It starts again on ${resetsOn}. For payment or login trouble you can still send a support ticket.`;

module.exports = {
  limits, budgetState, planActive, planPriceFor30Days, monthlyPoolRupees, monthlyPoolUsd, allowanceState, minAnswerUsd, searchState, paidSearches,
  nextWeekStart, nextMonthStart, weekKey, trimHistory, trimToSentence, allowanceReply, TRY_LATER_REPLY, NO_LIVE_NOTE
};
