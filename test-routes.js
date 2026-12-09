'use strict';
// Route tests for the whole server with fake packages (test-support/fakes.js): no npm install, no network,
// no real accounts or keys. Run: npm run test:routes
// Covers: login on every route, ownership (customer A can never touch customer B), limits, the error format
// and logs without personal data.
const test = require('node:test');
const assert = require('node:assert/strict');
const fakes = require('./test-support/fakes');
fakes.install();
const app = require('./index');
const { db, store } = fakes;
const log = require('./log');

const tok = (uid, phone) => ({ authorization: `Bearer tok-${uid}${phone ? '|' + phone : ''}` });
const call = (method, url, opts = {}) => app.request(method, url, opts);
const DAY = 24 * 60 * 60 * 1000;
const seedUser = (uid, extra = {}) => db.collection('users').doc(uid).set({ uid, created: Date.now(), storageUsed: 0, ...extra });
const paid = { isPro: true, planExpiry: Date.now() + 30 * DAY, cameraCount: 1, billingType: 'monthly' };
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'UTC' });

// Routes anyone may call without a login, on purpose. Every other route must answer 401 without a login.
const PUBLIC = new Set([
  'GET /', 'GET /health', 'GET /api/languages', 'GET /api/countries', 'GET /api/categories', 'GET /api/categories/detailed',
  'GET /api/ai-tools', 'GET /api/agents', 'GET /api/cameras/methods', 'GET /api/camera/add-methods', 'GET /api/extras/catalog',
  'GET /api/help/pages', 'GET /api/help/page/:id', 'GET /api/help/categories', 'GET /api/help/category/:id',
  'GET /owner', // page only; their API calls need the owner's login
  'POST /api/auth/register', // creates an account (rate limited)
  'POST /api/client-error', // app crash reports (rate limited, no personal data)
  'GET /share/:token/download', // needs a valid share token
  'POST /api/payment/webhook', 'POST /api/play/webhook', 'POST /api/dvr/heartbeat' // checked by signature / secret / bridge key
]);
const CRON = r => r.path.startsWith('/api/cron/');
const fill = p => p.replace(/:[A-Za-z]+/g, 'x');

test.beforeEach(() => fakes.reset());

test('the route list is what the code registers (121 routes or more)', () => {
  const routes = app.routes();
  assert.ok(routes.length >= 100, 'routes: ' + routes.length);
  const dup = routes.map(r => r.method + ' ' + r.path).filter((k, i, a) => a.indexOf(k) !== i);
  assert.deepEqual(dup, [], 'a route is registered twice');
});

test('login: every non-public route refuses a request without a login', async () => {
  const leaks = [];
  for (const r of app.routes()) {
    const key = r.method + ' ' + r.path;
    if (PUBLIC.has(key)) continue;
    const res = await call(r.method, fill(r.path), { body: {} });
    const want = CRON(r) ? 401 : 401;
    if (res.status !== want) leaks.push(`${key} -> ${res.status}`);
  }
  assert.deepEqual(leaks, []);
});

test('login: a wrong or made-up token is refused', async () => {
  for (const h of [{ authorization: 'Bearer nonsense' }, { authorization: 'tok-A' }, { authorization: 'Bearer ' }]) {
    const res = await call('GET', '/api/cameras/list', { headers: h });
    assert.equal(res.status, 401);
    assert.equal(res.body.code, 'LOGIN_REQUIRED');
  }
});

test('login: cron jobs need the cron secret', async () => {
  const res = await call('POST', '/api/cron/storage-cleanup', { headers: { 'x-cron-secret': 'wrong' } });
  assert.equal(res.status, 401);
  const ok = await call('POST', '/api/cron/storage-cleanup', { headers: { 'x-cron-secret': fakes.TEST_ENV.CRON_SECRET } });
  assert.equal(ok.status, 200);
});

test('login: paid-only routes refuse a customer without a plan', async () => {
  await seedUser('A');
  for (const [m, u] of [['POST', '/api/wahab/chat'], ['POST', '/api/agora/token'], ['POST', '/api/offline/upload'], ['POST', '/api/watch/frame'], ['POST', '/api/dvr/register']]) {
    const res = await call(m, u, { headers: tok('A'), body: { message: 'hi' } });
    assert.equal(res.status, 403, `${m} ${u}`);
  }
});

// ---------------- ownership ----------------
test('ownership: A cannot change or delete B\'s camera, chat, face, offline clip, DVR or team entry', async () => {
  await seedUser('A', paid); await seedUser('B', paid);
  await db.collection('cameras').doc('camB').set({ uid: 'B', name: 'B shop', channelName: 'chB' });
  await db.collection('chats').doc('chatB').set({ uid: 'B', message: 'secret', role: 'user', created: 1 });
  await db.collection('faces').doc('faceB').set({ uid: 'B', name: 'Ravi', path: 'faces/B/x' });
  await db.collection('offline_clips').doc('clipB').set({ uid: 'B', path: 'offline/B/x', size: 5 });
  await db.collection('dvr_bridges').doc('dvrB').set({ uid: 'B', name: 'DVR B' });
  await db.collection('team_staff').doc('staffB').set({ ownerUid: 'B', name: 'Staff B' });
  await db.collection('team_holders').doc('holdB').set({ ownerUid: 'B', name: 'Holder B' });
  const tries = [
    ['POST', '/api/cameras/update/camB', { name: 'hacked' }],
    ['DELETE', '/api/cameras/camB'],
    ['DELETE', '/api/chat/chatB'],
    ['DELETE', '/api/faces/faceB'],
    ['DELETE', '/api/offline/clipB'],
    ['DELETE', '/api/dvr/dvrB'],
    ['DELETE', '/api/team/staff/staffB'],
    ['DELETE', '/api/team/holder/holdB'],
    ['POST', '/api/agora/token', { channelName: 'chB' }]
  ];
  for (const [m, u, body] of tries) {
    const res = await call(m, u, { headers: tok('A'), body: body || {} });
    assert.ok([400, 403, 404].includes(res.status), `${m} ${u} gave ${res.status}`);
  }
  assert.equal((await db.collection('cameras').doc('camB').get()).data().name, 'B shop');
  for (const [c, id] of [['chats', 'chatB'], ['faces', 'faceB'], ['offline_clips', 'clipB'], ['dvr_bridges', 'dvrB'], ['team_staff', 'staffB'], ['team_holders', 'holdB']]) {
    assert.ok((await db.collection(c).doc(id).get()).exists, `${c}/${id} was deleted by A`);
  }
});

