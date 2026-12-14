'use strict';
// DVR flow without hardware: a pretend DVR (test-support/mock-dvr.js) + the REAL bridge program (dvr-bridge.js,
// run once as a separate process) + the REAL server routes with fake packages (test-support/fakes.js) behind a
// local web address. No network outside this computer, no real DVR, no real keys. Run: npm run test:dvr
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const fakes = require('./test-support/fakes');
fakes.install();
const app = require('./index');
const { startMockDvr } = require('./test-support/mock-dvr');
const { db } = fakes;

const DAY = 24 * 60 * 60 * 1000;
const owner = { authorization: 'Bearer tok-shop1' };

// The fake server behind a real local address, so the bridge talks HTTP exactly as in a shop.
// Every request the bridge sends is kept in `sent` (path + raw body) so tests can check what left the shop.
function startServer(port = 0) {
  const sent = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', d => { chunks.push(d); });
    req.on('end', async () => {
      const bytes = Buffer.concat(chunks), raw = bytes.toString('latin1');
      sent.push({ path: req.url, raw, headers: req.headers });
      let body = {}, file;
      try {
        if (/^multipart\/form-data/.test(req.headers['content-type'] || '')) {
          // A picture from the bridge: read the form like multer would (fields in body, the file in req.file).
          const form = await new Request('http://local/', { method: 'POST', body: bytes, headers: { 'content-type': req.headers['content-type'] } }).formData();
          const f = form.get('frame');
          body = { cameraId: form.get('cameraId') };
          if (f) { const buffer = Buffer.from(await f.arrayBuffer()); file = { buffer, size: buffer.length, mimetype: f.type, originalname: f.name }; }
        } else body = raw ? JSON.parse(raw) : {};
      } catch (e) { body = {}; }
      try {
        const r = await app.request(req.method, req.url, { headers: req.headers, body, file, ip: '127.0.0.1' });
        res.writeHead(r.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(r.body));
      } catch (e) { res.writeHead(500); res.end('{}'); }
    });
  });
  return new Promise(r => srv.listen(port, '127.0.0.1', () => r({ url: `http://127.0.0.1:${srv.address().port}`, sent, close: () => new Promise(c => srv.close(c)) })));
}
// A local port that nothing listens on (the server is "down").
function freePort() {
  return new Promise(r => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
}

// Runs "node dvr-bridge.js <config> --once" with a temporary settings file (deleted afterwards).
function runBridge(config, flags = ['--once']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-bridge-test-'));
  const file = path.join(dir, 'bridge-config.json');
  fs.writeFileSync(file, JSON.stringify(config));
  return new Promise(resolve => {
    execFile(process.execPath, [path.join(__dirname, 'dvr-bridge.js'), file, ...flags], { timeout: 30000 }, (err, stdout, stderr) => {
      fs.rmSync(dir, { recursive: true, force: true });
      resolve({ code: err ? err.code : 0, out: String(stdout) + String(stderr) });
    });
  });
}

async function setupShop(cameraIds) {
  fakes.reset();
  await db.collection('users').doc('shop1').set({ uid: 'shop1', isPro: true, planExpiry: Date.now() + 30 * DAY, created: 1 });
  for (const id of cameraIds) await db.collection('cameras').doc(id).set({ uid: 'shop1', name: id, created: 1 });
  const reg = await app.request('POST', '/api/dvr/register', { headers: owner, body: { name: 'Shop DVR', cameraIds } });
  assert.equal(reg.status, 200);
  assert.match(reg.body.token, /^dvr_[a-f0-9]{48}$/);
  return reg.body;
}
const health = async id => (await db.collection('cameras').doc(id).get()).data().health;

test('one bridge check: open, digest and basic channels online; wrong password and missing channel offline', async () => {
  const bridge = await setupShop(['c1', 'c2', 'c3', 'c4', 'c5']);
  const dvr = await startMockDvr({ channels: { '/ch1': { mode: 'open' }, '/ch2': { mode: 'digest' }, '/ch3': { mode: 'basic' }, '/ch4': { mode: 'digest' } } });
  const server = await startServer();
  try {
    const r = await runBridge({
      server: server.url, token: bridge.token, dvrHost: '127.0.0.1', rtspPort: dvr.port, username: dvr.user, password: dvr.pass,
      cameras: [
        { cameraId: 'c1', rtspPath: '/ch1' }, { cameraId: 'c2', rtspPath: '/ch2' }, { cameraId: 'c3', rtspPath: '/ch3' },
        { cameraId: 'c4', rtspPath: '/ch4', password: 'wrong-test-pass' }, { cameraId: 'c5', rtspPath: '/ch9' }
      ]
    });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /3 of 5 cameras online/);
    assert.match(r.out, /Server OK \(3 cameras updated\)/);
    for (const id of ['c1', 'c2', 'c3']) assert.ok((await health(id)).updatedAt > 0, id);
    for (const id of ['c4', 'c5']) assert.equal(await health(id), undefined, id);
    const list = await app.request('GET', '/api/dvr/list', { headers: owner });
    assert.equal(list.body.bridges[0].status, 'online');
    assert.equal(list.body.bridges[0].health.online, 3);
    assert.equal(list.body.bridges[0].tokenHash, undefined, 'the token hash is never sent to the app');
    // the bridge used digest and basic logins on the protected channels
    assert.ok(dvr.seen.some(s => s.path === '/ch2' && s.auth === 'Digest'));
    assert.ok(dvr.seen.some(s => s.path === '/ch3' && s.auth === 'Basic'));
  } finally { await dvr.close(); await server.close(); }
});

