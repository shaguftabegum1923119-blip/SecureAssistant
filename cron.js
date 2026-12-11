'use strict';
// Scheduled jobs called by cron-job.org with the X-CRON-SECRET header.
module.exports = function register(app, core) {
  const {
    CRON_SECRET, DAY_MS, VAULT_MASTER_SECRET,
    addUsage, admin, bucket, buildContext, checkStorageAlerts, clientIp, createAlert, db,
    eraseUserData, freeBytesOf, hour12Text, httpError, limitOf, localParts, notifyOwner, placeOf, planActive, retention, safeCompare,
    sendPush, storagePackState, wrap
  } = core;
  const GRACE_MS = 8 * DAY_MS;
  const { CATEGORIES } = require('./staticData');

  // The daily report talks about the customer's own kind of place (first chosen category).
  const REPORT_WORDS = {
    home: { who: 'visitors', where: 'home' }, learn: { who: 'people', where: 'school or college' },
    office: { who: 'people', where: 'office' }, shop: { who: 'customers', where: 'shop' },
    transport: { who: 'travellers', where: 'station or stand' }, road: { who: 'people', where: 'road' },
    factory: { who: 'people', where: 'factory' }, security: { who: 'people', where: 'guarded place' },
    worship: { who: 'devotees', where: 'place of worship' }, health: { who: 'visitors', where: 'clinic or hospital' },
    farm: { who: 'people', where: 'farm' }, outdoor: { who: 'people', where: 'public place' },
    business: { who: 'customers', where: 'business' }
  };
  function reportWords(u) {
    const id = Array.isArray(u && u.selectedCategories) ? u.selectedCategories[0] : null;
    const cat = CATEGORIES.find(c => c.id === id);
    return (cat && REPORT_WORDS[cat.place]) || { who: 'people', where: '' };
  }

  function settleStoragePacks(u, now) {
    const packs = Array.isArray(u.storageExtraPacks) ? u.storageExtraPacks : [];
    const ended = packs.filter(p => p && p.expiresAt <= now);
    const st = storagePackState(packs, now, freeBytesOf(u));
    const reminders = [];
    const active = st.active.map(p => {
      if (p.expiresAt - now <= 3 * DAY_MS && !p.remindedAt) { reminders.push(p); return { ...p, remindedAt: now }; }
      return p;
    });
    return { ended, reminders, update: { storageExtraPacks: active, storageLimit: st.limitBytes, storageNextExpiry: st.nextExpiry } };
  }

  async function processStoragePacks() {
    const now = Date.now();
    const snap = await db.collection('users').where('storageNextExpiry', '<', now + 3 * DAY_MS).limit(500).get();
    let ended = 0, reminded = 0;
    for (const d of snap.docs) {
      try {
        const u = d.data();
        const r = settleStoragePacks(u, now);
        await d.ref.set(r.update, { merge: true });
        if (r.ended.length) {
          ended += r.ended.length;
          const gb = r.ended.reduce((sum, p) => sum + (p.gb || 0), 0);
          await createAlert(d.id, u, { alertType: 'Storage', message: `Your extra ${gb} GB storage has ended. Buy it again to keep the extra space.` });
          checkStorageAlerts(d.id);
        } else if (r.reminders.length) {
          reminded += r.reminders.length;
          await createAlert(d.id, u, { alertType: 'Storage', message: 'Your extra storage ends in 3 days. Buy it again to keep the extra space.' });
        }
      } catch (e) { console.error('storage pack check failed for', d.id, e.message); }
    }
    return { ended, reminded };
  }

  const cronFails = new Map();
  function requireCron(req, res, next) {
    const h = req.headers['x-cron-secret'];
    if (h && safeCompare(h, CRON_SECRET)) return next();
    const key = clientIp(req), now = Date.now();
    let f = cronFails.get(key);
    if (!f || f.resetAt < now) { f = { count: 0, resetAt: now + 15 * 60 * 1000 }; cronFails.set(key, f); }
    f.count++;
    if (cronFails.size > 5000) for (const [k, v] of cronFails) if (v.resetAt < now) cronFails.delete(k);
    return next(f.count > 30 ? httpError(429, 'Too many wrong attempts') : httpError(401, 'Unauthorized'));
  }

  app.post('/api/cron/camera-health', requireCron, wrap(async (req, res) => {
    const now = Date.now();
    const snap = await db.collection('cameras').where('health.updatedAt', '<', now - 15 * 60 * 1000).limit(500).get();
    let alerted = 0;
    for (const d of snap.docs) {
      try {
        const c = d.data();
        if (now - c.health.updatedAt > 7 * DAY_MS) continue;
        if (c.offlineAlertedAt && c.offlineAlertedAt >= c.health.updatedAt) continue;
        const u = (await db.collection('users').doc(c.uid).get()).data();
        if (!u || u.deleteRequestedAt || !u.isPro || (u.planExpiry && u.planExpiry < now)) continue;
        await createAlert(c.uid, u, { cameraId: d.id, alertType: 'Camera Offline', message: `${c.name || 'A camera'} has not reported for 15 minutes.` });
        await d.ref.update({ offlineAlertedAt: now });
        alerted++;
      } catch (e) { console.error('camera-health failed for', d.id, e.message); }
    }
    res.json({ ok: true, checked: snap.size, alerted });
  }));

  app.post('/api/cron/owner-digest', requireCron, wrap(async (req, res) => {
    const now = Date.now(), since = now - DAY_MS;
    const count = async q => { try { return (await q.count().get()).data().count; } catch (e) { console.warn('digest count failed:', e.message); return null; } };
    const newUsers = await count(db.collection('users').where('created', '>', since));
    const paidCustomers = await count(db.collection('users').where('isPro', '==', true));
    const alerts = await count(db.collection('alerts').where('created', '>', since));
    const appErrors = await count(db.collection('client_errors').where('created', '>', since));
    const pay = await db.collection('payments').where('created', '>', since).limit(500).get();
    const paid = pay.docs.map(d => d.data()).filter(x => x.verified);
    const revenue = paid.reduce((sum, x) => sum + (x.total || 0), 0);
    const fb = await db.collection('feedback').where('created', '>', since).limit(300).get();
    const wrongAlerts = fb.docs.filter(d => d.data().type === 'wrong_alert').length;
    const show = v => (v == null ? 'n/a' : v);
    const text = ['Secure Assistant - daily summary (last 24 hours)',
      `New customers: ${show(newUsers)}`, `Paid customers now: ${show(paidCustomers)}`,
      `Payments: ${paid.length} (Rs ${revenue})`, `Alerts sent to customers: ${show(alerts)}`,
      `App errors reported: ${show(appErrors)}`, `Feedback: ${fb.size} (wrong-alert reports: ${wrongAlerts})`].join('\n');
    await db.collection('owner_digests').doc(new Date(now).toISOString().slice(0, 10)).set({ created: now, newUsers, paidCustomers, payments: paid.length, revenue, alerts, appErrors, feedback: fb.size, wrongAlerts }, { merge: true });
    const sent = await notifyOwner('digest', text, 0);
    res.json({ ok: true, sent, newUsers, paidCustomers, payments: paid.length, revenue, alerts, appErrors, feedback: fb.size, wrongAlerts });
  }));

  // BACKEND_TODO I2/I3 (owner's decision 5 Dec 2026): recordings (video uploads and offline clips) are deleted
  // 7 days after the plan ends, and ONLY after 3 warnings were recorded as sent (day 0, day 3, day 6).
  // The rules live in retention.js (tested by test-retention.js). Renewing inside the 7 days cancels everything;
  // an active storage pack also pauses it. Vault files (the free storage) are never touched here.
  //
  // SAFETY SWITCHES (both stay as they are until the owner approves):
  // - Warnings are MOCKED: sendRecordingWarning only writes to recording_warning_outbox (no push, no SMS, no email).
  // - Real deletion runs only when RECORDING_DELETION is "live". Otherwise the job reports "wouldDelete" counts.
  const RECORDING_DELETE_LIVE = process.env.RECORDING_DELETION === 'live';
  async function sendRecordingWarning(uid, n, text, deleteOn) {
    await db.collection('recording_warning_outbox').add({ uid, warning: n, text, deleteOn, created: Date.now(), mocked: true });
    return true;
  }
  // Owner plan 8 Dec 2026: delete ONLY the recordings above the customer's allowance, oldest first. The allowance that is
  // valid now = the account's free bytes (the standing 5 GB, or 0 for an account without a verified phone) plus any
  // storage pack that is still active. Data inside the allowance is never deleted. Vault files are never deleted.
  async function deleteRecordingsOf(uid, userDoc) {
    const u = userDoc || (await db.collection('users').doc(uid).get()).data() || {};
    const now = Date.now();
    const allowanceBytes = storagePackState(u.storageExtraPacks, now, freeBytesOf(u)).limitBytes;
    const recordings = [];
    for (const [col, field] of [['incidents', 'userUid'], ['offline_clips', 'uid']]) {
      const snap = await db.collection(col).where(field, '==', uid).limit(5000).get();
      for (const d of snap.docs) {
        const x = d.data();
        recordings.push({ col, ref: d.ref, path: x.path, size: x.size || 0, created: x.created || x.uploadedAt || x.createdAt || 0 });
      }
    }
    const plan = retention.planRecordingDeletion({ usedBytes: u.storageUsed || 0, allowanceBytes, recordings });
    let files = 0, bytes = 0;
    for (const r of plan.toDelete) {
      if (r.path) await bucket.file(r.path).delete().catch(() => {});
      await r.ref.delete();
      bytes += r.size; files++;
    }
    if (bytes) await addUsage(uid, -bytes);
    return { files, bytes };
  }
  // BACKEND_TODO H backfill: accounts made before the "once per phone" rule keep their 5 GB, but their phone
  // number is recorded as used, so a new account with the same number gets no second free 5 GB.
  async function backfillFreeClaim(ud, u) {
    if (u.freeBytes !== undefined || !u.phoneVerified || !u.phone) return false;
    const ref = db.collection('free_storage_claims').doc(retention.phoneKey(u.phone, VAULT_MASTER_SECRET));
    await db.runTransaction(async t => {
      const c = await t.get(ref);
      if (!c.exists) t.set(ref, { uid: ud.id, claimedAt: Date.now(), backfilled: true });
      t.set(ud.ref, { freeBytes: freeBytesOf(u), freeClaimed: true }, { merge: true });
    });
    return true;
  }

  app.post('/api/cron/storage-cleanup', requireCron, wrap(async (req, res) => {
    let cleaned = 0, freedBytes = 0, planEndedFiles = 0, backfilled = 0;
    const rec = { warned: 0, warningFailed: 0, deleted: 0, wouldDelete: 0, wouldClean: 0, cleared: 0 };
    const packs = await processStoragePacks().catch(e => { console.error('storage packs failed:', e.message); return { ended: 0, reminded: 0, failed: true }; });
    const users = await db.collection('users').get();
    const now = Date.now();
    for (const ud of users.docs) {
      const u = ud.data();
      try { if (await backfillFreeClaim(ud, u)) backfilled++; } catch (e) { console.error('free claim backfill failed for user', ud.id, e.message); }
      let step = 'none';
      try {
        const r = await retention.processUser(ud.id, u, {
          now, hasActivePack: storagePackState(u.storageExtraPacks, now).active.length > 0,
          sendWarning: sendRecordingWarning, deleteRecordings: deleteRecordingsOf,
          saveState: (uid, patch) => ud.ref.set(patch, { merge: true }), deleteLive: RECORDING_DELETE_LIVE
        });
        step = r.result;
        if (r.result === 'warned') rec.warned++;
        else if (r.result === 'warning-failed') rec.warningFailed++;
        else if (r.result === 'would-delete') rec.wouldDelete++;
        else if (r.result === 'cleared') rec.cleared++;
        else if (r.result === 'deleted') { rec.deleted++; planEndedFiles += r.files; freedBytes += r.bytes; if (r.files) continue; }
      } catch (e) { console.error('plan-ended cleanup failed for user', ud.id, e.message); }
      // A customer whose plan ended is in the warning period: warnings come first, the step above handles them.
      if (['waiting', 'warned', 'warning-failed', 'would-delete'].includes(step)) continue;
      let used = u.storageUsed || 0;
      const limit = limitOf(u);
      if (used <= limit) continue; // inside the allowance: nothing is ever deleted
      // Recordings above the allowance (for example an extra pack ended) go oldest first, but only when real deletion
      // is switched on (RECORDING_DELETION=live). Until then they are only counted.
      if (!RECORDING_DELETE_LIVE) { rec.wouldClean++; continue; }
      try {
        const snap = await db.collection('incidents').where('userUid', '==', ud.id).orderBy('created', 'asc').limit(25).get();
        for (const d of snap.docs) {
          if (used <= limit) break;
          const inc = d.data();
          if (Date.now() - (inc.created || Date.now()) < GRACE_MS) continue;
          if (inc.path) await bucket.file(inc.path).delete().catch(() => {});
          await d.ref.delete();
          const size = inc.size || 0;
          await addUsage(ud.id, -size);
          used -= size; freedBytes += size; cleaned++;
        }
      } catch (e) { console.error('cleanup failed for user', ud.id, e.message); }
    }
    // Play subscriptions that end within 2 days: ask Google whether they renewed, were cancelled or expired.
    const playCheck = app.locals.play
      ? await app.locals.play.refreshPlaySubscriptions(now).catch(e => { console.error('play refresh failed:', e.message); return { failed: true }; })
      : null;
    if (rec.warningFailed) notifyOwner('recording-warning-failed', `Recording warnings: ${rec.warningFailed} could not be sent; deletion is blocked for those accounts until they are sent.`, 6 * 60 * 60 * 1000);
    res.json({ ok: true, cleaned, freedBytes, planEndedFiles, packs, recordings: { ...rec, deleteLive: RECORDING_DELETE_LIVE }, backfilled, playCheck });
  }));

  // Removes expired short-lived records: the position notes of the Watch tools (watch_state, 2 days)
  // attendance check-ins (attendance, ATTENDANCE_KEEP_DAYS, default 90) and Person Down pictures (alert_snapshots, 7 days). Run once a day.
  app.post('/api/cron/watch-cleanup', requireCron, wrap(async (req, res) => {
    const result = {};
    // Security review 10 Dec 2026 (M5): face_events (last sightings, 30 days) and wahab_reviews (30 days) are removed
    // here too. Reviews saved before 11 Dec have a number in expiresAt, so they get a second pass with a number.
    // DELETION_COVERAGE G11: used-up pairing codes (2 minutes) and ended share links (24 hours) store a number in expireAt.
    const date = () => new Date(), ms = () => Date.now();
    const passes = [['watch_state', 'expiresAt', date], ['attendance', 'expiresAt', date], ['alert_snapshots', 'expiresAt', date],
      ['face_events', 'expiresAt', date], ['wahab_reviews', 'expiresAt', date], ['wahab_reviews', 'expiresAt', ms],
      ['secure_codes', 'expireAt', ms], ['share_links', 'expireAt', ms]];
    for (const [col, field, until] of passes) {
      let deleted = 0;
      for (let round = 0; round < 10; round++) {
        const snap = await db.collection(col).where(field, '<', until()).limit(300).get();
        if (snap.empty) break;
        const batch = db.batch();
        snap.docs.forEach(d => batch.delete(d.ref));
        await batch.commit();
        deleted += snap.size;
      }
      result[col] = (result[col] || 0) + deleted;
    }
    res.json({ ok: true, deleted: result });
  }));

  app.post('/api/cron/process-deletions', requireCron, wrap(async (req, res) => {
    const snap = await db.collection('users').where('deletionStatus', '==', 'pending').limit(20).get();
    let done = 0, late = 0;
    for (const d of snap.docs) {
      const chk = retention.deletionCheck(d.data().deleteRequestedAt, Date.now());
      if (chk.tooNew) continue;
      if (chk.late) late++;
      try { await eraseUserData(d.id); done++; } catch (e) { console.error('retry erase failed for', d.id, e.message); }
    }
    // BACKEND_TODO I1: warn the owner before the 7-day promise is broken. Counts only, no personal data.
    if (late) notifyOwner('deletion-late', `Account deletion: ${late} request(s) are older than 6 days and still pending. Check the server logs.`, 6 * 60 * 60 * 1000);
    res.json({ ok: true, pending: snap.size, completed: done, late });
  }));

  function buildReportText(data, u) {
    const words = reportWords(u);
    const sum = o => Object.values(o).reduce((a, n) => a + n, 0);
    const people = sum(data.people.byDay), sale = sum(data.sales.byDay), alerts = sum(data.alertsByType);
    const peak = Object.entries(data.people.byHour).sort((a, b) => b[1] - a[1])[0];
    if (!data.footfallSamples && !data.billsCount && !alerts) return 'No data in the last 24 hours. Keep your camera and person counting on.';
    const parts = [];
    if (people > 0) parts.push(`cameras counted ${people} ${words.who} (sampled)`);
    if (peak && people > 0) parts.push(`busiest hour ${hour12Text(peak[0])}`);
    if (data.billsCount > 0) parts.push(`total sales ${Math.round(sale)}`);
    if (alerts > 0) parts.push(`${alerts} alerts`);
    // The place name from Settings > My place comes first when the customer has set one.
    const head = placeOf(u).name || (words.where ? `Your ${words.where}` : '');
    return (head ? `${head}, last 24 hours: ` : 'Last 24 hours: ') + parts.join(', ') + '. Have a nice day.';
  }

  app.post('/api/cron/daily-report', requireCron, wrap(async (req, res) => {
    const now = Date.now();
    let sent = 0, skipped = 0;
    const snap = await db.collection('users').where('isPro', '==', true).limit(1000).get();
    for (const doc of snap.docs) {
      const u = doc.data();
      const prefs = core.notifyOf(u);
      if (!planActive(u) || !prefs.dailySummary) { skipped++; continue; }
      // One summary a day, at the hour the customer chose (default 9 pm), in the customer's own time zone.
      const lp = localParts(now, u.timezone);
      if (lp.hour !== prefs.summaryHour) { skipped++; continue; }
      const slot = `${lp.date}-${lp.hour}`;
      if (u.lastReportSlot === slot) { skipped++; continue; }
      try {
        const data = await buildContext(doc.id, u.timezone, 1);
        const summary = buildReportText(data, u);
        await db.collection('daily_reports').add({ uid: doc.id, slot, summary, data, created: now });
        await doc.ref.set({ lastReportSlot: slot }, { merge: true });
        const tokens = u.fcmTokens || [];
        const total = o => Object.values(o || {}).reduce((a, n) => a + n, 0);
        const people = total(data.people && data.people.byDay), alertCount = total(data.alertsByType);
        const none = !people && !alertCount;
        const body = none ? core.pushWord(u.language, 'push_summary_none')
          : core.pushWord(u.language, 'push_summary_body').replace('{people}', String(people)).replace('{alerts}', String(alertCount));
        await sendPush(doc.id, tokens, { title: core.pushWord(u.language, 'push_summary_title'), body });
        sent++;
      } catch (e) { console.error('daily report failed for', doc.id, e.message); }
    }
    res.json({ ok: true, sent, skipped });
  }));
};