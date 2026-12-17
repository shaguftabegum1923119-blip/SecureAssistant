'use strict';
// Tests for the AI ladder, cost function and cost guard (aiPricing.js, aiRouter.js, aiGuard.js, aiLedger.js).
// No network, no Firebase, no keys. Run: npm run test:ai2
const test = require('node:test');
const assert = require('node:assert/strict');
const { estimateCostUsd, cfg } = require('./aiPricing');
const Router = require('./aiRouter');
const Guard = require('./aiGuard');
const { makeLedger } = require('./aiLedger');
const R = require('./aiRules');
const fakes = require('./test-support/fakes');

const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);

test('prices in config match the owner plan (checked on the official pages 7 Dec 2026)', () => {
  assert.equal(cfg.models.haiku.inputPerM, 0.10);
  assert.equal(cfg.models.haiku.outputPerM, 0.50);
  assert.equal(cfg.models.sonnet.inputPerM, 2.00);
  assert.equal(cfg.models.sonnet.outputPerM, 10.00);
  assert.equal(cfg.models.gemini.inputPerM, 0.30);
  assert.equal(cfg.models.gemini.outputPerM, 2.50);
  assert.equal(cfg.search.gemini.freeMonthly, 5000);
  assert.equal(cfg.search.gemini.perThousandUsd, 14);
  assert.equal(cfg.search.claudeWebSearchEnabled, false);
});

test('estimateCostUsd: tokens, long Haiku prompts, paid and free searches, unknown model', () => {
  close(estimateCostUsd('haiku', 1000, 400), (1000 * 0.10 + 400 * 0.50) / 1e6);
  close(estimateCostUsd('sonnet', 1000, 400), (1000 * 2 + 400 * 10) / 1e6);
  close(estimateCostUsd('gemini', 1000, 400), (1000 * 0.30 + 400 * 2.5) / 1e6);
  close(estimateCostUsd('haiku', 200000, 1000), (200000 * 0.50 + 1000 * 2.50) / 1e6); // long prompt rate
  close(estimateCostUsd('haiku', 100000, 0), 100000 * 0.10 / 1e6); // exactly 100K is still the normal rate
  close(estimateCostUsd('gemini', 0, 0, 3, 0), 0); // free searches cost nothing
  close(estimateCostUsd('gemini', 0, 0, 3, 3), 3 * 14 / 1000);
  close(estimateCostUsd('gemini', 0, 0, 2), 2 * 14 / 1000); // unknown = all paid (safe guess)
  close(estimateCostUsd('haiku', 0, 0, 5), 0); // searches only count for Gemini
  assert.equal(estimateCostUsd('nope', 5, 5), 0);
  assert.equal(estimateCostUsd('haiku', -5, 'x'), 0);
});

test('router: photo keeps the old routing', () => {
  const d = Router.decide({ message: 'what is this', hasPhoto: true, geminiReady: true, searchAllowed: true });
  assert.deepEqual(d.plan, [{ provider: 'claude', kind: 'haiku' }]);
  const deep = Router.decide({ message: 'analyse this photo in detail', hasPhoto: true, geminiReady: true, sonnetAllowed: true });
  assert.deepEqual(deep.plan.map(s => s.kind), ['sonnet']);
  assert.equal(deep.reason, 'photo_deep');
  const off = Router.decide({ message: 'analyse this photo in detail', hasPhoto: true, geminiReady: true, sonnetAllowed: false });
  assert.deepEqual(off.plan.map(s => s.kind), ['haiku']);
  assert.equal(Router.decide({ message: 'weather today', hasPhoto: true, geminiReady: true }).plan.some(s => s.provider === 'gemini'), false);
});

test('router: normal questions go to Haiku first; Gemini only as a text fallback', () => {
  const d = Router.decide({ message: 'How do I place products near the door?', geminiReady: true, searchAllowed: true });
  assert.deepEqual(d.plan.map(s => s.kind), ['haiku', 'gemini']);
  assert.equal(d.plan[1].search, false);
  assert.equal(d.reason, 'normal');
  assert.deepEqual(Router.decide({ message: 'How do I place products near the door?', geminiReady: false }).plan.map(s => s.kind), ['haiku']);
});