test('a channel that hangs is marked offline after the timeout; the others still report', async () => {
  const bridge = await setupShop(['c1', 'c2']);
  const dvr = await startMockDvr({ channels: { '/ch1': { mode: 'open' }, '/ch2': { mode: 'silent' } } });
  const server = await startServer();
  try {
    const r = await runBridge({ server: server.url, token: bridge.token, dvrHost: '127.0.0.1', rtspPort: dvr.port, cameras: [{ cameraId: 'c1', rtspPath: '/ch1' }, { cameraId: 'c2', rtspPath: '/ch2' }] });
    assert.match(r.out, /1 of 2 cameras online/);
    assert.ok((await health('c1')).updatedAt > 0);
    assert.equal(await health('c2'), undefined);
  } finally { await dvr.close(); await server.close(); }
});

test('a deleted bridge or a wrong token is refused, and the bridge says what to do', async () => {
  const bridge = await setupShop(['c1']);
  const dvr = await startMockDvr({ channels: { '/ch1': { mode: 'open' } } });
  const server = await startServer();
  try {
    const del = await app.request('DELETE', `/api/dvr/${bridge.id}`, { headers: owner });
    assert.equal(del.status, 200);
    const r = await runBridge({ server: server.url, token: bridge.token, dvrHost: '127.0.0.1', rtspPort: dvr.port, cameras: [{ cameraId: 'c1', rtspPath: '/ch1' }] });
    assert.match(r.out, /token is wrong or this bridge was deleted/);
    assert.equal(await health('c1'), undefined);
  } finally { await dvr.close(); await server.close(); }
});

test('a plan that ended stops the bridge reports (403) with a clear message', async () => {
  const bridge = await setupShop(['c1']);
  await db.collection('users').doc('shop1').set({ planExpiry: Date.now() - 1000 }, { merge: true });
  const dvr = await startMockDvr({ channels: { '/ch1': { mode: 'open' } } });
  const server = await startServer();
  try {
    const r = await runBridge({ server: server.url, token: bridge.token, dvrHost: '127.0.0.1', rtspPort: dvr.port, cameras: [{ cameraId: 'c1', rtspPath: '/ch1' }] });
    assert.match(r.out, /plan must be active/);
  } finally { await dvr.close(); await server.close(); }
});

