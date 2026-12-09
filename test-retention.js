'use strict';
// Tests for retention.js. Run: npm run test:retention   (Node's own test runner; no packages, no Firebase,
// no network). Warnings are sent through a fake sender only: nothing real is ever sent.
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('./retention');

const DAY = R.DAY_MS;
const T0 = Date.UTC(2026, 11, 1, 6, 0, 0); // the plan ends here

// A tiny fake world: one user doc, a fake sender and a fake delete. Runs the job once per day (or at given times).
function world(user, { senderFails = () => false, hasActivePack = false } = {}) {
  const w = { u: { ...user }, sent: [], deleted: 0, failures: 0 };
  w.run = async (now, deleteLive = true) => R.processUser('u1', w.u, {
    now, hasActivePack, deleteLive,
    sendWarning: async (uid, n, text, deleteOn) => {
      if (senderFails(n, now)) { w.failures++; return false; }
      w.sent.push({ n, at: now, text, deleteOn });
      return true;
    },
    deleteRecordings: async () => { w.deleted++; return { files: 4, bytes: 4000 }; },
    saveState: async (uid, patch) => { w.u = { ...w.u, ...patch }; }
  });
  w.runDays = async (from, to, deleteLive = true) => {
    const out = [];
    for (let d = from; d <= to; d++) out.push(await w.run(T0 + d * DAY + 60 * 1000, deleteLive));
    return out;
  };
  return w;
}
const ended = { isPro: true, planExpiry: T0 };

test('three warnings on day 0, 3 and 6, delete on day 7', async () => {
  const w = world(ended);
  const r = await w.runDays(0, 7);
  assert.deepEqual(w.sent.map(s => s.n), [1, 2, 3]);
  assert.deepEqual(w.sent.map(s => Math.floor((s.at - T0) / DAY)), [0, 3, 6]);
  assert.equal(w.deleted, 1);
  assert.equal(r[7].result, 'deleted');
  assert.equal(r.slice(0, 7).some(x => x.result === 'deleted'), false);
});

test('nothing is deleted before day 7', async () => {
  const w = world(ended);
  await w.runDays(0, 6);
  assert.equal(w.deleted, 0);
  // day 7, but never sooner than 1 full day after the 3rd warning (sent at day 6 + 1 minute here)
  assert.equal(w.u.recordingsDeleteOn, T0 + 7 * DAY + 60 * 1000);
});

test('warning text names the warning number and the delete date', async () => {
  const w = world(ended);
  await w.runDays(0, 0);
  assert.match(w.sent[0].text, /Warning 1 of 3/);
  assert.match(w.sent[0].text, /2026-12-08/);
  assert.match(w.sent[0].text, /download/);
});

test('renewing inside the 7 days cancels the deletion completely', async () => {
  const w = world(ended);
  await w.runDays(0, 4);
  w.u = { ...w.u, isPro: true, planExpiry: T0 + 40 * DAY }; // renewed on day 4
  const r = await w.run(T0 + 5 * DAY);
  assert.equal(r.result, 'cleared');
  assert.equal(w.u.recordingRetention, null);
  assert.equal(w.u.recordingsDeleteOn, null);
  await w.runDays(5, 30);
  assert.equal(w.deleted, 0);
  assert.equal(w.sent.length, 2); // only the two sent before renewing
});

test('after renewing, a later plan end starts a fresh 7 days with 3 new warnings', async () => {
  const w = world(ended);
  await w.runDays(0, 4);
  const T1 = T0 + 40 * DAY;
  w.u = { ...w.u, isPro: true, planExpiry: T1 };
  await w.run(T0 + 5 * DAY);
  for (let d = 0; d <= 7; d++) await w.run(T1 + d * DAY + 60 * 1000);
  assert.deepEqual(w.sent.map(s => s.n), [1, 2, 1, 2, 3]);
  assert.equal(w.deleted, 1);
});

test('a failed warning blocks deletion and is retried', async () => {
  let failUntil = T0 + 9 * DAY; // warning 3 fails on days 6, 7 and 8
  const w = world(ended, { senderFails: (n, now) => n === 3 && now < failUntil });
  const r = await w.runDays(0, 9);
  assert.equal(w.failures, 3);
  assert.equal(r[6].result, 'warning-failed');
  assert.equal(r[7].result, 'warning-failed');
  assert.equal(r[9].result, 'warned');
  assert.equal(w.deleted, 0, 'never deleted while a warning is missing');
  assert.ok(w.u.recordingRetention.failed['3'] === undefined, 'failure mark cleared once sent');
  // late 3rd warning on day 9: at least 1 more day before deletion
  assert.equal(w.u.recordingsDeleteOn, T0 + 9 * DAY + 60 * 1000 + DAY);
  await w.run(T0 + 10 * DAY);
  assert.equal(w.deleted, 0);
  await w.run(T0 + 10 * DAY + 2 * 60 * 1000);
  assert.equal(w.deleted, 1);
});