test('router: live information goes to Gemini with search; limit or no key -> Haiku and says so', () => {
  const d = Router.decide({ message: 'What is the weather today in Delhi?', geminiReady: true, searchAllowed: true });
  assert.deepEqual(d.plan.map(s => [s.kind, !!s.search]), [['gemini', true], ['haiku', false]]);
  assert.equal(d.reason, 'live_info');
  const limited = Router.decide({ message: 'latest news about shop theft', geminiReady: true, searchAllowed: false });
  assert.equal(limited.plan[0].kind, 'haiku');
  assert.equal(limited.searchSkipped, true);
  assert.equal(limited.plan.some(s => s.search), false);
  assert.equal(Router.decide({ message: 'gold price now', geminiReady: false }).searchSkipped, true);
  // own-data questions are not live information (that data is ours, not the web)
  assert.equal(Router.needsLiveInfo('How many customers came today?', false), false);
  assert.equal(Router.needsLiveInfo('what is my camera status now', false), false);
  assert.equal(Router.needsLiveInfo('What is the current gold price?', false), true);
});

test('router: Sonnet only for a Deep answer action or a long input, and only when allowed', () => {
  const deep = Router.decide({ message: 'Explain GST filing', deep: true, geminiReady: true, sonnetAllowed: true });
  assert.deepEqual(deep.plan.map(s => s.kind), ['sonnet', 'gemini']);
  assert.deepEqual([deep.reason, deep.escalated], ['deep_action', true]);
  const long = Router.decide({ message: 'x'.repeat(cfg.router.sonnetInputChars + 1), geminiReady: false, sonnetAllowed: true });
  assert.deepEqual([long.plan[0].kind, long.reason, long.escalated], ['sonnet', 'long_input', true]);
  const blocked = Router.decide({ message: 'x'.repeat(2000), deep: true, geminiReady: false, sonnetAllowed: false });
  assert.deepEqual([blocked.plan[0].kind, blocked.escalated], ['haiku', false]);
  // a legal question alone does not go to Sonnet any more
  assert.equal(Router.decide({ message: 'Should I file an FIR for theft?', geminiReady: false, sonnetAllowed: true }).plan[0].kind, 'haiku');
});

test('escalation after Haiku: low-confidence marker, or a long answer on a sensitive topic; each with a reason', () => {
  const M = cfg.router.lowConfidenceMarker;
  const base = { kind: 'haiku', message: 'Is this legal?', hasPhoto: false, sonnetAllowed: true };
  assert.equal(Router.postEscalation({ ...base, answerText: M }), 'low_confidence');
  assert.equal(Router.postEscalation({ ...base, answerText: 'short answer' }), null);
  assert.equal(Router.postEscalation({ ...base, answerText: 'a'.repeat(cfg.router.longAnswerChars + 1) }), 'sensitive_long_answer');
  assert.equal(Router.postEscalation({ ...base, message: 'How to arrange shelves?', answerText: 'a'.repeat(5000) }), null); // not sensitive
  assert.equal(Router.postEscalation({ ...base, answerText: M, sonnetAllowed: false }), null);
  assert.equal(Router.postEscalation({ ...base, answerText: M, kind: 'gemini' }), null);
  assert.equal(Router.postEscalation({ ...base, answerText: M, hasPhoto: true }), null);
  assert.equal(Router.stripMarker(`${M} hello`), 'hello');
});

test('guard: there are no per-user question or Sonnet limits any more (owner plan 8 Dec 2026)', () => {
  const lim = Guard.limits({});
  for (const k of ['userMonthlyQuestions', 'userSonnetPerDay', 'userSonnetPerMonth']) assert.equal(k in lim, false, k);
  assert.equal(Guard.userState, undefined);
  assert.equal('monthlyShare' in lim, false);
  assert.equal(lim.weeklyShare, 0.4);
  assert.equal(lim.usdInr, 95);
  assert.equal(lim.maxOutputTokens, 250, 'short answers by default');
  assert.equal(lim.maxOutputTokensDetail, 700, 'a higher cap only for a detail request');
  assert.equal(lim.maxHistoryChars, 1200);
  assert.equal(lim.maxHistoryMessages, 6);
});