test('a bridge cannot mark another shop\'s camera as online', async () => {
  const bridge = await setupShop(['c1']);
  await db.collection('cameras').doc('other').set({ uid: 'shop2', name: 'not mine', created: 1 });
  const dvr = await startMockDvr({ channels: { '/ch1': { mode: 'open' }, '/ch2': { mode: 'open' } } });
  const server = await startServer();
  try {
    const r = await runBridge({ server: server.url, token: bridge.token, dvrHost: '127.0.0.1', rtspPort: dvr.port, cameras: [{ cameraId: 'c1', rtspPath: '/ch1' }, { cameraId: 'other', rtspPath: '/ch2' }] });
    assert.match(r.out, /Server OK \(1 cameras updated\)/);
    assert.equal((await db.collection('cameras').doc('other').get()).data().health, undefined);
  } finally { await dvr.close(); await server.close(); }
});

test('bad settings are refused before anything is sent (no https, bad token, no cameras)', async () => {
  const base = { server: 'https://example.test', token: 'dvr_' + 'a'.repeat(48), dvrHost: '127.0.0.1', cameras: [{ cameraId: 'c1', rtspPath: '/ch1' }] };
  assert.match((await runBridge({ ...base, server: 'http://example.test' })).out, /must start with https/);
  assert.match((await runBridge({ ...base, token: 'abc' })).out, /"token" is missing or wrong/);
  assert.match((await runBridge({ ...base, cameras: [] })).out, /"cameras" must have 1 to 64 entries/);
  assert.match((await runBridge({ ...base, cameras: [{ cameraId: 'c1', rtspPath: 'ch1' }] })).out, /must start with \//);
});

// ---------------- end-to-end review, 5 Dec 2026 ----------------
const sha256 = t => require('crypto').createHash('sha256').update(t).digest('hex');
const chans = n => Object.fromEntries(Array.from({ length: n }, (_, i) => [`/ch${i + 1}`, { mode: 'open' }]));
const camsFor = n => Array.from({ length: n }, (_, i) => ({ cameraId: `c${i + 1}`, rtspPath: `/ch${i + 1}` }));
const ids = n => Array.from({ length: n }, (_, i) => `c${i + 1}`);

test('pairing: the token is shown once, only its hash is stored, and the limit of 5 bridges holds', async () => {
  const bridge = await setupShop(['c1']);
  const stored = (await db.collection('dvr_bridges').doc(bridge.id).get()).data();
  assert.equal(stored.tokenHash, sha256(bridge.token));
  assert.ok(!JSON.stringify(stored).includes(bridge.token), 'the plain token is never stored');
  const list = await app.request('GET', '/api/dvr/list', { headers: owner });
  assert.ok(!JSON.stringify(list.body).includes(bridge.token) && !JSON.stringify(list.body).includes(stored.tokenHash));
  for (let i = 0; i < 4; i++) assert.equal((await app.request('POST', '/api/dvr/register', { headers: owner, body: { name: 'B' + i } })).status, 200);
  assert.equal((await app.request('POST', '/api/dvr/register', { headers: owner, body: { name: 'one too many' } })).status, 403);
  // a well-formed but unknown token, a badly formed token and no token are all refused
  for (const t of ['dvr_' + 'b'.repeat(48), 'dvr_short', '']) {
    const r = await app.request('POST', '/api/dvr/heartbeat', { headers: { 'x-bridge-token': t }, body: { cameras: [{ cameraId: 'c1', online: true }] } });
    assert.equal(r.status, 401, t);
  }
  assert.equal(await health('c1'), undefined);
});

test('heartbeat: more than 64 cameras are cut to 64, and odd camera ids are skipped without a server error', async () => {
  const bridge = await setupShop(ids(70));
  const h = { 'x-bridge-token': bridge.token };
  const r = await app.request('POST', '/api/dvr/heartbeat', { headers: h, body: { version: '1.0', cameras: ids(70).map(cameraId => ({ cameraId, online: true })) } });
  assert.equal(r.status, 200);
  assert.equal(r.body.camerasUpdated, 64);
  assert.equal((await db.collection('dvr_bridges').doc(bridge.id).get()).data().health.reported, 64);
  const odd = await app.request('POST', '/api/dvr/heartbeat', { headers: h, body: { cameras: [{ cameraId: 'a/b', online: true }, { cameraId: 'x'.repeat(500), online: true }, { cameraId: 'cameras/c1', online: true }] } });
  assert.equal(odd.status, 200);
  assert.equal(odd.body.camerasUpdated, 0);
});

test('64 cameras in one bridge check; the bridge sends only small status data, never video or the DVR login', async () => {
  const bridge = await setupShop(ids(64));
  const dvr = await startMockDvr({ channels: chans(64) });
  const server = await startServer();
  try {
    const r = await runBridge({ server: server.url, token: bridge.token, dvrHost: '127.0.0.1', rtspPort: dvr.port, username: dvr.user, password: dvr.pass, cameras: camsFor(64) });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /64 of 64 cameras online/);
    assert.match(r.out, /Server OK \(64 cameras updated\)/);
    assert.equal(server.sent.length, 1, 'one request per check');
    const one = server.sent[0];
    assert.equal(one.path, '/api/dvr/heartbeat');
    assert.ok(one.raw.length < 8 * 1024, 'heartbeat is small: ' + one.raw.length + ' bytes');
    const body = JSON.parse(one.raw);
    assert.deepEqual(Object.keys(body).sort(), ['cameras', 'version']);
    for (const c of body.cameras) assert.deepEqual(Object.keys(c).sort(), ['cameraId', 'online']);
    assert.ok(!one.raw.includes(dvr.pass) && !one.raw.includes(dvr.user), 'the DVR login never leaves the shop');
    assert.equal(one.headers.authorization, undefined);
    assert.ok(!r.out.includes(bridge.token), 'the bridge never prints its token');
  } finally { await dvr.close(); await server.close(); }
  // 65 cameras are refused by the bridge settings check
  assert.match((await runBridge({ server: 'https://example.test', token: bridge.token, dvrHost: '127.0.0.1', cameras: camsFor(65) })).out, /"cameras" must have 1 to 64 entries/);
});