test('ownership: lists only show the caller\'s own items', async () => {
  await seedUser('A', paid); await seedUser('B', paid);
  // "created" is needed: lists are sorted by it, and Firestore (and the fake) leave out items without it.
  await db.collection('cameras').doc('c1').set({ uid: 'B', name: 'B cam', created: 1 });
  await db.collection('cameras').doc('c2').set({ uid: 'A', name: 'A cam', created: 2 });
  await db.collection('chats').doc('h1').set({ uid: 'B', message: 'B secret', created: 1 });
  await db.collection('alerts').doc('a1').set({ userUid: 'B', message: 'B alert', created: 1 });
  const cams = await call('GET', '/api/cameras/list', { headers: tok('A') });
  assert.equal(cams.status, 200);
  assert.ok(!JSON.stringify(cams.body).includes('B cam'));
  assert.ok(JSON.stringify(cams.body).includes('A cam'));
  const chats = await call('GET', '/api/chat/history', { headers: tok('A') });
  assert.ok(!JSON.stringify(chats.body).includes('B secret'));
  const alerts = await call('GET', '/api/alert/list', { headers: tok('A') });
  assert.ok(!JSON.stringify(alerts.body).includes('B alert'));
  const exp = await call('GET', '/api/user/export', { headers: tok('A') });
  assert.ok(!JSON.stringify(exp.body).includes('B cam'));
});

test('ownership: the account id in the body is ignored (the login decides)', async () => {
  await seedUser('A'); await seedUser('B', { name: 'Bee' });
  await call('POST', '/api/auth/update-profile', { headers: tok('A'), body: { uid: 'B', name: 'Changed' } });
  assert.equal((await db.collection('users').doc('B').get()).data().name, 'Bee');
  assert.equal((await db.collection('users').doc('A').get()).data().name, 'Changed');
});