test('guard: whole-app budgets default to 1 dollar a day and 10 a month; 80 percent turns Sonnet off, 100 percent pauses', () => {
  const def = Guard.limits({});
  assert.equal(def.dailyBudgetUsd, 1);
  assert.equal(def.monthlyBudgetUsd, 10);
  const lim = Guard.limits({ AI_DAILY_BUDGET_USD: '10', AI_MONTHLY_BUDGET_USD: '100' });
  assert.deepEqual(Guard.budgetState({ dayUsd: 7.9, monthUsd: 10 }, lim), { level: 'ok', ratio: 0.79, sonnetOff: false, blocked: false });
  const warn = Guard.budgetState({ dayUsd: 8, monthUsd: 10 }, lim);
  assert.deepEqual([warn.level, warn.sonnetOff, warn.blocked], ['warn', true, false]);
  const month = Guard.budgetState({ dayUsd: 1, monthUsd: 100 }, lim);
  assert.deepEqual([month.level, month.blocked], ['full', true]);
  assert.equal(Guard.budgetState({ dayUsd: 0.5, monthUsd: 2 }, def).level, 'ok');
  assert.equal(Guard.budgetState({ dayUsd: 1, monthUsd: 2 }, def).blocked, true);
  assert.match(Guard.TRY_LATER_REPLY, /try again later/i);
});

// Same rule as core.js getPrice, tested elsewhere.
const getPrice = (count, billingType) => {
  const rate = count <= 2 ? 99 : count <= 5 ? 85 : count <= 9 ? 70 : 60;
  const yearly = String(billingType) === 'yearly';
  return { payable: count * rate * (yearly ? 11 : 1), days: yearly ? 365 : 30 };
};
const NOW = Date.UTC(2026, 11, 8, 12); // Tuesday 8 December 2026
const PLAN = { isPro: true, planExpiry: NOW + 1e9, cameraCount: 1, billingType: 'monthly' };

test('allowance: the monthly pool is Rs 25 for 1-2 cameras plus Rs 3 for each camera from the third; the week slice is 40 percent of it', () => {
  const lim = Guard.limits({});
  assert.deepEqual([lim.allowanceBaseRupees, lim.allowanceExtraCameraRupees, lim.allowanceBaseCameras], [25, 3, 2]);
  const want = { 1: 25, 2: 25, 3: 28, 4: 31, 5: 34, 10: 49 };
  for (const [n, rs] of Object.entries(want)) {
    assert.equal(Guard.monthlyPoolRupees(Number(n), lim), rs, n + ' cameras');
    close(Guard.monthlyPoolUsd({ ...PLAN, cameraCount: Number(n) }, NOW, getPrice, lim), rs / 95);
  }
  const pool = Guard.monthlyPoolUsd(PLAN, NOW, getPrice, lim);
  close(Guard.allowanceState({ u: PLAN, now: NOW, getPrice, lim, spent: { weekUsd: 0, monthUsd: 0 } }).weekPoolUsd, pool * 0.4);
  // the pool does not depend on the plan price or on monthly / yearly billing
  close(Guard.monthlyPoolUsd({ ...PLAN, billingType: 'yearly' }, NOW, getPrice, lim), pool);
  // the 30-day price of a yearly plan is still computed (11 months paid for 12)
  close(Guard.planPriceFor30Days({ ...PLAN, billingType: 'yearly' }, getPrice), 99 * 11 / 365 * 30);
  // a missing or odd camera count counts as 1 camera; no plan = no pool
  assert.equal(Guard.monthlyPoolRupees(undefined, lim), 25);
  assert.equal(Guard.monthlyPoolRupees(0, lim), 25);
  assert.equal(Guard.monthlyPoolUsd({}, NOW, getPrice, lim), null);
  // the owner can still change the rate
  close(Guard.monthlyPoolUsd(PLAN, NOW, getPrice, Guard.limits({ AI_USD_INR: '100' })), 25 / 100);
});