test('a DVR that sends a huge or a non-RTSP answer is marked offline; the bridge does not crash', async () => {
  const bridge = await setupShop(['c1', 'c2', 'c3']);
  const dvr = await startMockDvr({ channels: { '/ch1': { mode: 'open' }, '/ch2': { mode: 'huge' }, '/ch3': { mode: 'garbage' } } });
  const server = await startServer();
  try {
    const r = await runBridge({ server: server.url, token: bridge.token, dvrHost: '127.0.0.1', rtspPort: dvr.port, cameras: camsFor(3) });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /1 of 3 cameras online/);
    assert.match(r.out, /offline: c2/);
    assert.match(r.out, /offline: c3/);
    assert.ok((await health('c1')).updatedAt > 0);
  } finally { await dvr.close(); await server.close(); }
});

test('reconnect: server down -> clear message, nothing lost; the next check after the server is back works', async () => {
  const bridge = await setupShop(['c1']);
  const dvr = await startMockDvr({ channels: { '/ch1': { mode: 'open' } } });
  const port = await freePort();
  const cfg = { server: `http://127.0.0.1:${port}`, token: bridge.token, dvrHost: '127.0.0.1', rtspPort: dvr.port, cameras: camsFor(1) };
  try {
    const down = await runBridge(cfg);
    assert.equal(down.code, 0, 'the bridge keeps going (does not crash) when the server is down');
    assert.match(down.out, /Could not reach the server/);
    assert.equal(await health('c1'), undefined);
    const server = await startServer(port); // same address, as when Render wakes up again
    try {
      const up = await runBridge(cfg);
      assert.match(up.out, /Server OK \(1 cameras updated\)/);
      assert.ok((await health('c1')).updatedAt > 0);
    } finally { await server.close(); }
  } finally { await dvr.close(); }
});