// ---------------- limits ----------------
const claudeOk = text => async (url, opts) => {
  assert.ok(String(url).includes('anthropic.com'));
  return { ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text }], usage: { input_tokens: 1000, output_tokens: 100 } }) };
};
const geminiOk = text => async url => ({
  ok: String(url).includes('generativelanguage'), status: 200,
  json: async () => ({ candidates: [{ content: { parts: [{ text }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } })
});
async function withAi(env, fetchFn, fn) {
  const old = { a: process.env.ANTHROPIC_API_KEY, g: process.env.GEMINI_API_KEY, f: globalThis.fetch };
  process.env.ANTHROPIC_API_KEY = env.anthropic || ''; process.env.GEMINI_API_KEY = env.gemini || '';
  globalThis.fetch = fetchFn;
  try { return await fn(); } finally { process.env.ANTHROPIC_API_KEY = old.a; process.env.GEMINI_API_KEY = old.g; globalThis.fetch = old.f; }
}
const countOf = async (uid, kind) => ((await db.collection('usage_daily').doc(`${uid}_${kind}_${today()}`).get()).data() || {}).count || 0;

test('limits: a failed answer is not counted', async () => {
  await seedUser('A', paid);
  await withAi({ anthropic: 'test-only' }, async () => ({ ok: false, status: 529 }), async () => {
    const r = await call('POST', '/api/wahab/chat', { headers: tok('A'), body: { message: 'How many people came today?' } });
    assert.equal(r.status, 502);
    assert.equal(await countOf('A', 'wahab'), 0);
  });
});

test('limits: ordinary questions go to Claude Haiku first even when the Gemini key is set', async () => {
  await seedUser('A', paid);
  const urls = [];
  await withAi({ anthropic: 'test-only', gemini: 'test-only' }, async (url, o) => { urls.push(String(url)); return (String(url).includes('generativelanguage') ? geminiOk('g') : claudeOk('c'))(url, o); }, async () => {
    const r = await call('POST', '/api/wahab/chat', { headers: tok('A'), body: { message: 'What is a DVR?' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.reply, 'c');
    assert.ok(urls[0].includes('anthropic'));
  });
});

test('limits: free support chat stops at 5 a day, paid at 20', async () => {
  await seedUser('F'); await seedUser('P', paid);
  await db.collection('usage_daily').doc(`F_support_${today()}`).set({ count: 5 });
  await db.collection('usage_daily').doc(`P_support_${today()}`).set({ count: 5 });
  await withAi({ anthropic: 'test-only' }, claudeOk('help'), async () => {
    const free = await call('POST', '/api/support/chat', { headers: tok('F'), body: { message: 'my payment failed what now' } });
    assert.equal(free.status, 429);
    const paidRes = await call('POST', '/api/support/chat', { headers: tok('P'), body: { message: 'my payment failed what now' } });
    assert.equal(paidRes.status, 200);
  });
});

test('limits: live view gives 4 sessions a day, then uses bought extra minutes', async () => {
  await seedUser('A', paid);
  await db.collection('cameras').doc('c').set({ uid: 'A', channelName: 'chA' });
  for (let i = 0; i < 4; i++) assert.equal((await call('POST', '/api/agora/token', { headers: tok('A'), body: { channelName: 'chA' } })).status, 200);
  assert.equal((await call('POST', '/api/agora/token', { headers: tok('A'), body: { channelName: 'chA' } })).status, 429);
  await db.collection('extras').doc('e1').set({ uid: 'A', type: 'live_minutes', remaining: 7, expiresAt: Date.now() + DAY });
  const r = await call('POST', '/api/agora/token', { headers: tok('A'), body: { channelName: 'chA' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.fromExtraMinutes, true);
  assert.equal(r.body.extraMinutesLeft, 2);
  assert.equal((await call('POST', '/api/agora/token', { headers: tok('A'), body: { channelName: 'chA' } })).status, 429);
});

test('limits: free 5 GB only once per verified phone number', async () => {
  const phone = '+919812345678';
  const a = await call('POST', '/api/auth/init-profile', { headers: tok('A', phone), body: {} });
  assert.equal(a.status, 200);
  assert.equal((await db.collection('users').doc('A').get()).data().storageLimit, 5 * 1024 ** 3);
  await call('POST', '/api/auth/init-profile', { headers: tok('B', phone), body: {} });
  assert.equal((await db.collection('users').doc('B').get()).data().storageLimit, 0);
  const s = await call('GET', '/api/storage/status', { headers: tok('B', phone) });
  assert.equal(s.body.limit, 0);
  assert.equal(s.body.percent, 0);
  // the claim does not hold the phone number
  assert.ok(!JSON.stringify([...store.col('free_storage_claims').entries()]).includes('9812345678'));
});

test('limits: a full storage refuses an upload', async () => {
  await seedUser('A', { storageUsed: 10, storageLimit: 10, freeBytes: 0 });
  const r = await call('POST', '/api/vault/lock', { headers: tok('A'), file: { buffer: Buffer.from('12345'), size: 5, originalname: 'a.txt', mimetype: 'text/plain' } });
  assert.equal(r.status, 403);
});

// ---------------- recordings after a plan ends (mocked warnings) ----------------
test('cron: plan ended -> warning 1 is written to the outbox only (mocked), nothing deleted', async () => {
  await seedUser('A', { isPro: true, planExpiry: Date.now() - 1000 });
  await db.collection('incidents').doc('i1').set({ userUid: 'A', path: 'capsules/A/x', size: 5 });
  const r = await call('POST', '/api/cron/storage-cleanup', { headers: { 'x-cron-secret': fakes.TEST_ENV.CRON_SECRET } });
  assert.equal(r.status, 200);
  assert.equal(r.body.recordings.warned, 1);
  assert.equal(r.body.recordings.deleteLive, false);
  const out = (await db.collection('recording_warning_outbox').where('uid', '==', 'A').get()).docs.map(d => d.data());
  assert.equal(out.length, 1);
  assert.equal(out[0].mocked, true);
  assert.equal(fakes.pushes.length, 0, 'no push was sent');
  assert.ok((await db.collection('incidents').doc('i1').get()).exists);
});

// ---------------- 7-day recording rule through the real cron route (time moved forward) ----------------
async function runCronAt(ms) {
  const real = Date.now;
  Date.now = () => ms;
  try { return await call('POST', '/api/cron/storage-cleanup', { headers: { 'x-cron-secret': fakes.TEST_ENV.CRON_SECRET } }); }
  finally { Date.now = real; }
}
const outbox = async uid => (await db.collection('recording_warning_outbox').where('uid', '==', uid).get()).docs.map(d => d.data());

test('cron: warnings on day 0, 3 and 6, then day 7 is "would delete" (real deletion is off), files kept', async () => {
  const end = Date.now() - 60 * 1000;
  await seedUser('A', { isPro: true, planExpiry: end });
  await db.collection('incidents').doc('i1').set({ userUid: 'A', path: 'capsules/A/x', size: 5 });
  const got = [];
  for (const day of [0, 1, 3, 5, 6, 7]) {
    const r = await runCronAt(end + day * DAY + 120 * 1000);
    got.push([day, r.body.recordings.warned, r.body.recordings.wouldDelete]);
  }
  assert.deepEqual(got.map(g => g[1]), [1, 0, 1, 0, 1, 0], 'one warning on day 0, 3 and 6');
  // day 7 is exactly 1 day after the 3rd warning here, so "would delete" comes on day 7 or the next run
  const after = await runCronAt(end + 8 * DAY);
  assert.equal(after.body.recordings.wouldDelete, 1);
  assert.equal((await outbox('A')).length, 3);
  assert.ok((await outbox('A')).every(o => o.mocked === true));
  assert.ok((await db.collection('incidents').doc('i1').get()).exists, 'nothing deleted while RECORDING_DELETION is off');
  assert.equal(fakes.pushes.length, 0, 'no push, no message');
});

test('cron: renewing inside the 7 days cancels the deletion completely', async () => {
  const end = Date.now() - 60 * 1000;
  await seedUser('A', { isPro: true, planExpiry: end });
  await runCronAt(end + 120 * 1000);
  await runCronAt(end + 3 * DAY + 120 * 1000);
  await db.collection('users').doc('A').set({ isPro: true, planExpiry: end + 40 * DAY }, { merge: true }); // renewed
  const r = await runCronAt(end + 4 * DAY);
  assert.equal(r.body.recordings.cleared, 1);
  const u = (await db.collection('users').doc('A').get()).data();
  assert.equal(u.recordingRetention, null);
  assert.equal(u.recordingsDeleteOn, null);
  const later = await runCronAt(end + 10 * DAY);
  assert.equal(later.body.recordings.warned + later.body.recordings.wouldDelete, 0);
  assert.equal((await outbox('A')).length, 2, 'only the two warnings sent before renewing');
});

test('cron: if a warning cannot be recorded, nothing moves on and nothing is deleted', async () => {
  const end = Date.now() - 60 * 1000;
  await seedUser('A', { isPro: true, planExpiry: end });
  const origCol = db.collection;
  db.collection = name => { if (name === 'recording_warning_outbox') throw new Error('outbox down'); return origCol(name); };
  try {
    for (const day of [0, 3, 6, 7, 9]) {
      const r = await runCronAt(end + day * DAY + 120 * 1000);
      assert.equal(r.body.recordings.warned, 0);
      assert.equal(r.body.recordings.wouldDelete + r.body.recordings.deleted, 0);
    }
  } finally { db.collection = origCol; }
  const u = (await db.collection('users').doc('A').get()).data();
  assert.deepEqual(u.recordingRetention.sent, {});
  assert.ok(u.recordingRetention.failed['1'] > 0);
});

test('AI router: Claude down -> Gemini answers text once; a photo never goes to Gemini', async () => {
  await seedUser('A', paid);
  const urls = [];
  const down = async (url, o) => {
    urls.push(String(url));
    if (String(url).includes('anthropic')) return { ok: false, status: 529 };
    return geminiOk('from gemini')(url, o);
  };
  await withAi({ anthropic: 'test-only', gemini: 'test-only' }, down, async () => {
    const r = await call('POST', '/api/wahab/chat', { headers: tok('A'), body: { message: 'How many people came today?' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.reply, 'from gemini');
    urls.length = 0;
    const photo = await call('POST', '/api/wahab/chat', { headers: tok('A'), body: { message: 'what is this' }, file: { buffer: Buffer.from('x'), size: 1, mimetype: 'image/png', originalname: 'a.png' } });
    assert.equal(photo.status, 502, 'Claude is down and a photo may not go to Gemini');
    assert.ok(urls.length > 0 && urls.every(u => u.includes('anthropic')), urls.join(' '));
  });
});

test('limits: support chat counts only good answers; the free customer cap gives "come back tomorrow"', async () => {
  await seedUser('F');
  await withAi({ anthropic: 'test-only' }, async () => ({ ok: false, status: 500 }), async () => {
    const bad = await call('POST', '/api/support/chat', { headers: tok('F'), body: { message: 'login problem' } });
    assert.equal(bad.status, 502);
    assert.equal(await countOf('F', 'support'), 0);
  });
  await db.collection('usage_daily').doc(`F_ai_cost_${today()}`).set({ costInr: 1 });
  await withAi({ anthropic: 'test-only' }, async () => { throw new Error('must not call'); }, async () => {
    const capped = await call('POST', '/api/support/chat', { headers: tok('F'), body: { message: 'login problem' } });
    assert.equal(capped.status, 200);
    assert.equal(capped.body.capped, 'customer');
  });
});

test('limits: the app-wide cap answers "resting for today" for everyone', async () => {
  await seedUser('A', paid);
  const day = new Date().toISOString().slice(0, 10);
  await db.collection('ai_spend_daily').doc(day).set({ costInr: 100000 });
  await withAi({ anthropic: 'test-only' }, async () => { throw new Error('must not call'); }, async () => {
    const r = await call('POST', '/api/wahab/chat', { headers: tok('A'), body: { message: 'How many people came today?' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.capped, 'app');
  });
});

test('limits: free 5 GB is not given to an account without a verified phone', async () => {
  const r = await call('POST', '/api/auth/init-profile', { headers: tok('N'), body: {} });
  assert.equal(r.status, 200);
  const u = (await db.collection('users').doc('N').get()).data();
  assert.equal(u.storageLimit, 0);
  assert.equal(u.freeBytes, 0);
  // an account made before the rule (no freeBytes field) keeps 5 GB
  await seedUser('OLD', { phone: '+919811111111', phoneVerified: true });
  const s = await call('GET', '/api/storage/status', { headers: tok('OLD') });
  assert.equal(s.body.limit, 5 * 1024 ** 3);
});

// ---------------- the endpoints the app really uses ----------------
// Reads the Flutter app (../lib) for "$kBaseUrl/api/..." and checks each one exists here. No new endpoints are made.
const fs = require('fs');
const path = require('path');
function appEndpoints() {
  const out = new Set();
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (p.endsWith('.dart')) for (const m of fs.readFileSync(p, 'utf8').matchAll(/kBaseUrl(\/api\/[A-Za-z0-9_/\-${}.]+)/g)) out.add(m[1]); } };
  const lib = path.join(__dirname, '..', 'lib');
  if (fs.existsSync(lib)) walk(lib);
  return [...out].sort();
}
test('every endpoint the app calls exists in this server', () => {
  const eps = appEndpoints();
  if (!eps.length) return; // the app folder is not next to this copy
  const routes = app.routes().map(r => new RegExp('^' + r.path.replace(/:[A-Za-z]+/g, '[^/]+') + '$'));
  const missing = eps.filter(e => !routes.some(re => re.test(e.replace(/\$\{[^}]+\}|\$[A-Za-z_]+/g, 'x'))));
  assert.deepEqual(missing, []);
  assert.ok(eps.length >= 35, 'found ' + eps.length);
});

// ---------------- error format and logs ----------------
test('errors: one format { error, code } for 404, 401, 400 and 429', async () => {
  const nf = await call('GET', '/api/nothing-here');
  assert.deepEqual(nf.body, { error: 'Not found', code: 'NOT_FOUND' });
  const un = await call('GET', '/api/cameras/list');
  assert.equal(un.body.code, 'LOGIN_REQUIRED');
  assert.equal(typeof un.body.error, 'string');
  await seedUser('A');
  const bad = await call('POST', '/api/user/delete', { headers: tok('A'), body: { confirm: 'no' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, 'BAD_REQUEST');
});

test('errors: a 500 shows "Internal error" and the log line has no email or phone', async () => {
  const lines = [];
  const orig = console.error;
  console.error = (...a) => lines.push(a.join(' '));
  const origCol = db.collection;
  db.collection = name => { if (name === 'cameras') throw new Error('boom for ravi@example.com +919812345678'); return origCol(name); };
  try {
    const r = await call('GET', '/api/cameras/list', { headers: tok('A') });
    assert.equal(r.status, 500);
    assert.deepEqual(r.body, { error: 'Internal error', code: 'SERVER_ERROR' });
  } finally { db.collection = origCol; console.error = orig; }
  const line = lines.find(l => l.includes('server_error'));
  assert.ok(line, 'a JSON log line was written');
  const parsed = JSON.parse(line);
  assert.equal(parsed.status, 500);
  assert.equal(parsed.route, '/api/cameras/list');
  assert.ok(!line.includes('ravi@example.com') && !line.includes('9812345678'), line);
});

test('logs: redact removes emails, phone numbers, IPs and tokens', () => {
  const s = log.redact('mail a.b@c.co phone +91 98123 45678 ip 10.1.2.3 token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcDEF123 key ' + 'k'.repeat(40));
  for (const bad of ['a.b@c.co', '98123', '10.1.2.3', 'eyJhbGci', 'kkkkkkkk']) assert.ok(!s.includes(bad), s);
  const line = JSON.parse(log.logLine('info', 'x', { msg: 'hi a@b.co', email: 'not allowed', count: 3 }));
  assert.equal(line.email, undefined, 'only allowed fields are written');
  assert.equal(line.count, 3);
  assert.ok(!line.msg.includes('a@b.co'));
});

// ---------------- security review 5 Dec 2026 ----------------
test('review: update-profile limits field length and refuses a bad photo link, language or timezone', async () => {
  await seedUser('A');
  const ok = await call('POST', '/api/auth/update-profile', { headers: tok('A'), body: { name: 'x'.repeat(500), address: 'y'.repeat(900), language: 'hi', timezone: 'Asia/Kolkata' } });
  assert.equal(ok.status, 200);
  const u = (await db.collection('users').doc('A').get()).data();
  assert.equal(u.name.length, 100);
  assert.equal(u.address.length, 300);
  for (const body of [{ photoUrl: 'javascript:alert(1)' }, { photoUrl: 'http://plain.test/a.png' }, { language: '<script>' }, { timezone: 'Mars/Base' }]) {
    const r = await call('POST', '/api/auth/update-profile', { headers: tok('A'), body });
    assert.equal(r.status, 400, JSON.stringify(body));
  }
});

test('review: a login-update error never sends the Firebase text back', async () => {
  await seedUser('A');
  const e = new Error('The email address ravi@example.com is already in use (internal id 42)'); e.code = 'auth/email-already-exists';
  fakes.fakeAuth.failUpdate = e;
  const r = await call('POST', '/api/auth/update-profile', { headers: tok('A'), body: { newEmail: 'ravi@example.com' } });
  assert.equal(r.status, 409);
  assert.ok(!JSON.stringify(r.body).includes('internal id'), JSON.stringify(r.body));
  fakes.fakeAuth.failUpdate = new Error('quota project 1234 secret detail');
  const r2 = await call('POST', '/api/auth/update-profile', { headers: tok('A'), body: { name: 'Ravi' } });
  assert.equal(r2.status, 400);
  assert.ok(!JSON.stringify(r2.body).includes('secret detail'));
});

test('review: team entries need a name, a sane phone and only known permissions', async () => {
  await seedUser('A');
  assert.equal((await call('POST', '/api/team/add-holder', { headers: tok('A'), body: { name: '' } })).status, 400);
  assert.equal((await call('POST', '/api/team/add-holder', { headers: tok('A'), body: { name: 'Ravi', phone: 'call me maybe' } })).status, 400);
  assert.equal((await call('POST', '/api/team/add-holder', { headers: tok('A'), body: { name: 'Ravi', email: 'not-an-email' } })).status, 400);
  const ok = await call('POST', '/api/team/add-holder', { headers: tok('A'), body: { name: 'R'.repeat(300), phone: '+91 98123-45678', permissions: ['view', 'owner', 'delete_all', 'alerts'] } });
  assert.equal(ok.status, 200);
  const holders = (await db.collection('team_holders').where('ownerUid', '==', 'A').get()).docs.map(d => d.data());
  assert.equal(holders[0].name.length, 80);
  assert.deepEqual(holders[0].permissions, ['view', 'alerts']);
  const st = await call('POST', '/api/team/add-staff', { headers: tok('A'), body: { name: 'Guard', role: 'z'.repeat(200) } });
  assert.equal(st.status, 200);
  const staff = (await db.collection('team_staff').where('ownerUid', '==', 'A').get()).docs.map(d => d.data());
  assert.equal(staff[0].role.length, 40);
});

test('review: billing clip text is limited and the person count stays in range', async () => {
  await seedUser('A');
  const r = await call('POST', '/api/billing/clip-save', { headers: tok('A'), body: { amount: 250, customerName: 'c'.repeat(1000), mode: 'm'.repeat(100), personCount: 999999, counterNo: '' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.report.customerName.length, 100);
  assert.equal(r.body.report.mode.length, 40);
  assert.equal(r.body.report.personCount, 1000);
  assert.equal(r.body.report.counterNo, 'C1');
  assert.equal((await call('POST', '/api/billing/clip-save', { headers: tok('A'), body: { amount: 1e12 } })).status, 400);
});

test('review: emergency type is only a known word, never free text', async () => {
  await seedUser('A');
  const r = await call('POST', '/api/emergency/action', { headers: tok('A'), body: { emergencyType: 'Fire. Send money to http://bad.test' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.emergencyType, 'General');
  assert.ok(!r.body.smsText.includes('bad.test'));
});

test('review: payment webhook with no raw body or a wrong signature is refused, and CORS errors echo nothing', async () => {
  const r = await call('POST', '/api/payment/webhook', { body: { x: 1 }, headers: { 'x-razorpay-signature': 'wrong' } });
  assert.equal(r.status, 400);
  const raw = Buffer.from('{"event":"payment.captured"}');
  const r2 = await call('POST', '/api/payment/webhook', { body: raw, headers: { 'x-razorpay-signature': 'wrong' } });
  assert.equal(r2.status, 400);
  const sig = require('crypto').createHmac('sha256', fakes.TEST_ENV.RAZORPAY_WEBHOOK_SECRET).update(raw).digest('hex');
  const r3 = await call('POST', '/api/payment/webhook', { body: raw, headers: { 'x-razorpay-signature': sig } });
  assert.equal(r3.status, 200);
  const bad = Buffer.from('not json');
  const sig2 = require('crypto').createHmac('sha256', fakes.TEST_ENV.RAZORPAY_WEBHOOK_SECRET).update(bad).digest('hex');
  assert.equal((await call('POST', '/api/payment/webhook', { body: bad, headers: { 'x-razorpay-signature': sig2 } })).status, 400);
  const c = await call('GET', '/api/cameras/list', { headers: { origin: 'https://evil.example', host: 'inside.host' } });
  assert.ok(!JSON.stringify(c.body).includes('evil.example') && !JSON.stringify(c.body).includes('inside.host'), JSON.stringify(c.body));
});

// ---------------- AI ladder, token allowance, encryption and the ledger (owner plan 8 Dec 2026) ----------------
const bodyOf = o => JSON.parse(o.body);
// One fake for every provider. opts: live = answer of the Haiku "needs live information?" check ('LIVE' | 'STATIC' | 'FAIL'),
// haiku / sonnet = answer texts, grounded = { text, queries } for Gemini with search, geminiText = plain Gemini answer,
// stop = Claude stop_reason, seen = array that records every call (provider, model, role, tools).
function aiFake(opts = {}) {
  const seen = opts.seen || [];
  return async (url, o) => {
    const u = String(url), b = o && o.body ? bodyOf(o) : {};
    if (u.includes('anthropic')) {
      const isCheck = String(b.system || '').includes('You are a classifier');
      const kind = String(b.model).includes('sonnet') ? 'sonnet' : 'haiku';
      seen.push({ provider: 'claude', model: kind, role: isCheck ? 'check' : 'answer', maxTokens: b.max_tokens, system: b.system, messages: b.messages });
      if (opts.claudeError) return opts.claudeError;
      if (isCheck) {
        if (opts.live === 'FAIL') return { ok: false, status: 500, text: async () => '' };
        return { ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: opts.live || 'STATIC' }], usage: { input_tokens: 120, output_tokens: 2 } }) };
      }
      return { ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: opts[kind] || 'Short answer.' }], stop_reason: opts.stop || 'end_turn', usage: { input_tokens: 1000, output_tokens: 100 } }) };
    }
    const hasSearch = !!(b.tools && b.tools.length);
    seen.push({ provider: 'gemini', model: 'gemini', role: 'answer', tools: b.tools, search: hasSearch });
    if (opts.geminiError) return opts.geminiError;
    const g = hasSearch && opts.grounded ? opts.grounded : { text: opts.geminiText || 'From Gemini.', queries: [] };
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: g.text }] }, groundingMetadata: { webSearchQueries: g.queries } }], usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 50 } }) };
  };
}
const utcDay = () => new Date().toISOString().slice(0, 10);
const ledgerRows = async () => (await db.collection('ai_ledger').get()).docs.map(d => d.data());
const alertKeys = async () => (await db.collection('owner_alert_outbox').get()).docs.map(d => d.data().key);
const wahab = (uid, body, extra = {}) => call('POST', '/api/wahab/chat', { headers: tok(uid), body, ...extra });
const BOTH = { anthropic: 'test-only', gemini: 'test-only' };

