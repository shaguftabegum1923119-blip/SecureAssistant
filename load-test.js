'use strict';
// Mock-based load script: runs many requests at once through the REAL route code with fake packages
// (test-support/fakes.js). No network, no real database, no keys, nothing is sent anywhere.
// It shows how the route code behaves under load (answers, limits, slowest routes), NOT how Render,
// Firestore or B2 behave. Run: npm run load   (options: node load-test.js <customers> <requestsEach>)
const fakes = require('./test-support/fakes');
fakes.install();
const app = require('./index');
const { db } = fakes;

const CUSTOMERS = Math.max(1, Number(process.argv[2]) || 50);
const EACH = Math.max(1, Number(process.argv[3]) || 20);
const DAY = 24 * 60 * 60 * 1000;
// A mix like the app's own traffic (docs/APP_ENDPOINTS.md).
const MIX = [
  ['GET', '/api/cameras/list'], ['GET', '/api/alert/list'], ['GET', '/api/home/data'], ['GET', '/api/storage/status'],
  ['GET', '/api/user/full-box'], ['GET', '/api/team/list'], ['GET', '/api/chat/history'], ['POST', '/api/camera/heartbeat', i => ({ cameraId: 'cam' + i, battery: 80, network: 'wifi' })],
  ['POST', '/api/agora/token', { channelName: 'ch' }], ['GET', '/api/settings/alerts'], ['GET', '/api/support/tickets']
];

(async () => {
  fakes.reset();
  for (let i = 0; i < CUSTOMERS; i++) {
    const uid = 'u' + i;
    await db.collection('users').doc(uid).set({ uid, isPro: true, planExpiry: Date.now() + 30 * DAY, cameraCount: 2, storageUsed: 0, created: Date.now() });
    await db.collection('cameras').doc('cam' + i).set({ uid, name: 'Cam ' + i, channelName: 'ch', created: Date.now() });
  }
  const times = {}, statuses = {};
  const started = Date.now();
  const jobs = [];
  for (let i = 0; i < CUSTOMERS; i++) {
    for (let n = 0; n < EACH; n++) {
      const [m, u, body] = MIX[(i + n) % MIX.length];
      jobs.push((async () => {
        const t0 = process.hrtime.bigint();
        let status;
        const b = typeof body === 'function' ? body(i) : body || {};
        try { status = (await app.request(m, u, { headers: { authorization: `Bearer tok-u${i}` }, body: b })).status; }
        catch (e) { status = 'no-answer'; }
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        (times[u] = times[u] || []).push(ms);
        statuses[status] = (statuses[status] || 0) + 1;
      })());
    }
  }
  await Promise.all(jobs);
  const total = Date.now() - started;
  const pct = (a, p) => a.sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))].toFixed(1);
  console.log(`requests: ${jobs.length} from ${CUSTOMERS} customers in ${total} ms (${Math.round(jobs.length / (total / 1000))} per second, fake database)`);
  console.log('answers by status:', JSON.stringify(statuses));
  for (const [u, a] of Object.entries(times).sort()) console.log(`${u.padEnd(28)} n=${String(a.length).padStart(4)}  p50=${pct(a, 0.5)} ms  p95=${pct(a, 0.95)} ms`);
  console.log('Note: 429 on /api/agora/token is expected (4 live sessions a day per customer).');
})();
