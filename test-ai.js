'use strict';
// Tests for aiRules.js. Run: npm run test:ai   (Node's own test runner; no packages, no Firebase, no network,
// no real keys: the providers get a fake fetch and fake key strings).
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('./aiRules');

// Same rule as core.js getPrice (tested separately in the app's own price tests).
function getPrice(count, billingType) {
  const rate = count <= 2 ? 99 : count <= 5 ? 85 : count <= 9 ? 70 : 60;
  const yearly = String(billingType) === 'yearly';
  return { payable: count * rate * (yearly ? 11 : 1), days: yearly ? 365 : 30 };
}
const NOW = Date.UTC(2026, 11, 5);

test('question types: light, ordinary, deep; photos', () => {
  assert.equal(R.classify('What is a DVR?', false), 'light');
  assert.equal(R.classify('How many people came today?', false), 'ordinary'); // own data
  assert.equal(R.classify('mera footfall kaisa hai', false), 'ordinary');
  assert.equal(R.classify('Should I file an FIR for theft?', false), 'deep');
  assert.equal(R.classify('x'.repeat(700), false), 'deep');
  assert.equal(R.classify('a'.repeat(400), false), 'ordinary');
  assert.equal(R.classify('what is this', true), 'ordinary');
  assert.equal(R.classify('analyse this photo in detail', true), 'deep');
  assert.equal(R.classify('is this a police matter?', true), 'deep');
});

test('routing (support chat): Haiku first even for light questions; Gemini is only the fallback; no key -> Claude only', () => {
  assert.deepEqual(R.routePlan('light', false, true).map(s => s.kind), ['haiku', 'gemini']);
  assert.deepEqual(R.routePlan('light', false, false).map(s => s.kind), ['haiku']);
  assert.deepEqual(R.routePlan('ordinary', false, true).map(s => s.kind), ['haiku', 'gemini']);
  assert.deepEqual(R.routePlan('deep', false, true).map(s => s.kind), ['sonnet', 'gemini']);
  assert.deepEqual(R.routePlan('deep', false, false).map(s => s.kind), ['sonnet']);
});

test('photos never go to Gemini and use Haiku unless deep', () => {
  for (const key of [true, false]) {
    assert.deepEqual(R.routePlan('ordinary', true, key).map(s => s.kind), ['haiku']);
    assert.deepEqual(R.routePlan('deep', true, key).map(s => s.kind), ['sonnet']);
    assert.equal(R.routePlan('light', true, key).some(s => s.provider === 'gemini'), false);
  }
});

test('Gemini (live search) fails or hits its limit -> Claude Haiku answers', async () => {
  const calls = [];
  const out = await R.runPlan([{ provider: 'gemini', kind: 'gemini', search: true }, { provider: 'claude', kind: 'haiku' }], async step => {
    calls.push(step.kind);
    if (step.provider === 'gemini') throw Object.assign(new Error('quota'), { code: 'LIMIT' });
    return { text: 'from haiku', usage: { inputTokens: 1000, outputTokens: 100 } };
  });
  assert.deepEqual(calls, ['gemini', 'haiku']);
  assert.equal(out.kind, 'haiku');
  assert.equal(out.failed[0].code, 'LIMIT');
});

test('Claude fails -> Gemini once for text; photo with Claude down -> error', async () => {
  const calls = [];
  const out = await R.runPlan(R.routePlan('ordinary', false, true), async step => {
    calls.push(step.kind);
    if (step.provider === 'claude') throw Object.assign(new Error('down'), { code: 'HTTP_529' });
    return { text: 'from gemini', usage: {} };
  });
  assert.deepEqual(calls, ['haiku', 'gemini']);
  assert.equal(out.provider, 'gemini');
  await assert.rejects(R.runPlan(R.routePlan('ordinary', true, true), async () => { throw new Error('down'); }),
    e => e.failed.length === 1 && e.failed[0].provider === 'claude');
});

test('an empty answer counts as a failure; all failing throws (so the caller counts nothing)', async () => {
  await assert.rejects(R.runPlan(R.routePlan('light', false, true), async () => ({ text: '   ' })),
    e => e.failed.length === 2 && e.failed.every(f => f.code === 'EMPTY'));
});

test('cost in rupees from token counts', () => {
  const inr = R.USD_INR;
  assert.equal(R.costInr('sonnet', { inputTokens: 1e6, outputTokens: 0 }), 2 * inr);
  assert.equal(R.costInr('haiku', { inputTokens: 0, outputTokens: 1e6 }), 0.5 * inr);
  assert.ok(Math.abs(R.costInr('haiku', { inputTokens: 8000, outputTokens: 500 }) - (8000 * 0.1 + 500 * 0.5) / 1e6 * inr) < 0.0002);
  assert.equal(R.costInr('unknown', { inputTokens: 5 }), 0);
  assert.equal(R.costInr('gemini', null), 0);
});