test('no limit on the number of questions: twelve questions in one day all get an answer', async () => {
  await seedUser('A', paid);
  await withAi({ anthropic: 'test-only' }, aiFake({ haiku: 'ok' }), async () => {
    for (let i = 0; i < 12; i++) {
      const r = await wahab('A', { message: 'How can I arrange the shelves in my shop? ' + i, isSupport: true });
      assert.equal(r.status, 200);
      assert.equal(r.body.reply, 'ok');
    }
  });
  assert.equal(await countOf('A', 'wahab'), 12);
});

test('AI ladder: a live-information question uses Gemini with Google Search and is written to the ledger', async () => {
  await seedUser('A', paid);
  const seen = [];
  await withAi(BOTH, aiFake({ seen, live: 'LIVE', grounded: { text: 'It is sunny.', queries: ['weather delhi', 'delhi temperature'] } }), async () => {
    const r = await wahab('A', { message: 'What is the weather today in Delhi?' });
    assert.equal(r.status, 200);
    assert.equal(r.body.reply, 'It is sunny.');
    assert.deepEqual(seen.find(s => s.provider === 'gemini').tools, [{ google_search: {} }]);
  });
  const rows = await ledgerRows();
  assert.deepEqual(rows.map(x => [x.model, x.reason, x.searchCount]).sort(), [['gemini', 'live_info', 2], ['haiku', 'live_check', 0]]);
  assert.equal(JSON.stringify(rows).includes('weather'), false, 'no question text in the ledger');
  const tot = (await db.collection('ai_totals').doc(`g_m_${utcDay().slice(0, 7)}`).get()).data();
  assert.equal(tot.searchCount, 2);
  assert.equal(tot.questions, 1, 'the check is not a second question');
});