test('allowance: blocked for the week first, then for the month; reset dates are Monday and the 1st; no plan = the pool does not apply', () => {
  const lim = Guard.limits({});
  const pool = Guard.monthlyPoolUsd(PLAN, NOW, getPrice, lim);
  const ok = Guard.allowanceState({ u: PLAN, now: NOW, getPrice, lim, spent: { weekUsd: 0.05, monthUsd: 0.05 }, minNeedUsd: 0.0001 });
  assert.equal(ok.blocked, null);
  const week = Guard.allowanceState({ u: PLAN, now: NOW, getPrice, lim, spent: { weekUsd: pool * 0.4, monthUsd: 0.05 } });
  assert.deepEqual([week.blocked, week.resetsOn], ['week', '2026-12-14']); // the next Monday, as a date
  const month = Guard.allowanceState({ u: PLAN, now: NOW, getPrice, lim, spent: { weekUsd: 0, monthUsd: pool } });
  assert.deepEqual([month.blocked, month.resetsOn], ['month', '2027-01-01']);
  // one more answer must fit: the smallest answer needs a little room
  const tight = Guard.allowanceState({ u: PLAN, now: NOW, getPrice, lim, spent: { weekUsd: pool * 0.4 - 0.00001, monthUsd: 0 }, minNeedUsd: 0.0005 });
  assert.equal(tight.blocked, 'week');
  assert.equal(Guard.allowanceState({ u: {}, now: NOW, getPrice, lim, spent: {} }).applies, false);
  assert.equal(Guard.allowanceState({ u: { ...PLAN, planExpiry: NOW - 1 }, now: NOW, getPrice, lim, spent: {} }).applies, false);
  // week keys: the Monday of the week
  assert.equal(Guard.weekKey(NOW), '2026-12-07');
  assert.equal(Guard.weekKey(Date.UTC(2026, 11, 13, 23)), '2026-12-07'); // Sunday
  assert.equal(Guard.weekKey(Date.UTC(2026, 11, 14, 0)), '2026-12-14');
  assert.equal(Guard.nextWeekStart(Date.UTC(2026, 11, 14, 5)), '2026-12-21');
  assert.match(Guard.allowanceReply('week', '2026-12-14'), /allowance for this week.*2026-12-14/);
});

test('allowance: the smallest answer cost grows with the input size and is small', () => {
  assert.ok(Guard.minAnswerUsd(10000) > Guard.minAnswerUsd(100));
  assert.ok(Guard.minAnswerUsd(2000) < 0.001);
});

test('guard: a long history is trimmed from the oldest end, and starts with the customer', () => {
  const h = [
    { role: 'user', content: 'a'.repeat(1000) }, { role: 'assistant', content: 'b'.repeat(1000) },
    { role: 'user', content: 'c'.repeat(500) }, { role: 'assistant', content: 'd'.repeat(500) }, { role: 'user', content: 'e'.repeat(300) }
  ];
  const t = Guard.trimHistory(h, 1400);
  assert.deepEqual(t.map(m => m.content[0]), ['c', 'd', 'e']);
  assert.equal(t[0].role, 'user');
  assert.deepEqual(Guard.trimHistory(h, 100), []);
  assert.equal(Guard.trimHistory(h, 99999).length, 5);
});

test('guard: an answer cut by the output limit ends at the last full sentence', () => {
  assert.equal(Guard.trimToSentence('One. Two. Thr'), 'One. Two.');
  assert.equal(Guard.trimToSentence('Point one\nPoint two\nPoint th'), 'Point one\nPoint two');
  assert.equal(Guard.trimToSentence('यह पहला है। यह दूसरा अधू'), 'यह पहला है।');
  assert.equal(Guard.trimToSentence('Complete sentence.'), 'Complete sentence.');
  assert.equal(Guard.trimToSentence('no end at all here'), 'no end at all here'); // no good place to cut: keep it
  assert.equal(Guard.trimToSentence(''), '');
});

test('chat encryption: seal and open, other customer cannot open, old plain text passes through, tampering is refused', () => {
  const { makeChatCrypto } = require('./chatCrypto');
  const c = makeChatCrypto('test-secret-not-real');
  const sealed = c.seal('मेरा सवाल: where is my camera? 😀', 'U1');
  assert.ok(sealed.startsWith('enc1:'));
  assert.equal(sealed.includes('camera'), false);
  assert.equal(c.open(sealed, 'U1'), 'मेरा सवाल: where is my camera? 😀');
  assert.notEqual(c.seal('same', 'U1'), c.seal('same', 'U1'), 'a new random value each time');
  assert.match(c.open(sealed, 'U2'), /could not be read/);
  assert.match(makeChatCrypto('another-secret').open(sealed, 'U1'), /could not be read/);
  assert.equal(c.open('an old plain message', 'U1'), 'an old plain message');
  assert.equal(c.open(undefined, 'U1'), undefined);
  assert.match(c.open(sealed.slice(0, -4) + 'AAAA', 'U1'), /could not be read/);
  assert.deepEqual(c.openDoc({ message: sealed, role: 'user' }, 'U1'), { message: 'मेरा सवाल: where is my camera? 😀', role: 'user' });
  assert.equal(c.isSealed(sealed), true);
});