test('customer cap = about a quarter of the daily plan price; free customers get the small free cap', () => {
  const close = (a, b) => assert.ok(Math.abs(a - b) < 0.011, `${a} vs ${b}`);
  close(R.customerCapInr({ isPro: true, planExpiry: NOW + 1e9, cameraCount: 1 }, NOW, getPrice), 99 / 30 * 0.25);
  close(R.customerCapInr({ isPro: true, planExpiry: NOW + 1e9, cameraCount: 10 }, NOW, getPrice), 600 / 30 * 0.25);
  close(R.customerCapInr({ isPro: true, planExpiry: NOW + 1e9, cameraCount: 1, billingType: 'yearly' }, NOW, getPrice), 99 * 11 / 365 * 0.25);
  assert.equal(R.customerCapInr({}, NOW, getPrice), R.FREE_DAILY_CAP_INR);
  assert.equal(R.customerCapInr({ isPro: true, planExpiry: NOW - 1 }, NOW, getPrice), R.FREE_DAILY_CAP_INR); // ended plan
  assert.equal(R.CAP_SHARE, 0.25);
});

test('caps: reached at the limit, app alert once at 80 percent', () => {
  assert.equal(R.customerCapReached(0.82, 0.83), false);
  assert.equal(R.customerCapReached(0.83, 0.83), true);
  assert.equal(R.globalCapReached(499, 500), false);
  assert.equal(R.globalCapReached(500, 500), true);
  assert.equal(R.shouldAlertGlobal(399, false, 500), false);
  assert.equal(R.shouldAlertGlobal(400, false, 500), true);
  assert.equal(R.shouldAlertGlobal(450, true, 500), false); // already sent today
  assert.match(R.CAP_REPLY, /come back tomorrow/);
});

test('cache key: same question in other words/case is the same; language and scope differ', () => {
  const a = R.cacheKey('wahab:1', 'en', 'How do I add a camera?');
  assert.equal(a, R.cacheKey('wahab:1', 'en', '  how do i ADD a camera '));
  assert.notEqual(a, R.cacheKey('wahab:1', 'hi', 'How do I add a camera?'));
  assert.notEqual(a, R.cacheKey('wahab:2', 'en', 'How do I add a camera?'));
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(R.cacheFresh({ reply: 'x', at: NOW }, NOW + 1000), true);
  assert.equal(R.cacheFresh({ reply: 'x', at: NOW }, NOW + R.CACHE_TTL_MS + 1), false);
  assert.equal(R.cacheFresh({ at: NOW }, NOW), false);
});

// ---- providers with a fake fetch (no network, fake key strings) ----
function fakeFetch(handler) {
  const seen = [];
  const f = async (url, opt) => { seen.push({ url, opt, body: JSON.parse(opt.body) }); return handler(url, opt); };
  f.seen = seen;
  return f;
}
const ok = json => ({ ok: true, status: 200, json: async () => json });

test('no Gemini key variable: Gemini is never called and reports not ready', async () => {
  const f = fakeFetch(() => ok({}));
  const p = R.makeProviders(f, { ANTHROPIC_API_KEY: 'test-only' });
  assert.equal(p.geminiReady(), false);
  await assert.rejects(p.gemini('sys', [], 'hi', 100), e => e.code === 'NO_KEY');
  assert.equal(f.seen.length, 0);
});

test('Gemini call: request shape, 429 becomes LIMIT, usage read', async () => {
  const f = fakeFetch(url => url.includes('generativelanguage')
    ? ok({ candidates: [{ content: { parts: [{ text: 'hello' }] } }], usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 7 } })
    : ok({}));
  const p = R.makeProviders(f, { GEMINI_API_KEY: 'test-only' });
  const out = await p.gemini('sys', [{ role: 'user', content: 'q1' }, { role: 'assistant', content: 'a1' }], 'q2', 400);
  assert.equal(out.text, 'hello');
  assert.deepEqual(out.usage, { inputTokens: 50, outputTokens: 7, searchCount: 0 });
  const b = f.seen[0].body;
  assert.deepEqual(b.contents.map(c => c.role), ['user', 'model', 'user']);
  assert.equal(b.generationConfig.maxOutputTokens, 400);
  assert.equal(f.seen[0].url.includes('test-only'), false, 'key is not in the URL');
  const lim = R.makeProviders(fakeFetch(() => ({ ok: false, status: 429 })), { GEMINI_API_KEY: 'test-only' });
  await assert.rejects(lim.gemini('s', [], 't', 10), e => e.code === 'LIMIT');
});

test('Claude call: model by kind, max tokens, image passed through, error has no body text', async () => {
  const f = fakeFetch(() => ok({ content: [{ type: 'text', text: 'seen' }], usage: { input_tokens: 900, output_tokens: 80 } }));
  const p = R.makeProviders(f, { ANTHROPIC_API_KEY: 'test-only' });
  const content = [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } }, { type: 'text', text: 'what?' }];
  const out = await p.callStep({ system: 's', history: [], content, text: 'what?', maxTokens: 800 })({ provider: 'claude', kind: 'haiku' });
  assert.equal(out.text, 'seen');
  assert.equal(f.seen[0].body.model, R.MODELS.haiku);
  assert.equal(f.seen[0].body.max_tokens, 800);
  assert.equal(f.seen[0].body.messages[0].content[0].type, 'image');
  const bad = R.makeProviders(fakeFetch(() => ({ ok: false, status: 500, text: async () => 'secret body' })), { ANTHROPIC_API_KEY: 'test-only' });
  await assert.rejects(bad.claude('sonnet', 's', [], 't', 10), e => e.code === 'HTTP_500' && !e.message.includes('secret'));
});