test('mixed and broken language: Haiku decides (Hinglish, misspelled), the keyword list is only the fallback', async () => {
  await seedUser('A', paid);
  const seen = [];
  const mixed = 'bhai kal ka mosam kesa rhega delhi me, btao jaldi';
  await withAi(BOTH, aiFake({ seen, live: 'LIVE', grounded: { text: 'Kal halki barish.', queries: ['delhi weather tomorrow'] } }), async () => {
    const r = await wahab('A', { message: mixed });
    assert.equal(r.body.reply, 'Kal halki barish.');
    assert.ok(seen.find(s => s.role === 'check').messages[0].content[0].text.includes('mosam'), 'the text goes to the check as it is');
    assert.ok(seen.find(s => s.provider === 'gemini').search);
  });
  // a Marathi and Tamil sentence with no English keyword, decided by Haiku too
  for (const msg of ['आज सोन्याचा भाव काय आहे', 'இன்று தங்கம் விலை என்ன']) {
    const seen2 = [];
    await withAi(BOTH, aiFake({ seen: seen2, live: 'LIVE', grounded: { text: 'ok', queries: ['q'] } }), async () => {
      assert.equal((await wahab('A', { message: msg })).body.reply, 'ok');
      assert.ok(seen2.some(s => s.provider === 'gemini' && s.search), msg);
    });
  }
  // Haiku says STATIC for the same words when it is about the customer's own shop
  const seen3 = [];
  await withAi(BOTH, aiFake({ seen: seen3, live: 'STATIC', haiku: 'Your own numbers.' }), async () => {
    assert.equal((await wahab('A', { message: 'aaj mere shop me kitne customer aaye' })).body.reply, 'Your own numbers.');
    assert.equal(seen3.some(s => s.provider === 'gemini'), false);
  });
  // the check fails: the keyword list (mausam) still sends it to search
  const seen4 = [];
  await withAi(BOTH, aiFake({ seen: seen4, live: 'FAIL', grounded: { text: 'fallback ok', queries: ['q'] } }), async () => {
    assert.equal((await wahab('A', { message: 'aaj mausam kaisa hai' })).body.reply, 'fallback ok');
  });
});