test('chat encryption: the migration counts first (dry run) and only then encrypts; it can run again', async () => {
  fakes.reset();
  const { makeChatCrypto } = require('./chatCrypto');
  const c = makeChatCrypto('test-secret-not-real');
  const db = fakes.db;
  await db.collection('chats').add({ uid: 'U1', message: 'plain one', role: 'user' });
  await db.collection('chats').add({ uid: 'U2', message: 'plain two', role: 'user' });
  await db.collection('chats').add({ uid: 'U1', message: c.seal('already', 'U1'), role: 'assistant' });
  await db.collection('chats').add({ message: 'no owner', role: 'user' });
  await db.collection('support_chats').add({ uid: 'U1', message: 'help me', role: 'user' });
  const dry = await c.migrate({ db });
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.report.chats, { scanned: 4, plain: 3, sealed: 1, migrated: 0, skippedNoOwner: 1 });
  assert.equal((await db.collection('chats').get()).docs.filter(d => !d.data().message.startsWith('enc1:')).length, 3, 'nothing changed in a dry run');
  const real = await c.migrate({ db, dryRun: false });
  assert.deepEqual(real.report.chats, { scanned: 4, plain: 3, sealed: 1, migrated: 2, skippedNoOwner: 1 });
  assert.equal(real.report.support_chats.migrated, 1);
  const again = await c.migrate({ db, dryRun: false });
  assert.equal(again.report.chats.migrated, 0);
  const texts = (await db.collection('chats').get()).docs.map(d => d.data()).filter(d => d.uid).map(d => c.open(d.message, d.uid)).sort();
  assert.deepEqual(texts, ['already', 'plain one', 'plain two']);
});

test('categories: the app list and the server list are the same (fixture shared with the app tests)', () => {
  const path = require('path');
  const file = path.join(__dirname, '..', 'test', 'fixtures', 'categories_expected.json');
  if (!require('fs').existsSync(file)) return; // the fixture lives in the app project, not in the live backend
  const expected = JSON.parse(require('fs').readFileSync(file, 'utf8'));
  const { CATEGORIES } = require('./staticData');
  assert.deepEqual(CATEGORIES.map(c => ({ id: c.id, name: c.name, subs: c.subCategories })), expected);
  assert.equal(CATEGORIES.length, 13);
});

test('guard: search stops at the monthly limit (default = the free 5,000) or the daily limit; paid searches counted', () => {
  const lim = Guard.limits({});
  assert.equal(lim.searchMonthly, 5000);
  assert.equal(Guard.searchState({ month: 4999, day: 0 }, lim).allowed, true);
  assert.deepEqual(Guard.searchState({ month: 5000, day: 0 }, lim), { allowed: false, reason: 'monthly_limit' });
  assert.deepEqual(Guard.searchState({ month: 10, day: 1500 }, lim), { allowed: false, reason: 'daily_limit' });
  assert.equal(Guard.searchState({ month: 6000, day: 0 }, Guard.limits({ AI_SEARCH_MONTHLY_LIMIT: '8000' })).allowed, true);
  assert.equal(Guard.paidSearches(100, 5), 0);
  assert.equal(Guard.paidSearches(4999, 3), 2);
  assert.equal(Guard.paidSearches(5100, 3), 3);
});