test('too many heartbeats: the server answers 429 and the bridge says to slow down', async () => {
  const bridge = await setupShop(['c1']);
  for (let i = 0; i < 120; i++) {
    const r = await app.request('POST', '/api/dvr/heartbeat', { headers: { 'x-bridge-token': bridge.token }, body: {} });
    assert.equal(r.status, 200);
  }
  const dvr = await startMockDvr({ channels: { '/ch1': { mode: 'open' } } });
  const server = await startServer();
  try {
    const r = await runBridge({ server: server.url, token: bridge.token, dvrHost: '127.0.0.1', rtspPort: dvr.port, cameras: camsFor(1) });
    assert.match(r.out, /too many heartbeats/);
  } finally { await dvr.close(); await server.close(); }
});

// ---------- Picture alerts through the bridge (13 Dec 2026, docs/IPCAM_DVR_ALERTS_DESIGN.md) ----------
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('test-picture-bytes'), Buffer.from([0xff, 0xd9])]);
// A pretend camera picture address with a Digest login (made-up test login). It offers Digest and Basic in one header.
function startSnapshotCam({ user = 'viewer', pass = 'test-only-pass', realm = 'mockcam' } = {}) {
  const cr = require('crypto');
  const md5 = s => cr.createHash('md5').update(s).digest('hex');
  const nonce = cr.randomBytes(8).toString('hex');
  const seen = [];
  const srv = http.createServer((req, res) => {
    const a = req.headers.authorization || '';
    const p = {};
    for (const x of a.matchAll(/(\w+)="?([^",]*)"?/g)) p[x[1].toLowerCase()] = x[2];
    const ha1 = md5(`${user}:${realm}:${pass}`), ha2 = md5(`GET:${p.uri}`);
    const want = p.qop ? md5(`${ha1}:${nonce}:${p.nc}:${p.cnonce}:${p.qop}:${ha2}`) : md5(`${ha1}:${nonce}:${ha2}`);
    seen.push({ path: req.url, auth: a ? a.split(' ')[0] : null });
    if (req.url !== '/snap/1') { res.writeHead(404); return res.end(); }
    if (!/^Digest /.test(a) || p.username !== user || p.uri !== req.url || p.response !== want) {
      res.writeHead(401, { 'www-authenticate': `Digest realm="${realm}", qop="auth", nonce="${nonce}", Basic realm="${realm}"` });
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': JPEG.length });
    res.end(JPEG);
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ port: srv.address().port, seen, user, pass, close: () => new Promise(c => srv.close(c)) })));
}
// The AI service is replaced: every picture "shows" these detections. Returns the pictures it was given.
async function withPython(detections, fn) {
  const real = app.locals.callPythonAI, calls = [];
  app.locals.callPythonAI = async buf => { calls.push(buf); return { detections }; };
  try { return await fn(calls); } finally { app.locals.callPythonAI = real; }
}
const H = () => new Date().getUTCHours();
const closedNow = () => ({ intrusionEnabled: true, closedFromHour: H(), closedToHour: (H() + 2) % 24 });
const openNow = () => ({ intrusionEnabled: true, closedFromHour: (H() + 2) % 24, closedToHour: (H() + 3) % 24 });
const setAlerts = st => db.collection('users').doc('shop1').set({ timezone: 'UTC', alertSettings: st }, { merge: true });
const frame = (token, cameraId, buffer = JPEG) => app.request('POST', '/api/dvr/frame', {
  headers: { 'x-bridge-token': token }, body: { cameraId }, file: { buffer, size: buffer.length, mimetype: 'image/jpeg', originalname: 'frame.jpg' }
});
const beat = token => app.request('POST', '/api/dvr/heartbeat', { headers: { 'x-bridge-token': token }, body: {} });
const alertsOf = async uid => (await db.collection('alerts').where('userUid', '==', uid).get()).docs.map(d => d.data());
const SURE = [{ label: 'person', confidence: 0.9 }];