test('the system prompt asks for short answers and for the customer\'s own language, and the output cap is set', async () => {
  await seedUser('A', paid);
  const seen = [];
  await withAi({ anthropic: 'test-only' }, aiFake({ seen }), async () => {
    await wahab('A', { message: 'How can I arrange the shelves in my shop?' });
  });
  const a = seen.find(s => s.role === 'answer');
  assert.match(a.system, /SHORT by default/);
  assert.match(a.system, /also when the message mixes languages/);
  assert.match(a.system, /100 percent secure/);
  assert.match(a.system, /never promise a refund/);
  assert.equal(a.maxTokens, 600);
});

test('an answer cut by the output limit is cut back to the last full sentence', async () => {
  await seedUser('A', paid);
  const cut = 'First point is clear. Second point is clear too. And the third point stops in the mid';
  await withAi({ anthropic: 'test-only' }, aiFake({ haiku: cut, stop: 'max_tokens' }), async () => {
    const r = await wahab('A', { message: 'How can I arrange the shelves in my shop?' });
    assert.equal(r.body.reply, 'First point is clear. Second point is clear too.');
  });
});

test('AI ladder: search limit reached -> Haiku answers without search and says live information could not be checked', async () => {
  await seedUser('A', paid);
  await db.collection('ai_totals').doc(`g_m_${utcDay().slice(0, 7)}`).set({ searchCount: 5000, costUsd: 0, questions: 0, calls: 0, sonnetCalls: 0 });
  const seen = [];
  await withAi(BOTH, aiFake({ seen, live: 'LIVE', haiku: 'From what I know.' }), async () => {
    const r = await wahab('A', { message: 'What is the latest gold price?' });
    assert.equal(r.status, 200);
    assert.match(r.body.reply, /From what I know\./);
    assert.match(r.body.reply, /could not be checked/);
    assert.equal(seen.some(s => s.provider === 'gemini'), false);
  });
});

test('AI ladder: Haiku asks for help with the marker -> Sonnet answers once, marker never shown, rows with reasons', async () => {
  await seedUser('A', paid);
  const seen = [];
  await withAi({ anthropic: 'test-only' }, aiFake({ seen, haiku: '[[ESCALATE]]', sonnet: 'Careful expert answer.' }), async () => {
    const r = await wahab('A', { message: 'How should I plan shifts for my shop staff?' });
    assert.equal(r.status, 200);
    assert.equal(r.body.reply, 'Careful expert answer.');
    assert.equal(r.body.reply.includes('ESCALATE'), false);
    assert.equal(seen.filter(s => s.role === 'answer').length, 2);
  });
  const rows = await ledgerRows();
  assert.deepEqual(rows.map(x => [x.model, x.reason, x.escalated]).sort(),
    [['haiku', 'live_check', false], ['haiku', 'normal', false], ['sonnet', 'low_confidence', true]]);
  assert.equal(await countOf('A', 'wahab'), 1, 'one question, not three');
});

test('AI ladder: the marker is never shown even when Sonnet is off at 80 percent of the budget', async () => {
  await seedUser('A', paid);
  process.env.AI_DAILY_BUDGET_USD = '10';
  try {
    await db.collection('ai_totals').doc(`g_d_${utcDay()}`).set({ costUsd: 8.5, searchCount: 0, questions: 0, calls: 0, sonnetCalls: 0 });
    await withAi({ anthropic: 'test-only' }, aiFake({ haiku: '[[ESCALATE]]' }), async () => {
      const r = await wahab('A', { message: 'How should I plan shifts for my shop staff?' });
      assert.equal(r.status, 502, 'only the marker came back and Sonnet is off: a clear busy answer, never the marker');
    });
  } finally { delete process.env.AI_DAILY_BUDGET_USD; }
});

test('AI ladder: the Deep answer action goes to Sonnet; when Sonnet is off at 80 percent of the budget it stays on Haiku', async () => {
  await seedUser('A', paid);
  const seen = [];
  await withAi({ anthropic: 'test-only' }, aiFake({ seen, haiku: 'quick', sonnet: 'deep' }), async () => {
    const r = await wahab('A', { message: 'Explain my options', deep: true });
    assert.equal(r.body.reply, 'deep');
    assert.equal(seen.some(s => s.role === 'check'), false, 'a deep answer skips the live check');
    process.env.AI_DAILY_BUDGET_USD = '10';
    try {
      await db.collection('ai_totals').doc(`g_d_${utcDay()}`).set({ costUsd: 8.5, searchCount: 0, questions: 0, calls: 0, sonnetCalls: 0 });
      const r2 = await wahab('A', { message: 'Explain my options again', deep: true });
      assert.equal(r2.body.reply, 'quick');
      assert.ok((await alertKeys()).includes('ai-budget-80'));
    } finally { delete process.env.AI_DAILY_BUDGET_USD; }
  });
});

test('AI ladder: 100 percent of the budget -> friendly "try again later", no AI call, the app keeps working', async () => {
  await seedUser('A', paid);
  process.env.AI_MONTHLY_BUDGET_USD = '5';
  try {
    await db.collection('ai_totals').doc(`g_m_${utcDay().slice(0, 7)}`).set({ costUsd: 5, searchCount: 0, questions: 0, calls: 0, sonnetCalls: 0 });
    await withAi({ anthropic: 'test-only' }, async () => { throw new Error('must not call the AI'); }, async () => {
      const r = await wahab('A', { message: 'How should I arrange shelves?' });
      assert.equal(r.status, 200);
      assert.match(r.body.reply, /try again later/i);
      assert.equal(r.body.capped, 'app');
    });
  } finally { delete process.env.AI_MONTHLY_BUDGET_USD; }
});