test('providers: the empty-credit signals become CREDIT_EMPTY (Claude 400 text, Gemini 402); other errors do not', async () => {
  const mk = (status, body) => R.makeProviders(async () => ({ ok: false, status, text: async () => body }), { ANTHROPIC_API_KEY: 'test-only', GEMINI_API_KEY: 'test-only' });
  await assert.rejects(mk(400, 'Your credit balance is too low to access the Anthropic API').claude('haiku', 's', [], 't', 10), e => e.code === 'CREDIT_EMPTY');
  await assert.rejects(mk(400, 'invalid request').claude('haiku', 's', [], 't', 10), e => e.code === 'HTTP_400');
  await assert.rejects(mk(402, '').gemini('s', [], 't', 10), e => e.code === 'CREDIT_EMPTY');
  await assert.rejects(mk(429, '').gemini('s', [], 't', 10), e => e.code === 'LIMIT');
  await assert.rejects(mk(500, 'credit balance').claude('haiku', 's', [], 't', 10), e => e.code === 'HTTP_500');
});

test('Wahab 502 (11 Dec): thinking is turned off for Haiku 5.5 and Sonnet 5.5, so the short cap is for the answer', async () => {
  // The exact values these two models accept (Sonnet 5.5 refuses "disabled"); any other model gets no thinking field.
  assert.deepEqual(R.thinkingOff('claude-haiku-5-5'), { type: 'disabled' });
  assert.deepEqual(R.thinkingOff('claude-sonnet-5-5'), { type: 'between_tools' });
  assert.equal(R.thinkingOff('claude-haiku-4-5'), null);
  assert.equal(R.thinkingOff(''), null);
  const seen = [];
  const f = async (url, o) => { seen.push(JSON.parse(o.body)); return { ok: true, status: 200, json: async () => ({
    content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 1 } }) }; };
  const p = R.makeProviders(f, { ANTHROPIC_API_KEY: 'test-only' });
  await p.claude('haiku', 's', [], [{ type: 'text', text: 'Hello' }], 250);
  await p.claude('sonnet', 's', [], [{ type: 'text', text: 'Hello' }], 700);
  const want = m => R.thinkingOff(m) || undefined;
  assert.deepEqual(seen[0].thinking, want(R.MODELS.haiku));
  assert.deepEqual(seen[1].thinking, want(R.MODELS.sonnet));
  assert.equal(seen[0].max_tokens, 250);
  assert.equal(seen[0].temperature, undefined); // never sent: Haiku 5.5 refuses non-default sampling values
  // What went wrong before: a reply that is only a thinking block (the cap was used up) is an EMPTY answer, so the
  // step fails; with no working fallback the route answers 502 "Abdul Wahab is busy".
  const thinkingOnly = R.makeProviders(async () => ({ ok: true, status: 200, json: async () => ({
    content: [{ type: 'thinking', thinking: '', signature: 'x' }], stop_reason: 'max_tokens', usage: { input_tokens: 10, output_tokens: 250 } }) }),
  { ANTHROPIC_API_KEY: 'test-only' });
  const call = thinkingOnly.callStep({ system: 's', history: [], content: [{ type: 'text', text: 'Hello' }], text: 'Hello', maxTokens: 250 });
  await assert.rejects(R.runPlan([{ provider: 'claude', kind: 'haiku' }, { provider: 'gemini', kind: 'gemini' }], call),
    e => e.failed.length === 2 && e.failed[0].code === 'EMPTY' && e.failed[1].code === 'NO_KEY');
});

test('Gemini with search: the tool is requested only when asked, search queries and thinking tokens are counted', async () => {
  const seen = [];
  const f = async (url, o) => { seen.push(JSON.parse(o.body)); return { ok: true, status: 200, json: async () => ({
    candidates: [{ content: { parts: [{ text: 'sunny' }] }, groundingMetadata: { webSearchQueries: ['q1', 'q2'] } }],
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 30 } }) }; };
  const p = R.makeProviders(f, { GEMINI_API_KEY: 'test-only' });
  const a = await p.gemini('s', [], 'weather?', 200, true);
  assert.deepEqual(seen[0].tools, [{ google_search: {} }]);
  assert.deepEqual(a.usage, { inputTokens: 100, outputTokens: 50, searchCount: 2 });
  const b = await p.gemini('s', [], 'hi', 200, false);
  assert.equal(seen[1].tools, undefined);
  assert.equal(b.usage.searchCount, 0);
});