test('pictures (13 Dec): the heartbeat asks for pictures only while an alert is on; Intrusion only in closed hours; at most 8 channels', async () => {
  const bridge = await setupShop(ids(10));
  assert.deepEqual((await beat(bridge.token)).body.frames.cameras, [], 'no alert on: no pictures');
  await setAlerts(openNow());
  assert.deepEqual((await beat(bridge.token)).body.frames.cameras, [], 'Intrusion on, but the shop is open now');
  await setAlerts(closedNow());
  const f = (await beat(bridge.token)).body.frames;
  assert.equal(f.everySec, 30);
  assert.deepEqual(f.cameras.map(c => c.cameraId), ids(8), 'only the first 8 channels');
  assert.deepEqual(f.cameras[0].tools, ['intrusion']);
  await setAlerts({ ...openNow(), crowdEnabled: true, crowdLimit: 5 });
  assert.deepEqual((await beat(bridge.token)).body.frames.cameras[0].tools, ['crowd']);
});

test('pictures: 2 sure pictures in closed hours make one Intrusion alert with the camera name; the picture is never stored', async () => {
  const bridge = await setupShop(['c1']);
  await db.collection('cameras').doc('c1').set({ name: 'Back door' }, { merge: true });
  await setAlerts(closedNow());
  const realNow = Date.now;
  await withPython(SURE, async calls => {
    try {
      const t0 = realNow();
      Date.now = () => t0;
      const a = await frame(bridge.token, 'c1');
      assert.equal(a.status, 200, JSON.stringify(a.body));
      assert.deepEqual(a.body.alertsCreated, [], 'one picture is not enough');
      Date.now = () => t0 + 20000;
      const b = await frame(bridge.token, 'c1');
      assert.deepEqual(b.body.alertsCreated, ['Intrusion']);
      assert.equal(calls.length, 2);
      assert.ok(calls[0].equals(JPEG), 'the AI service got the picture as sent');
    } finally { Date.now = realNow; }
  });
  const alerts = await alertsOf('shop1');
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].message, /Back door during closed hours/);
  assert.equal(fakes.files.size, 0, 'no file was written');
  const counts = (await db.collection('footfall').where('uid', '==', 'shop1').get()).docs.map(d => d.data());
  assert.equal(counts.length, 2);
  assert.equal(counts[0].cameraId, 'c1');
});

test('pictures: refused without a good token, without a plan, for a camera that is not on the bridge or not the shop\'s', async () => {
  const bridge = await setupShop(['c1']);
  await setAlerts(closedNow());
  await db.collection('cameras').doc('other1').set({ uid: 'someone-else', name: 'x', created: 1 });
  await withPython(SURE, async calls => {
    assert.equal((await frame('dvr_' + '0'.repeat(48), 'c1')).status, 401);
    assert.equal((await app.request('POST', '/api/dvr/frame', { body: { cameraId: 'c1' } })).status, 401);
    assert.equal((await frame(bridge.token, 'c9')).status, 403, 'not on the bridge');
    // even if another shop's camera id were on the list, it is refused
    const b = (await db.collection('dvr_bridges').get()).docs[0];
    await b.ref.update({ cameraIds: ['c1', 'other1'] });
    assert.equal((await frame(bridge.token, 'other1')).status, 403);
    assert.equal((await app.request('POST', '/api/dvr/frame', { headers: { 'x-bridge-token': bridge.token }, body: { cameraId: 'c1' } })).status, 400, 'no picture');
    await db.collection('users').doc('shop1').set({ planExpiry: Date.now() - DAY }, { merge: true });
    assert.equal((await frame(bridge.token, 'c1')).status, 403, 'plan ended');
    assert.equal(calls.length, 0, 'the AI service was never called');
  });
});