test('a sender that throws counts as failed, never as sent', async () => {
  const w = world(ended);
  const r = await R.processUser('u1', w.u, {
    now: T0 + 60 * 1000, hasActivePack: false, deleteLive: true,
    sendWarning: async () => { throw new Error('network down'); },
    deleteRecordings: async () => { throw new Error('must not be called'); },
    saveState: async (uid, patch) => { w.u = { ...w.u, ...patch }; }
  });
  assert.equal(r.result, 'warning-failed');
  assert.deepEqual(w.u.recordingRetention.sent, {});
});

test('a sender that returns anything but true is not counted as sent', async () => {
  const w = world(ended);
  const r = await R.processUser('u1', w.u, {
    now: T0 + 60 * 1000, hasActivePack: false, deleteLive: true,
    sendWarning: async () => 'ok', deleteRecordings: async () => ({ files: 0, bytes: 0 }),
    saveState: async (uid, patch) => { w.u = { ...w.u, ...patch }; }
  });
  assert.equal(r.result, 'warning-failed');
});

test('never delete when a warning record is missing, even if the dates say so', async () => {
  const u = { ...ended, recordingRetention: { planExpiry: T0, startAt: T0, sent: { '1': T0, '3': T0 + 6 * DAY }, failed: {} } };
  const w = world(u);
  const r = await w.run(T0 + 20 * DAY);
  assert.equal(r.result, 'warned'); // it sends the missing warning 2 first
  assert.equal(r.warning, 2);
  assert.equal(w.deleted, 0);
});

test('with deleteLive off nothing is deleted (would-delete only)', async () => {
  const w = world(ended);
  const r = await w.runDays(0, 8, false);
  assert.equal(r[7].result, 'would-delete');
  assert.equal(w.deleted, 0);
});

test('deletion happens once; later runs do nothing', async () => {
  const w = world(ended);
  await w.runDays(0, 12);
  assert.equal(w.deleted, 1);
  assert.equal(w.sent.length, 3);
});

test('a plan that ended long ago gets the full 7 days from the first run', async () => {
  const w = world({ isPro: true, planExpiry: T0 - 60 * DAY });
  const r = await w.runDays(0, 7);
  assert.deepEqual(w.sent.map(s => Math.floor((s.at - T0) / DAY)), [0, 3, 6]);
  assert.equal(r[6].result, 'warned');
  assert.equal(w.deleted, 1);
  assert.equal(r[7].result, 'deleted');
});

test('active plan, never-paid account, active storage pack, account being deleted: no warnings', async () => {
  for (const [u, opt] of [
    [{ isPro: true, planExpiry: T0 + 30 * DAY }, {}],
    [{}, {}],
    [ended, { hasActivePack: true }],
    [{ ...ended, deleteRequestedAt: T0 }, {}]
  ]) {
    const w = world(u, opt);
    await w.runDays(0, 10);
    assert.equal(w.sent.length, 0);
    assert.equal(w.deleted, 0);
  }
});

test('free 5 GB: first claim wins, same account again is fine, another account is refused', () => {
  assert.deepEqual(R.freeClaimDecision(null, { freeBytes: 0 }, 'a'), { grant: true, writeClaim: true, reason: 'first-time' });
  assert.equal(R.freeClaimDecision({ uid: 'a' }, { freeBytes: 0 }, 'a').grant, true);
  assert.equal(R.freeClaimDecision({ uid: 'a' }, { freeBytes: 0 }, 'b').grant, false);
  assert.equal(R.freeClaimDecision({ uid: 'a' }, { freeBytes: 0 }, 'b').reason, 'phone-used-before');
  // deleted account "a", new account "b" with the same phone: still refused (the claim is kept)
  assert.equal(R.freeClaimDecision({ uid: 'a', claimedAt: 1 }, {}, 'b').grant, false);
  // an account that already has its free 5 GB keeps it when it adds a phone used elsewhere
  assert.equal(R.freeClaimDecision({ uid: 'x' }, { freeBytes: R.FREE_BYTES, freeClaimed: true }, 'b').grant, true);
});