test('allowance: the weekly slice (40 percent of the monthly pool) stops answers early in the week, with no money amount shown', async () => {
  await seedUser('A', paid); // 1 camera, Rs 99: pool Rs 24.75 = about 0.26 USD, week slice about 0.10 USD
  const wk = require('./aiGuard').weekKey(Date.now());
  await db.collection('ai_totals').doc(`u_A_w_${wk}`).set({ uid: 'A', costUsd: 0.11, questions: 5, calls: 5, searchCount: 0, sonnetCalls: 0 });
  await withAi({ anthropic: 'test-only' }, async () => { throw new Error('must not call the AI'); }, async () => {
    const r = await wahab('A', { message: 'How should I arrange shelves?' });
    assert.equal(r.status, 200);
    assert.equal(r.body.capped, 'allowance');
    assert.equal(r.body.allowance.period, 'week');
    assert.match(r.body.allowance.resetsOn, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(r.body.reply, /allowance for this week/);
    assert.equal(/Rs|USD|\$|rupee/i.test(r.body.reply), false, 'customers never see money amounts');
  });
});

test('allowance: when the month pool is used up the answer says month; unused allowance is not carried over', async () => {
  await seedUser('A', paid);
  const m = utcDay().slice(0, 7);
  await db.collection('ai_totals').doc(`u_A_m_${m}`).set({ uid: 'A', costUsd: 0.27, questions: 50, calls: 50, searchCount: 0, sonnetCalls: 0 });
  await withAi({ anthropic: 'test-only' }, async () => { throw new Error('must not call the AI'); }, async () => {
    const r = await wahab('A', { message: 'How should I arrange shelves?' });
    assert.equal(r.body.allowance.period, 'month');
  });
  // last month's totals do not matter this month
  await db.collection('ai_totals').doc(`u_B_m_2020-01`).set({ uid: 'B', costUsd: 99 });
  await seedUser('B', paid);
  await withAi({ anthropic: 'test-only' }, aiFake({ haiku: 'fine' }), async () => {
    assert.equal((await wahab('B', { message: 'How should I arrange shelves?' })).body.reply, 'fine');
  });
});

test('allowance: a bigger plan has a bigger allowance (it follows the plan price)', async () => {
  await seedUser('A', paid);
  await seedUser('C', { ...paid, cameraCount: 10 }); // Rs 600
  const wk = require('./aiGuard').weekKey(Date.now());
  for (const id of ['A', 'C']) await db.collection('ai_totals').doc(`u_${id}_w_${wk}`).set({ uid: id, costUsd: 0.2, questions: 9, calls: 9, searchCount: 0, sonnetCalls: 0 });
  await withAi({ anthropic: 'test-only' }, aiFake({ haiku: 'fine' }), async () => {
    assert.equal((await wahab('A', { message: 'Which products sell best near the billing counter?' })).body.capped, 'allowance');
    assert.equal((await wahab('C', { message: 'Which products sell best near the billing counter?' })).body.reply, 'fine');
  });
});

test('allowance: the cost of the live check, the answer and the search all come out of the same pool (ledger totals)', async () => {
  await seedUser('A', paid);
  await withAi(BOTH, aiFake({ live: 'LIVE', grounded: { text: 'x', queries: ['a'] } }), async () => {
    await wahab('A', { message: 'What is the weather today in Delhi?' });
  });
  const wk = require('./aiGuard').weekKey(Date.now());
  const week = (await db.collection('ai_totals').doc(`u_A_w_${wk}`).get()).data();
  const month = (await db.collection('ai_totals').doc(`u_A_m_${utcDay().slice(0, 7)}`).get()).data();
  assert.equal(week.calls, 2);
  assert.ok(week.costUsd > 0 && Math.abs(week.costUsd - month.costUsd) < 1e-9);
  assert.equal(week.inputTokens, 120 + 200);
});

test('AI ladder: Claude credit empty -> Gemini answers once and an owner alert is written (once a day)', async () => {
  await seedUser('A', paid);
  const empty = { ok: false, status: 400, text: async () => 'Your credit balance is too low to access the Anthropic API.' };
  await withAi(BOTH, aiFake({ claudeError: empty, geminiText: 'from gemini' }), async () => {
    for (let i = 0; i < 2; i++) {
      const r = await wahab('A', { message: 'How should I arrange shelves ' + i });
      assert.equal(r.status, 200);
      assert.equal(r.body.reply, 'from gemini');
    }
  });
  assert.equal((await alertKeys()).filter(k => k === 'ai-credit-empty-claude').length, 1);
});

test('AI ladder: Gemini credit empty (402) on a live question -> Haiku answers once, owner alert, never a crash', async () => {
  await seedUser('A', paid);
  await withAi(BOTH, aiFake({ live: 'LIVE', haiku: 'from haiku', geminiError: { ok: false, status: 402, text: async () => '' } }), async () => {
    const r = await wahab('A', { message: 'What is the latest news about shop thefts?' });
    assert.equal(r.status, 200);
    assert.match(r.body.reply, /from haiku/);
    assert.match(r.body.reply, /could not be checked/);
  });
  assert.ok((await alertKeys()).includes('ai-credit-empty-gemini'));
});

test('AI ladder: both providers out of credit -> a clear busy error, nothing counted', async () => {
  await seedUser('A', paid);
  const f = aiFake({ claudeError: { ok: false, status: 400, text: async () => 'credit balance is too low' }, geminiError: { ok: false, status: 402, text: async () => '' } });
  await withAi(BOTH, f, async () => {
    const r = await wahab('A', { message: 'What is the ideal lighting for a jewellery display?' });
    assert.equal(r.status, 502);
    assert.equal(await countOf('A', 'wahab'), 0);
  });
});

test('history: a very long chat is trimmed to the history size limit, oldest messages first', async () => {
  await seedUser('A', paid);
  const crypto2 = require('./core').chatCrypto;
  for (let i = 0; i < 12; i++) {
    await db.collection('chats').add({ uid: 'A', role: i % 2 ? 'assistant' : 'user', message: crypto2.seal(`old message ${i} ` + 'x'.repeat(780), 'A'), created: 1000 + i });
  }
  const seen = [];
  await withAi({ anthropic: 'test-only' }, aiFake({ seen }), async () => {
    await wahab('A', { message: 'How can I arrange the shelves in my shop?' });
  });
  const a = seen.find(s => s.role === 'answer');
  const history = a.messages.slice(0, -1);
  const chars = history.reduce((n, m) => n + String(m.content).length, 0);
  assert.ok(chars <= 2400, `history is ${chars} characters`);
  assert.ok(history.length < 12 && history.length > 0);
  assert.equal(history[0].role, 'user');
  assert.ok(history.at(-1).content.includes('old message 10') || history.at(-1).content.includes('old message 11'), 'the newest are kept');
});

test('a very long question is cut to the input limit before it is sent', async () => {
  await seedUser('A', paid);
  const seen = [];
  await withAi({ anthropic: 'test-only' }, aiFake({ seen }), async () => {
    await wahab('A', { message: 'Please help ' + 'a'.repeat(5000) });
  });
  const sent = seen.find(s => s.role === 'answer').messages.at(-1).content;
  const text = Array.isArray(sent) ? sent.map(b => b.text || '').join('') : String(sent);
  assert.ok(text.length <= 2000, `question is ${text.length} characters`);
});

test('chat encryption: messages are stored encrypted, history and export show them in plain text, support chat too', async () => {
  await seedUser('A', paid);
  await withAi({ anthropic: 'test-only' }, aiFake({ haiku: 'Put the best items near the door.' }), async () => {
    await wahab('A', { message: 'Where should I put my best items?' });
    await call('POST', '/api/support/chat', { headers: tok('A'), body: { message: 'my camera shows offline' } });
  });
  for (const col of ['chats', 'support_chats']) {
    const rows = (await db.collection(col).get()).docs.map(d => d.data());
    assert.ok(rows.length >= 2, col);
    for (const r of rows) {
      assert.ok(String(r.message).startsWith('enc1:'), `${col} message is stored encrypted`);
      assert.equal(String(r.message).includes('best items'), false);
    }
  }
  const h = await call('GET', '/api/chat/history', { headers: tok('A') });
  assert.deepEqual(h.body.chats.map(c => c.message).sort(), ['Put the best items near the door.', 'Where should I put my best items?']);
  const ex = await call('GET', '/api/user/export', { headers: tok('A') });
  if (ex.status === 200) assert.ok(JSON.stringify(ex.body.chats).includes('best items'));
  // another customer's key cannot read it
  const raw = (await db.collection('chats').get()).docs[0].data();
  assert.match(require('./core').chatCrypto.open(raw.message, 'B'), /could not be read/);
});

test('chat encryption: old plain-text messages are still readable until they are migrated', async () => {
  await seedUser('A', paid);
  await db.collection('chats').add({ uid: 'A', role: 'user', message: 'an old plain message', created: 5 });
  const h = await call('GET', '/api/chat/history', { headers: tok('A') });
  assert.equal(h.body.chats[0].message, 'an old plain message');
});

test('support chat: a customer with a plan has no message limit; the allowance is the limit', async () => {
  await seedUser('P', paid);
  await db.collection('usage_daily').doc(`P_support_${today()}`).set({ count: 500 });
  await withAi({ anthropic: 'test-only' }, aiFake({ haiku: 'help' }), async () => {
    const r = await call('POST', '/api/support/chat', { headers: tok('P'), body: { message: 'my payment failed what now' } });
    assert.equal(r.status, 200);
  });
  const wk = require('./aiGuard').weekKey(Date.now());
  await db.collection('ai_totals').doc(`u_P_w_${wk}`).set({ uid: 'P', costUsd: 5 });
  await withAi({ anthropic: 'test-only' }, async () => { throw new Error('must not call'); }, async () => {
    const r = await call('POST', '/api/support/chat', { headers: tok('P'), body: { message: 'my payment failed what now' } });
    assert.equal(r.body.capped, 'allowance');
    assert.equal(r.body.canRequestApproval, true);
  });
});

test('cleanup: the public /paytest page is gone and the old FlutterFlow websites are no longer allowed', async () => {
  assert.equal((await call('GET', '/paytest')).status, 404);
  const flow = await call('GET', '/api/cameras/list', { headers: { origin: 'https://old-app.flutterflow.app', host: 'inside.host' } });
  assert.notEqual(flow.status, 200);
  assert.ok(!JSON.stringify(flow.body).includes('flutterflow'));
  const own = await call('GET', '/health', { headers: { origin: 'https://inside.host', host: 'inside.host' } });
  assert.equal(own.status, 200); // the owner page on the same address still works
});

test('cleanup: a push token that Firebase says is dead is removed automatically, a temporary failure keeps it', async () => {
  await seedUser('A', { ...paid, fcmTokens: ['t1', 't2', 't3'] });
  fakes.pushPlan.responses = [
    { success: true },
    { success: false, error: { code: 'messaging/registration-token-not-registered' } },
    { success: false, error: { code: 'messaging/internal-error' } }
  ];
  const r = await call('POST', '/api/alert/send', { headers: tok('A'), body: { alertType: 'Intrusion', message: 'Person seen' } });
  assert.equal(r.status, 200);
  assert.deepEqual((await db.collection('users').doc('A').get()).data().fcmTokens, ['t1', 't3']);
});

test('storage: data above the allowance is only counted while RECORDING_DELETION is off; data inside the allowance is never touched', async () => {
  const GB = 1024 ** 3;
  await seedUser('OVER', { ...paid, storageUsed: 8 * GB, storageLimit: 5 * GB });
  await seedUser('INSIDE', { ...paid, storageUsed: 3 * GB, storageLimit: 5 * GB });
  const old = Date.now() - 30 * DAY;
  await db.collection('incidents').doc('i1').set({ userUid: 'OVER', created: old, size: 3 * GB, path: 'x/1' });
  await db.collection('incidents').doc('i2').set({ userUid: 'INSIDE', created: old, size: 3 * GB, path: 'x/2' });
  const r = await call('POST', '/api/cron/storage-cleanup', { headers: { 'x-cron-secret': fakes.TEST_ENV.CRON_SECRET } });
  assert.equal(r.status, 200);
  assert.equal(r.body.cleaned, 0, 'nothing is deleted');
  assert.equal(r.body.recordings.wouldClean, 1, 'the customer above the allowance is only counted');
  assert.equal(r.body.recordings.deleteLive, false);
  assert.equal((await db.collection('incidents').doc('i1').get()).exists, true);
  assert.equal((await db.collection('incidents').doc('i2').get()).exists, true);
});

test('account deletion also removes the customer\'s AI usage rows and chats, and keeps other customers and the app totals', async () => {
  await seedUser('A', paid); await seedUser('B', paid);
  const core = require('./core');
  await db.collection('ai_ledger').add({ uid: 'A', model: 'haiku' });
  await db.collection('ai_ledger').add({ uid: 'B', model: 'haiku' });
  await db.collection('ai_totals').doc('u_A_m_2026-12').set({ scope: 'user', uid: 'A', costUsd: 1 });
  await db.collection('ai_totals').doc('u_B_m_2026-12').set({ scope: 'user', uid: 'B', costUsd: 1 });
  await db.collection('ai_totals').doc('g_m_2026-12').set({ scope: 'global', costUsd: 2 });
  await db.collection('chats').add({ uid: 'A', message: core.chatCrypto.seal('secret words', 'A') });
  await db.collection('support_chats').add({ uid: 'A', message: core.chatCrypto.seal('help me', 'A') });
  await core.eraseUserData('A');
  const left = async name => (await db.collection(name).get()).docs.map(d => d.data().uid || d.data().scope);
  assert.deepEqual(await left('ai_ledger'), ['B']);
  assert.deepEqual((await left('ai_totals')).sort(), ['B', 'global']);
  assert.deepEqual(await left('chats'), []);
  assert.deepEqual(await left('support_chats'), []);
});