test('pictures: no alert on -> skipped without the AI; too fast for one camera -> 429 without the AI', async () => {
  const bridge = await setupShop(['c1', 'c2']);
  await withPython([], async calls => {
    const s = await frame(bridge.token, 'c1');
    assert.equal(s.status, 200);
    assert.match(s.body.skipped, /No picture alert/);
    assert.equal(calls.length, 0);
    await setAlerts(closedNow());
    assert.equal((await frame(bridge.token, 'c1')).status, 200);
    const fast = await frame(bridge.token, 'c1');
    assert.equal(fast.status, 429);
    assert.equal((await frame(bridge.token, 'c2')).status, 200, 'each camera has its own gap');
    assert.equal(calls.length, 2);
  });
});

test('bridge v2: takes the picture with the Digest login, sends it only for listed channels, never sends the DVR login', async () => {
  const bridge = await setupShop(['c1', 'c2']);
  await setAlerts(closedNow());
  const dvr = await startMockDvr({ channels: chans(2) });
  const cam = await startSnapshotCam();
  const server = await startServer();
  try {
    await withPython([], async calls => {
      const r = await runBridge({
        server: server.url, token: bridge.token, dvrHost: '127.0.0.1', rtspPort: dvr.port, httpPort: cam.port, username: cam.user, password: cam.pass,
        cameras: [{ cameraId: 'c1', rtspPath: '/ch1', snapshotPath: '/snap/1' }, { cameraId: 'c2', rtspPath: '/ch2' }]
      });
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /Pictures: 1 sent; no picture from: c2/);
      assert.equal(calls.length, 1);
      assert.ok(calls[0].equals(JPEG), 'the picture arrived unchanged');
    });
    assert.ok(cam.seen.some(s => s.auth === 'Digest'), 'the Digest login was used');
    const frames = server.sent.filter(s => s.path === '/api/dvr/frame');
    assert.equal(frames.length, 1);
    for (const s of server.sent) assert.ok(!s.raw.includes(cam.pass), 'the DVR password never leaves the shop');
  } finally { await dvr.close(); await cam.close(); await server.close(); }
});

test('bridge v2: no alert on -> no picture is taken or sent; --picture tests the cameras without sending', async () => {
  const bridge = await setupShop(['c1']);
  const dvr = await startMockDvr({ channels: chans(1) });
  const cam = await startSnapshotCam();
  const server = await startServer();
  const cfg = {
    server: server.url, token: bridge.token, dvrHost: '127.0.0.1', rtspPort: dvr.port, httpPort: cam.port, username: cam.user, password: cam.pass,
    cameras: [{ cameraId: 'c1', rtspPath: '/ch1', snapshotPath: '/snap/1' }, { cameraId: 'c2', rtspPath: '/ch1', snapshotPath: '/snap/9' }, { cameraId: 'c3', rtspPath: '/ch1' }]
  };
  try {
    const r = await runBridge(cfg);
    assert.equal(r.code, 0, r.out);
    assert.equal(server.sent.filter(s => s.path === '/api/dvr/frame').length, 0);
    assert.equal(cam.seen.length, 0, 'no picture was taken');
    const t = await runBridge({ ...cfg, cameras: [...cfg.cameras, { cameraId: 'c4', rtspPath: '/ch1', useFfmpeg: true }], ffmpegPath: path.join(os.tmpdir(), 'no-such-ffmpeg.exe') }, ['--picture']);
    assert.equal(t.code, 0, t.out);
    assert.match(t.out, /c1: picture ok \(1 KB\)/);
    assert.match(t.out, /c2: no picture/);
    assert.match(t.out, /c3: no picture way set/);
    assert.match(t.out, /c4: no picture/, 'ffmpeg missing: a clear "no picture", no crash');
    assert.ok(!t.out.includes(cam.pass), 'the password is never printed');
    assert.equal(server.sent.filter(s => s.path === '/api/dvr/frame').length, 0, '--picture sends nothing');
  } finally { await dvr.close(); await cam.close(); await server.close(); }
});