test('ledger: one row per call with no question text; day and month totals for the user and the whole app', async () => {
  fakes.reset();
  const FV = fakes.FieldValue;
  const t0 = Date.UTC(2026, 11, 7, 10);
  const ledger = makeLedger({ db: fakes.db, FV, now: () => t0 });
  await ledger.record({ uid: 'U1', planId: 'monthly-1cam', model: 'haiku', inputTokens: 1000, outputTokens: 400, costUsd: 0.0003, reason: 'normal', escalated: false, countsAsQuestion: true });
  await ledger.record({ uid: 'U1', planId: 'monthly-1cam', model: 'sonnet', inputTokens: 1000, outputTokens: 400, costUsd: 0.006, reason: 'low_confidence', escalated: true, countsAsQuestion: false });
  await ledger.record({ uid: 'U2', planId: 'none', model: 'gemini', inputTokens: 10, outputTokens: 5, searchCount: 2, costUsd: 0.01, reason: 'live_info', escalated: false });
  const rows = (await fakes.db.collection('ai_ledger').get()).docs.map(d => d.data());
  assert.equal(rows.length, 3);
  for (const r of rows) assert.deepEqual(Object.keys(r).sort(), ['costUsd', 'escalated', 'inputTokens', 'model', 'outputTokens', 'planId', 'reason', 'searchCount', 'ts', 'uid']);
  const t = await ledger.totals('U1');
  assert.equal(t.userDay.questions, 1);
  assert.equal(t.userDay.calls, 2);
  assert.equal(t.userDay.sonnetCalls, 1);
  close(t.userMonth.costUsd, 0.0063);
  assert.equal(t.globalDay.calls, 3);
  assert.equal(t.globalMonth.searchCount, 2);
  assert.equal(t.globalMonth.questions, 2);
  assert.equal((await ledger.totals('U3')).userDay.calls, 0);
});

// 14 Dec 2026 (owner's design): with the app language Roman Hindi (hi-Latn) the answer is shown in English letters
// and a Devanagari copy goes along for the app's Listen button.
test('Roman Hindi: an answer is split into the shown text and the Devanagari copy for Listen', () => {
  const M = Router.HINDI_MARK;
  assert.deepEqual(Router.splitRomanHindi(`Aapka camera online hai.\n${M}\nआपका कैमरा ऑनलाइन है।`), { text: 'Aapka camera online hai.', speak: 'आपका कैमरा ऑनलाइन है।' });
  // no marker: a Devanagari answer is shown and read; an answer in English letters has nothing to read
  assert.deepEqual(Router.splitRomanHindi('आपका कैमरा ऑनलाइन है।'), { text: 'आपका कैमरा ऑनलाइन है।', speak: 'आपका कैमरा ऑनलाइन है।' });
  assert.deepEqual(Router.splitRomanHindi('Aapka camera online hai.'), { text: 'Aapka camera online hai.', speak: null });
  // English letters after the marker are never read aloud; an empty first part shows the Devanagari text
  assert.equal(Router.splitRomanHindi(`Theek hai.\n${M}\nTheek hai.`).speak, null);
  assert.deepEqual(Router.splitRomanHindi(`${M}\nठीक है।`), { text: 'ठीक है।', speak: 'ठीक है।' });
  assert.ok(!Router.splitRomanHindi(`Haan.\n${M}\nहाँ।\n${M}\nहाँ।`).speak.includes(M), 'a second marker is never read');
  assert.deepEqual(Router.splitRomanHindi(''), { text: '', speak: null });
});

test('Roman Hindi: the app language comes from the question, then the profile; bad codes are ignored', () => {
  assert.equal(Router.appLanguage('hi-Latn', 'en'), 'hi-Latn');
  assert.equal(Router.appLanguage(undefined, 'hi-Latn'), 'hi-Latn');
  assert.equal(Router.appLanguage('<script>', 'ur'), 'ur');
  assert.equal(Router.appLanguage('', ''), 'en');
  assert.equal(Router.isRomanHindi('hi-Latn'), true);
  assert.equal(Router.isRomanHindi('hi'), false);
  assert.ok(Router.ROMAN_HINDI_RULE.includes(Router.HINDI_MARK));
  assert.match(Router.ROMAN_HINDI_RULE, /English letters/);
  assert.match(Router.ROMAN_HINDI_RULE, /Devanagari Hindi/);
  assert.match(Router.ROMAN_HINDI_RULE, /112 stay/);
});