test('free storage limits: new account 0, old account 5 GB, 0 is never turned into 5 GB', () => {
  assert.equal(R.freeBytesOf({}), R.FREE_BYTES);                 // made before the rule
  assert.equal(R.freeBytesOf({ freeBytes: 0 }), 0);
  assert.equal(R.limitOf({ storageLimit: 0, freeBytes: 0 }), 0);  // "|| 5 GB" bug is gone
  assert.equal(R.limitOf({}), R.FREE_BYTES);
  assert.equal(R.percentOf(0, 0), 0);
  assert.equal(R.percentOf(10, 0), 100);
  assert.equal(R.percentOf(50, 100), 50);
});

test('phone key: same number same key, different number or secret different key, number not inside', () => {
  const a = R.phoneKey('+919876543210', 's1');
  assert.equal(a, R.phoneKey(' +919876543210 ', 's1'));
  assert.notEqual(a, R.phoneKey('+919876543211', 's1'));
  assert.notEqual(a, R.phoneKey('+919876543210', 's2'));
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(a.includes('9876543210'), false);
  assert.throws(() => R.phoneKey('+919876543210', ''));
});

test('account deletion stays inside 7 days: late after 6 days, overdue after 7', () => {
  const asked = T0;
  assert.equal(R.deletionCheck(asked, asked + 5 * 60 * 1000).tooNew, true);
  assert.equal(R.deletionCheck(asked, asked + 5 * DAY).late, false);
  assert.equal(R.deletionCheck(asked, asked + 6 * DAY + 1).late, true);
  assert.equal(R.deletionCheck(asked, asked + 6 * DAY + 1).overdue, false);
  assert.equal(R.deletionCheck(asked, asked + 7 * DAY + 1).overdue, true);
  assert.equal(R.ACCOUNT_DELETE_DAYS, 7);
});

test('deletion plan: nothing is deleted while the stored data is inside the allowance', () => {
  const recs = [{ id: 'a', size: 2 * 1024 ** 3, created: 1 }, { id: 'b', size: 2 * 1024 ** 3, created: 2 }];
  const p = R.planRecordingDeletion({ usedBytes: 4 * 1024 ** 3, allowanceBytes: R.FREE_BYTES, recordings: recs });
  assert.deepEqual([p.toDelete.length, p.freedBytes, p.excessBytes], [0, 0, 0]);
  const exact = R.planRecordingDeletion({ usedBytes: R.FREE_BYTES, allowanceBytes: R.FREE_BYTES, recordings: recs });
  assert.equal(exact.toDelete.length, 0);
});

test('deletion plan: only the data above the allowance goes, oldest recordings first', () => {
  const GB = 1024 ** 3;
  const recs = [
    { id: 'newest', size: 2 * GB, created: 300 }, { id: 'oldest', size: 2 * GB, created: 100 },
    { id: 'middle', size: 2 * GB, created: 200 }, { id: 'tiny', size: 10, created: 400 }
  ];
  // 6 GB of recordings plus 1 GB in the vault = 7 GB stored; allowance 5 GB: 2 GB over -> only the oldest 2 GB recording
  const p = R.planRecordingDeletion({ usedBytes: 7 * GB, allowanceBytes: R.FREE_BYTES, recordings: recs });
  assert.deepEqual(p.toDelete.map(r => r.id), ['oldest']);
  assert.equal(p.freedBytes, 2 * GB);
  // 3 GB over: two old recordings go
  const p2 = R.planRecordingDeletion({ usedBytes: 8 * GB, allowanceBytes: R.FREE_BYTES, recordings: recs });
  assert.deepEqual(p2.toDelete.map(r => r.id), ['oldest', 'middle']);
  // an account without free bytes (no verified phone) has an allowance of 0: everything above it goes
  const p3 = R.planRecordingDeletion({ usedBytes: 100, allowanceBytes: 0, recordings: [{ id: 'x', size: 100, created: 1 }] });
  assert.deepEqual(p3.toDelete.map(r => r.id), ['x']);
  assert.deepEqual(R.planRecordingDeletion({ usedBytes: 9 * GB, allowanceBytes: R.FREE_BYTES, recordings: [] }).toDelete, []);
});

test('deletion: the allowance includes a still-active storage pack, so a bigger allowance deletes less', () => {
  const GB = 1024 ** 3;
  const recs = [{ id: 'old', size: 3 * GB, created: 1 }, { id: 'new', size: 3 * GB, created: 2 }];
  const withPack = R.planRecordingDeletion({ usedBytes: 6 * GB, allowanceBytes: R.FREE_BYTES + 10 * GB, recordings: recs });
  assert.equal(withPack.toDelete.length, 0);
});
