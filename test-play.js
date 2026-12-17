'use strict';
// POST /api/play/verify with a MOCKED Google Play Developer API. No real call, no real key:
// the service account is a key pair made fresh inside this test (never saved), and every
// request to Google goes to the fake below, which also checks the JWT signature.
// Run: npm run test:play
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fakes = require('./test-support/fakes');
fakes.install();
const app = require('./index');
const play = require('./playVerify');
const { db } = fakes;

const DAY = 24 * 60 * 60 * 1000;
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const TEST_SA = { client_email: 'play-test@example.iam.test', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
const tok = uid => ({ authorization: `Bearer tok-${uid}` });
const call = (method, url, opts = {}) => app.request(method, url, opts);
const verify = (uid, productId, purchaseToken) => call('POST', '/api/play/verify', { headers: tok(uid), body: { productId, purchaseToken } });

// ---------- the fake Google ----------
const google = { subs: {}, products: {}, calls: [], loginCalls: 0, down: false };
function json(status, body) { return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) }; }
async function fakeFetch(url, opts = {}) {
  const u = String(url);
  google.calls.push((opts.method || 'GET') + ' ' + u.replace(/tokens\/[^/:]+/, 'tokens/<token>'));
  if (u === play.TOKEN_URL) {
    google.loginCalls++;
    const assertion = decodeURIComponent(String(opts.body).split('assertion=')[1] || '');
    const [h, b, s] = assertion.split('.');
    const okSig = crypto.createVerify('RSA-SHA256').update(h + '.' + b).verify(publicKey, Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
    const claims = JSON.parse(Buffer.from(b.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString());
    if (!okSig || claims.scope !== play.SCOPE || claims.iss !== TEST_SA.client_email) return json(401, {});
    return json(200, { access_token: 'test-access', expires_in: 3600 });
  }
  if (!u.startsWith(play.API)) throw new Error('unexpected outside call: ' + u);
  if ((opts.headers || {}).authorization !== 'Bearer test-access') return json(401, {});
  if (google.down) return json(503, {});
  const token = decodeURIComponent((u.match(/tokens\/([^/:]+)/) || [])[1] || '');
  if (u.endsWith(':acknowledge')) return json(200, {});
  if (u.includes('/subscriptionsv2/')) return google.subs[token] ? json(200, google.subs[token]) : json(404, {});
  if (u.includes('/purchases/products/')) return google.products[token] ? json(200, google.products[token]) : json(404, {});
  return json(404, {});
}
const sub = (state, productId, expiryMs, extra = {}) => ({
  subscriptionState: state, acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING',
  lineItems: [{ productId, expiryTime: new Date(expiryMs).toISOString(), autoRenewingPlan: { autoRenewEnabled: true } }], ...extra
});

const TOKEN_A = 'play-token-aaaaaaaaaaaa-1';
const TOKEN_B = 'play-token-bbbbbbbbbbbb-2';
let realFetch;
test.beforeEach(async () => {
  fakes.reset();
  google.subs = {}; google.products = {}; google.calls = []; google.down = false;
  realFetch = globalThis.fetch;
  globalThis.fetch = fakeFetch;
  process.env.PLAY_SERVICE_ACCOUNT_BASE64 = Buffer.from(JSON.stringify(TEST_SA)).toString('base64');
  await db.collection('users').doc('A').set({ uid: 'A', phone: '+919800000001', phoneVerified: true, created: 1 });
  await db.collection('users').doc('B').set({ uid: 'B', phone: '+919800000002', phoneVerified: true, created: 1 });
});
test.afterEach(() => { globalThis.fetch = realFetch; delete process.env.PLAY_SERVICE_ACCOUNT_BASE64; });
const user = async uid => (await db.collection('users').doc(uid).get()).data();

test('login is required; bad product ids and tokens are refused', async () => {
  assert.equal((await call('POST', '/api/play/verify', { body: { productId: 'cameras_1_monthly', purchaseToken: TOKEN_A } })).status, 401);
  for (const [p, t] of [['cameras_21_monthly', TOKEN_A], ['cameras_0_monthly', TOKEN_A], ['storage_20gb_30d', TOKEN_A], ['free_plan', TOKEN_A], ['cameras_1_monthly', 'short'], ['cameras_1_monthly', 'bad token with spaces!!'], ['cameras_1_monthly', 12345]]) {
    const r = await verify('A', p, t);
    assert.equal(r.status, 400, `${p} / ${t}`);
  }
  assert.equal(google.calls.length, 0, 'nothing was sent to Google');
});

test('product list (13 Dec): GET /api/play/products needs no login and is exactly what /api/play/verify accepts', async () => {
  const r = await call('GET', '/api/play/products');
  assert.equal(r.status, 200);
  assert.equal(r.body.maxCameras, 20);
  assert.deepEqual(r.body.packs.map(p => [p.id, p.gb, p.days, p.rupees]),
    [['storage_10gb_30d', 10, 30, 39], ['storage_50gb_30d', 50, 30, 189], ['storage_100gb_30d', 100, 30, 379], ['storage_500gb_30d', 500, 30, 1899]]);
  const ids = [];
  for (let n = 1; n <= r.body.maxCameras; n++) ids.push(`cameras_${n}_monthly`, `cameras_${n}_yearly`);
  ids.push(...r.body.packs.map(p => p.id));
  assert.equal(new Set(ids).size, 44);
  for (const id of ids) assert.ok(play.parseProduct(id), id);
  for (const bad of ['cameras_21_monthly', 'cameras_0_monthly', 'cameras_03_monthly', 'storage_20gb_30d', 'storage_10gb_7d']) assert.equal(play.parseProduct(bad), null, bad);
  // The same 44 ids as the app's built-in list (docs/PLAY_PRODUCTS_LIST.md), when the app folder is next to this one.
  const doc = require('path').join(__dirname, '..', 'docs', 'PLAY_PRODUCTS_LIST.md');
  const fs = require('fs');
  if (fs.existsSync(doc)) {
    const listed = [...fs.readFileSync(doc, 'utf8').matchAll(/^\|\s*\d+\s*\|\s*([a-z0-9_]+)\s*\|/gm)].map(m => m[1]);
    assert.deepEqual(new Set(listed), new Set(ids));
  }
  assert.equal(google.calls.length, 0, 'nothing was sent to Google');
});

test('the account must have a verified phone number', async () => {
  await db.collection('users').doc('A').set({ phoneVerified: false }, { merge: true });
  const r = await verify('A', 'cameras_1_monthly', TOKEN_A);
  assert.equal(r.status, 403);
  assert.match(r.body.error, /verify your phone/);
});

test('not configured on the server: 503, nothing changes', async () => {
  delete process.env.PLAY_SERVICE_ACCOUNT_BASE64;
  const r = await verify('A', 'cameras_1_monthly', TOKEN_A);
  assert.equal(r.status, 503);
  assert.equal((await user('A')).isPro, undefined);
});

test('active subscription: plan on until Google\'s expiry, acknowledged, JWT login signed', async () => {
  const exp = Date.now() + 30 * DAY;
  google.subs[TOKEN_A] = sub('SUBSCRIPTION_STATE_ACTIVE', 'cameras_3_monthly', exp);
  const r = await verify('A', 'cameras_3_monthly', TOKEN_A);
  assert.equal(r.status, 200);
  assert.equal(r.body.kind, 'plan');
  const u = await user('A');
  assert.equal(u.isPro, true);
  assert.equal(u.planExpiry, exp);
  assert.equal(u.cameraCount, 3);
  assert.equal(u.billingType, 'monthly');
  assert.equal(u.billingSource, 'play');
  assert.equal(u.playAutoRenew, true);
  assert.ok(google.calls.some(c => c.includes(':acknowledge')));
  assert.equal(google.loginCalls >= 1, true);
});

test('idempotent: the same token again does not double anything; a renewal moves the expiry', async () => {
  const exp1 = Date.now() + 30 * DAY;
  google.subs[TOKEN_A] = sub('SUBSCRIPTION_STATE_ACTIVE', 'cameras_1_yearly', exp1, { acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED' });
  assert.equal((await verify('A', 'cameras_1_yearly', TOKEN_A)).status, 200);
  assert.equal((await verify('A', 'cameras_1_yearly', TOKEN_A)).status, 200);
  assert.equal((await user('A')).planExpiry, exp1);
  const exp2 = exp1 + 365 * DAY; // renewed
  google.subs[TOKEN_A] = sub('SUBSCRIPTION_STATE_ACTIVE', 'cameras_1_yearly', exp2, { acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED' });
  assert.equal((await verify('A', 'cameras_1_yearly', TOKEN_A)).status, 200);
  assert.equal((await user('A')).planExpiry, exp2);
  assert.equal(google.calls.filter(c => c.includes(':acknowledge')).length, 0, 'already acknowledged');
  assert.equal(fakes.store.col('play_purchases').size, 1);
});

test('a token used by one account cannot be used by another', async () => {
  google.subs[TOKEN_A] = sub('SUBSCRIPTION_STATE_ACTIVE', 'cameras_1_monthly', Date.now() + 30 * DAY);
  assert.equal((await verify('A', 'cameras_1_monthly', TOKEN_A)).status, 200);
  const r = await verify('B', 'cameras_1_monthly', TOKEN_A);
  assert.equal(r.status, 409);
  assert.match(r.body.error, /another account/);
  assert.equal((await user('B')).isPro, undefined);
});

test('cancelled but paid period not over: plan stays on, auto-renew off', async () => {
  const exp = Date.now() + 10 * DAY;
  google.subs[TOKEN_A] = sub('SUBSCRIPTION_STATE_CANCELED', 'cameras_2_monthly', exp);
  assert.equal((await verify('A', 'cameras_2_monthly', TOKEN_A)).status, 200);
  const u = await user('A');
  assert.equal(u.isPro, true);
  assert.equal(u.playAutoRenew, false);
});

test('expired / on hold: plan turned off, 410', async () => {
  google.subs[TOKEN_A] = sub('SUBSCRIPTION_STATE_ACTIVE', 'cameras_1_monthly', Date.now() + 5 * DAY);
  await verify('A', 'cameras_1_monthly', TOKEN_A);
  google.subs[TOKEN_A] = sub('SUBSCRIPTION_STATE_ON_HOLD', 'cameras_1_monthly', Date.now() - DAY);
  const r = await verify('A', 'cameras_1_monthly', TOKEN_A);
  assert.equal(r.status, 410);
  assert.equal((await user('A')).isPro, false);
});

test('pending payment: 409, nothing given (the app does not complete it)', async () => {
  google.subs[TOKEN_A] = sub('SUBSCRIPTION_STATE_PENDING', 'cameras_1_monthly', Date.now() + 30 * DAY);
  const r = await verify('A', 'cameras_1_monthly', TOKEN_A);
  assert.equal(r.status, 409);
  assert.match(r.body.error, /pending/);
  assert.equal((await user('A')).isPro, undefined);
});

test('a token for another plan than the one claimed is refused', async () => {
  google.subs[TOKEN_A] = sub('SUBSCRIPTION_STATE_ACTIVE', 'cameras_1_monthly', Date.now() + 30 * DAY);
  const r = await verify('A', 'cameras_20_monthly', TOKEN_A);
  assert.equal(r.status, 409);
  assert.equal((await user('A')).isPro, undefined);
});

test('a website plan that lasts longer is kept', async () => {
  const web = Date.now() + 300 * DAY;
  await db.collection('users').doc('A').set({ isPro: true, planExpiry: web, billingSource: 'razorpay' }, { merge: true });
  google.subs[TOKEN_A] = sub('SUBSCRIPTION_STATE_ACTIVE', 'cameras_1_monthly', Date.now() + 30 * DAY);
  await verify('A', 'cameras_1_monthly', TOKEN_A);
  assert.equal((await user('A')).planExpiry, web);
});

test('storage pack: granted once per token; pending and refunded are refused', async () => {
  google.products[TOKEN_B] = { purchaseState: 0, acknowledgementState: 0, consumptionState: 0 };
  const before = (await call('GET', '/api/storage/status', { headers: tok('A') })).body.limit;
  const r1 = await verify('A', 'storage_10gb_30d', TOKEN_B);
  assert.equal(r1.status, 200);
  assert.equal(r1.body.already, false);
  const r2 = await verify('A', 'storage_10gb_30d', TOKEN_B);
  assert.equal(r2.body.already, true);
  const after = (await call('GET', '/api/storage/status', { headers: tok('A') })).body.limit;
  assert.equal(after - before, 10 * 1024 ** 3, 'exactly one 10 GB pack');
  google.products['play-token-pending-000003'] = { purchaseState: 2 };
  assert.equal((await verify('A', 'storage_50gb_30d', 'play-token-pending-000003')).status, 409);
  google.products['play-token-refund-0000004'] = { purchaseState: 1 };
  assert.equal((await verify('A', 'storage_50gb_30d', 'play-token-refund-0000004')).status, 410);
});

test('unknown token at Google: 400; Google down: 502; nothing changes', async () => {
  assert.equal((await verify('A', 'cameras_1_monthly', 'play-token-unknown-00005')).status, 400);
  google.down = true;
  google.subs[TOKEN_A] = sub('SUBSCRIPTION_STATE_ACTIVE', 'cameras_1_monthly', Date.now() + 30 * DAY);
  const r = await verify('A', 'cameras_1_monthly', TOKEN_A);
  assert.equal(r.status, 502);
  assert.equal((await user('A')).isPro, undefined);
  assert.ok(!JSON.stringify(r.body).includes(TOKEN_A), 'the token is not echoed');
});

test('plan change: the new plan replaces the old one; the old token never counts again', async () => {
  const exp = Date.now() + 30 * DAY;
  google.subs[TOKEN_A] = sub('SUBSCRIPTION_STATE_ACTIVE', 'cameras_2_monthly', exp);
  assert.equal((await verify('A', 'cameras_2_monthly', TOKEN_A)).status, 200);
  assert.equal((await user('A')).cameraCount, 2);
  google.subs[TOKEN_B] = sub('SUBSCRIPTION_STATE_ACTIVE', 'cameras_3_monthly', exp + DAY, { linkedPurchaseToken: TOKEN_A });
  assert.equal((await verify('A', 'cameras_3_monthly', TOKEN_B)).status, 200);
  let u = await user('A');
  assert.equal(u.cameraCount, 3);
  assert.equal(u.playProductId, 'cameras_3_monthly');
  const old = (await db.collection('play_purchases').doc(play.tokenKey(TOKEN_A)).get()).data();
  assert.equal(old.state, 'replaced');
  assert.equal(old.replacedBy, play.tokenKey(TOKEN_B));
  // The old token comes back later (restore): still active at Google, then ended. The account keeps 3 cameras.
  let r = await verify('A', 'cameras_2_monthly', TOKEN_A);
  assert.equal(r.status, 200);
  assert.equal(r.body.replaced, true);
  google.subs[TOKEN_A] = sub('SUBSCRIPTION_STATE_EXPIRED', 'cameras_2_monthly', Date.now() - 1000);
  r = await verify('A', 'cameras_2_monthly', TOKEN_A);
  assert.equal(r.status, 200, 'an ended old plan does not turn the new plan off');
  u = await user('A');
  assert.equal(u.isPro, true);
  assert.equal(u.cameraCount, 3);
  assert.equal(u.playPurchaseKey, play.tokenKey(TOKEN_B));
  assert.equal((await db.collection('play_purchases').doc(play.tokenKey(TOKEN_A)).get()).data().state, 'replaced');
});

test('plan change: an old token the server never saw is marked too; another account cannot use it', async () => {
  const exp = Date.now() + 30 * DAY;
  google.subs[TOKEN_B] = sub('SUBSCRIPTION_STATE_ACTIVE', 'cameras_3_yearly', exp, { linkedPurchaseToken: TOKEN_A });
  assert.equal((await verify('A', 'cameras_3_yearly', TOKEN_B)).status, 200);
  const mark = (await db.collection('play_purchases').doc(play.tokenKey(TOKEN_A)).get()).data();
  assert.equal(mark.state, 'replaced');
  assert.equal(mark.uid, 'A');
  assert.ok(!JSON.stringify(mark).includes(TOKEN_A), 'no plain token is stored');
  google.subs[TOKEN_A] = sub('SUBSCRIPTION_STATE_ACTIVE', 'cameras_1_monthly', exp);
  const r = await verify('A', 'cameras_1_monthly', TOKEN_A);
  assert.equal(r.status, 200);
  assert.equal(r.body.replaced, true);
  assert.equal((await user('A')).cameraCount, 3);
  assert.equal((await verify('B', 'cameras_1_monthly', TOKEN_A)).status, 409);
});

test('plan change: another account\'s old record is left alone', async () => {
  const exp = Date.now() + 30 * DAY;
  google.subs[TOKEN_A] = sub('SUBSCRIPTION_STATE_ACTIVE', 'cameras_1_monthly', exp);
  assert.equal((await verify('B', 'cameras_1_monthly', TOKEN_A)).status, 200);
  google.subs[TOKEN_B] = sub('SUBSCRIPTION_STATE_ACTIVE', 'cameras_2_monthly', exp, { linkedPurchaseToken: TOKEN_A });
  assert.equal((await verify('A', 'cameras_2_monthly', TOKEN_B)).status, 200);
  const rec = (await db.collection('play_purchases').doc(play.tokenKey(TOKEN_A)).get()).data();
  assert.equal(rec.uid, 'B');
  assert.equal(rec.state, 'grant');
  assert.equal(rec.replacedBy, undefined);
  assert.equal((await user('B')).cameraCount, 1);
});

test('daily job: a Play plan near its end is re-checked (renewed -> extended, expired -> off)', async () => {
  const soon = Date.now() + DAY;
  google.subs[TOKEN_A] = sub('SUBSCRIPTION_STATE_ACTIVE', 'cameras_1_monthly', soon);
  google.subs[TOKEN_B] = sub('SUBSCRIPTION_STATE_ACTIVE', 'cameras_2_monthly', soon);
  await verify('A', 'cameras_1_monthly', TOKEN_A);
  await verify('B', 'cameras_2_monthly', TOKEN_B);
  google.subs[TOKEN_A] = sub('SUBSCRIPTION_STATE_ACTIVE', 'cameras_1_monthly', soon + 30 * DAY); // renewed
  google.subs[TOKEN_B] = sub('SUBSCRIPTION_STATE_EXPIRED', 'cameras_2_monthly', Date.now() - 1000); // ended
  const r = await call('POST', '/api/cron/storage-cleanup', { headers: { 'x-cron-secret': fakes.TEST_ENV.CRON_SECRET } });
  assert.equal(r.status, 200);
  assert.deepEqual({ ...r.body.playCheck }, { checked: 2, renewed: 1, ended: 1, failed: 0 });
  assert.equal((await user('A')).planExpiry, soon + 30 * DAY);
  assert.equal((await user('B')).isPro, false);
});

test('M4: the purchase token is stored encrypted (plan) or not at all (pack); an old plain token still works and is replaced', async () => {
  google.subs[TOKEN_A] = sub('SUBSCRIPTION_STATE_ACTIVE', 'cameras_1_monthly', Date.now() + DAY);
  google.products[TOKEN_B] = { purchaseState: 0, acknowledgementState: 0, consumptionState: 0 };
  assert.equal((await verify('A', 'cameras_1_monthly', TOKEN_A)).status, 200);
  assert.equal((await verify('A', 'storage_10gb_30d', TOKEN_B)).status, 200);
  const all = JSON.stringify([...fakes.store.col('play_purchases').values()]);
  assert.ok(!all.includes(TOKEN_A) && !all.includes(TOKEN_B), 'no plain token is stored');
  const recs = [...fakes.store.col('play_purchases').values()];
  assert.ok(recs.find(r => r.kind === 'plan').tokenEnc, 'the plan token is kept encrypted for the daily check');
  assert.equal(recs.find(r => r.kind === 'pack').tokenEnc, undefined);
  // A record written before this change (plain token): the daily job still reads it and then stores it encrypted.
  const key = [...fakes.store.col('play_purchases').keys()].find(k => fakes.store.col('play_purchases').get(k).kind === 'plan');
  await db.collection('play_purchases').doc(key).set({ uid: 'A', productId: 'cameras_1_monthly', kind: 'plan', token: TOKEN_A });
  google.subs[TOKEN_A] = sub('SUBSCRIPTION_STATE_ACTIVE', 'cameras_1_monthly', Date.now() + 31 * DAY);
  const r = await call('POST', '/api/cron/storage-cleanup', { headers: { 'x-cron-secret': fakes.TEST_ENV.CRON_SECRET } });
  assert.equal(r.body.playCheck.renewed, 1);
  const after = (await db.collection('play_purchases').doc(key).get()).data();
  assert.equal(after.token, undefined);
  assert.ok(after.tokenEnc);
});

test('M4: account deletion removes the token and the account link; a pack is still never granted twice', async () => {
  google.subs[TOKEN_A] = sub('SUBSCRIPTION_STATE_ACTIVE', 'cameras_1_monthly', Date.now() + 30 * DAY);
  google.products[TOKEN_B] = { purchaseState: 0, acknowledgementState: 0, consumptionState: 0 };
  await verify('A', 'cameras_1_monthly', TOKEN_A);
  await verify('A', 'storage_10gb_30d', TOKEN_B);
  await require('./core').eraseUserData('A');
  const recs = [...fakes.store.col('play_purchases').values()];
  assert.equal(recs.length, 2, 'the records stay (one purchase, one grant)');
  for (const r of recs) { assert.equal(r.uid, null); assert.equal(r.token, undefined); assert.equal(r.tokenEnc, undefined); assert.ok(r.erasedAt); }
  // The same Google account restores the plan on a new account; the pack is not given again.
  assert.equal((await verify('B', 'cameras_1_monthly', TOKEN_A)).status, 200);
  assert.equal((await user('B')).isPro, true);
  const p = await verify('B', 'storage_10gb_30d', TOKEN_B);
  assert.equal(p.body.already, true);
});

test('reliability: a Google call that hangs stops after the time limit (no purchase check or daily job waits for ever)', async () => {
  const hang = (url, opts) => new Promise((resolve, reject) => opts.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); }));
  const api = play.createPlayApi({ fetchFn: hang, env: { PLAY_SERVICE_ACCOUNT_BASE64: process.env.PLAY_SERVICE_ACCOUNT_BASE64 }, timeoutMs: 50 });
  const t0 = Date.now();
  await assert.rejects(api.getSubscription(TOKEN_A), e => e.playStatus === 504 && e.code === 'GOOGLE_TIMEOUT');
  assert.ok(Date.now() - t0 < 2000);
  // Through the route: the customer gets the friendly 502 text, nothing is given.
  google.subs[TOKEN_A] = sub('SUBSCRIPTION_STATE_ACTIVE', 'cameras_1_monthly', Date.now() + 30 * DAY);
  const failing = async () => { const e = new Error('network down'); e.name = 'TypeError'; throw e; };
  const saved = globalThis.fetch; globalThis.fetch = failing;
  try {
    const r = await verify('A', 'cameras_1_monthly', TOKEN_A);
    assert.equal(r.status, 502);
    assert.equal((await user('A')).isPro, undefined);
  } finally { globalThis.fetch = saved; }
});

test('pure rules: product ids, decisions and the signed login', () => {
  assert.deepEqual(play.parseProduct('cameras_7_yearly'), { kind: 'plan', id: 'cameras_7_yearly', count: 7, billingType: 'yearly' });
  assert.deepEqual(play.parseProduct('storage_500gb_30d'), { kind: 'pack', id: 'storage_500gb_30d', gb: 500 });
  assert.equal(play.parseProduct('cameras_3_weekly'), null);
  assert.equal(play.subscriptionDecision(sub('SUBSCRIPTION_STATE_IN_GRACE_PERIOD', 'x', Date.now() + DAY), 'x', Date.now()).action, 'grant');
  assert.equal(play.subscriptionDecision(sub('SUBSCRIPTION_STATE_PAUSED', 'x', Date.now() + DAY), 'x', Date.now()).action, 'revoke');
  assert.equal(play.productDecision({ purchaseState: 0, acknowledgementState: 1 }).needsAck, false);
  const jwt = play.signedJwt({ email: TEST_SA.client_email, key: TEST_SA.private_key }, Date.now());
  assert.equal(jwt.split('.').length, 3);
  assert.equal(play.loadServiceAccount({ PLAY_SERVICE_ACCOUNT: 'not json' }), null);
  assert.equal(play.tokenKey(TOKEN_A).length, 64);
  assert.equal(play.linkedToken({ linkedPurchaseToken: TOKEN_A }), TOKEN_A);
  assert.equal(play.linkedToken({}), null);
  assert.equal(play.linkedToken({ linkedPurchaseToken: 'bad token!!' }), null);
  assert.equal(play.linkedToken(null), null);
});

test('product list: the owner can close buying with PLAY_PURCHASES_OPEN=false; the default is open (the app opens only with its own switch)', async () => {
  const old = process.env.PLAY_PURCHASES_OPEN;
  try {
    delete process.env.PLAY_PURCHASES_OPEN;
    assert.equal((await call('GET', '/api/play/products')).body.purchasesOpen, true);
    process.env.PLAY_PURCHASES_OPEN = 'false';
    const r = await call('GET', '/api/play/products');
    assert.equal(r.body.purchasesOpen, false);
    assert.equal(r.body.maxCameras, 20, 'the list is unchanged');
    process.env.PLAY_PURCHASES_OPEN = 'true';
    assert.equal((await call('GET', '/api/play/products')).body.purchasesOpen, true);
  } finally { if (old === undefined) delete process.env.PLAY_PURCHASES_OPEN; else process.env.PLAY_PURCHASES_OPEN = old; }
});
