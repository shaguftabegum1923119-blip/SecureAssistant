'use strict';
// Google Play purchases through RevenueCat.
// RevenueCat checks the purchase with Google Play and then calls this webhook.
// Only calls that carry the secret Authorization value are trusted.
// Render variable needed: REVENUECAT_WEBHOOK_AUTH (the exact value typed in the RevenueCat webhook "Authorization header" field).
// Play product naming: subscription id "cameras_<count>" with base plan ids "monthly" and "yearly" (example: cameras_3:monthly).
module.exports = function register(app, core) {
  const {
    DAY_MS, FV, STORAGE_PACK_DAYS, auth, createAlert, db, decryptBuffer, encryptText, freeBytesOf, httpError, notifyOwner, safeCompare,
    storagePackState, userLimiter, wrap
  } = core;
  const { log } = require('./log');
  const play = require('./playVerify');
  // Google is reached through Node's own fetch (looked up at call time, so tests can mock it). No real call in tests.
  const playApi = play.createPlayApi({ fetchFn: (...a) => globalThis.fetch(...a), env: process.env });

  // ---------------------------------------------------------------------------------------------
  // GET /api/play/products (13 Dec 2026): the Play products the app may sell (playVerify.js catalog, the same list
  // /api/play/verify accepts). The app keeps its own copy only for when the server cannot be reached.
  // Public: no login and nothing private in it; the general rate limit of index.js applies.
  app.get('/api/play/products', (req, res) => {
    // purchasesOpen: the owner can CLOSE buying in the app without an app update with the Render setting PLAY_PURCHASES_OPEN=false.
    // It can never open buying: a build opens it only with its own switch (kPlayPurchasesOpen). The short cache keeps the switch quick.
    res.set('Cache-Control', 'public, max-age=300');
    res.json({ success: true, purchasesOpen: String(process.env.PLAY_PURCHASES_OPEN || '').trim().toLowerCase() !== 'false', ...play.catalog() });
  });

  // ---------------------------------------------------------------------------------------------
  // POST /api/play/verify  { productId, purchaseToken }   (owner-approved 5 Dec 2026, copy only)
  // The app sends a Play purchase; the server asks Google, then turns the plan or the pack on.
  // - Login required; rate limited; product id must be one of the 44 Play products; token checked.
  // - One verified phone number = one person: the account must have a verified phone.
  // - Idempotent: a token belongs to the first account that verified it (record play_purchases/<sha256>);
  //   the same account may send it again (restore, renewal) and only the plan expiry is refreshed;
  //   a storage pack is granted once per token. Another account gets 409.
  // - Subscription states: active / grace / canceled-but-paid -> plan on until Google's expiry;
  //   pending -> 409 (nothing given, the app does not complete it); on hold / paused / expired -> plan off.
  // ---------------------------------------------------------------------------------------------
  // Security review 10 Dec 2026 (M4): a subscription token is needed for the daily renewal check, so it is stored
  // encrypted (tokenEnc); a storage pack token is not needed after the grant and is not stored. Old records may still
  // have a plain "token"; it is read once and replaced by tokenEnc on the next write.
  const openToken = rec => {
    if (rec.tokenEnc && rec.uid) { try { return decryptBuffer(Buffer.from(rec.tokenEnc, 'base64'), rec.uid).toString('utf8'); } catch (e) { return null; } }
    return rec.token || null;
  };

  // Plan change (13 Dec 2026, BILLING_PLAN.md section 7): when a new plan replaces an old one (linkedKey = the old
  // token's record), the old record is marked "replaced" and is never counted again: an old token sent later
  // (restore, daily check) cannot bring back the old camera count or turn the plan off. Only this account's own
  // record is marked; a record of another account is left alone (its own daily check sees Google's answer).
  async function applyPlanDecision(uid, prod, d, rec, linkedKey = null) {
    const userRef = db.collection('users').doc(uid);
    const recRef = db.collection('play_purchases').doc(rec.key);
    const oldRef = linkedKey && linkedKey !== rec.key ? db.collection('play_purchases').doc(linkedKey) : null;
    return db.runTransaction(async t => {
      const u = (await t.get(userRef)).data() || {};
      const r = (await t.get(recRef)).data() || {};
      const old = oldRef ? (await t.get(oldRef)).data() : null;
      const replaced = r.state === 'replaced';
      if (replaced) {
        t.set(recRef, { uid, productId: prod.id, kind: 'plan', tokenEnc: encryptText(rec.token, uid), token: FV.delete(), autoRenew: false, updated: Date.now() }, { merge: true });
        return { expiry: u.planExpiry || 0, replaced: true };
      }
      if (oldRef && d.action === 'grant' && (!old || !old.uid || old.uid === uid)) {
        t.set(oldRef, { uid, kind: 'plan', state: 'replaced', replacedBy: rec.key, autoRenew: false, updated: Date.now(), ...(old ? {} : { created: Date.now() }) }, { merge: true });
      }
      if (d.action === 'grant') {
        // A plan bought on the website (Razorpay) that lasts longer is kept.
        const other = u.billingSource === 'play' ? 0 : (u.planExpiry || 0);
        t.set(userRef, {
          isPro: true, planExpiry: Math.max(d.expiry, other), cameraCount: prod.count, billingType: prod.billingType,
          billingSource: 'play', playProductId: prod.id, playAutoRenew: !!d.autoRenew, playPurchaseKey: rec.key,
          playLastCheckedAt: Date.now()
        }, { merge: true });
      } else if (d.action === 'revoke' && u.billingSource === 'play' && u.playPurchaseKey === rec.key) {
        t.set(userRef, { isPro: false, planExpiry: Math.min(d.expiry || Date.now(), Date.now()), playAutoRenew: false, playLastCheckedAt: Date.now() }, { merge: true });
      }
      t.set(db.collection('play_purchases').doc(rec.key), {
        uid, productId: prod.id, kind: 'plan', tokenEnc: encryptText(rec.token, uid), token: FV.delete(), state: d.action, expiry: d.expiry || null,
        autoRenew: !!d.autoRenew, test: !!d.test, updated: Date.now(), ...(rec.isNew ? { created: Date.now() } : {})
      }, { merge: true });
      return { expiry: Math.max(d.expiry || 0, u.billingSource === 'play' ? 0 : (u.planExpiry || 0)), replaced: false };
    });
  }

  async function verifyPlan(uid, prod, token, rec) {
    const sub = await playApi.getSubscription(token);
    const d = play.subscriptionDecision(sub, prod.id, Date.now());
    if (d.action === 'refuse') throw httpError(d.status, d.message);
    const linked = play.linkedToken(sub);
    const out = await applyPlanDecision(uid, prod, d, rec, linked ? play.tokenKey(linked) : null);
    // An old plan that a newer one replaced: nothing changes; the account keeps the newer plan.
    if (out.replaced) return { kind: 'plan', expiry: out.expiry, autoRenew: false, replaced: true };
    if (d.action === 'revoke') throw httpError(410, 'This subscription has ended. Please buy a plan again.');
    if (d.needsAck) await playApi.acknowledgeSubscription(prod.id, token).catch(e => log('warn', 'play_ack_failed', { code: e.code }));
    return { kind: 'plan', expiry: out.expiry, autoRenew: !!d.autoRenew };
  }

  async function verifyPack(uid, prod, token, rec) {
    const p = await playApi.getProduct(prod.id, token);
    const d = play.productDecision(p);
    if (d.action === 'refuse') throw httpError(d.status, d.message);
    const userRef = db.collection('users').doc(uid);
    const recRef = db.collection('play_purchases').doc(rec.key);
    const out = await db.runTransaction(async t => {
      const r = (await t.get(recRef)).data() || {};
      if (r.granted) return { already: true };
      const u = (await t.get(userRef)).data() || {};
      const now = Date.now();
      const packs = storagePackState(u.storageExtraPacks, now).active;
      const expiresAt = now + STORAGE_PACK_DAYS * DAY_MS;
      packs.push({ gb: prod.gb, orderId: 'play:' + rec.key.slice(0, 16), boughtAt: now, expiresAt, remindedAt: null });
      const st = storagePackState(packs, now, freeBytesOf(u));
      t.set(userRef, { storageExtraPacks: st.active, storageLimit: st.limitBytes, storageNextExpiry: st.nextExpiry }, { merge: true });
      t.set(recRef, { uid, productId: prod.id, kind: 'pack', token: FV.delete(), granted: true, grantedAt: now, test: !!d.test, updated: now, ...(rec.isNew ? { created: now } : {}) }, { merge: true });
      return { already: false, expiresAt };
    });
    if (d.needsAck) await playApi.acknowledgeProduct(prod.id, token).catch(e => log('warn', 'play_ack_failed', { code: e.code }));
    return { kind: 'pack', gb: prod.gb, ...out };
  }

  app.post('/api/play/verify', auth, userLimiter(30), wrap(async (req, res) => {
    const b = req.body || {};
    const prod = play.parseProduct(b.productId);
    if (!prod) throw httpError(400, 'Unknown product');
    if (!play.validToken(b.purchaseToken)) throw httpError(400, 'Invalid purchase token');
    if (!playApi.ready()) throw httpError(503, 'Google Play check is not set up yet. Your payment is safe: it will be checked later.');
    const uid = req.user.uid;
    const u = (await db.collection('users').doc(uid).get()).data();
    if (!u || u.deleteRequestedAt) throw httpError(403, 'Account is not active');
    if (!u.phoneVerified || !u.phone) throw httpError(403, 'Please verify your phone number first.');

    const key = play.tokenKey(b.purchaseToken);
    const existing = (await db.collection('play_purchases').doc(key).get()).data();
    // uid null: the account that bought it was deleted; the same Google account may restore the plan on a new account
    // (a storage pack is still granted only once).
    if (existing && existing.uid && existing.uid !== uid) throw httpError(409, 'This purchase belongs to another account.');
    // A record without a product id was written by a plan change (the old plan, marked "replaced").
    if (existing && existing.productId && existing.productId !== prod.id) throw httpError(409, 'This purchase is for a different plan.');
    const rec = { key, token: b.purchaseToken, isNew: !existing };

    let out;
    try {
      out = prod.kind === 'plan' ? await verifyPlan(uid, prod, b.purchaseToken, rec) : await verifyPack(uid, prod, b.purchaseToken, rec);
    } catch (e) {
      if (e.code === 'PURCHASE_NOT_FOUND') throw httpError(400, 'This purchase was not found on Google Play.');
      if (e.code === 'NOT_CONFIGURED') throw httpError(503, 'Google Play check is not set up yet. Your payment is safe: it will be checked later.');
      if (e.playStatus) throw httpError(502, 'Google Play did not answer. Please try again in a few minutes.');
      throw e;
    }
    res.json({ success: true, productId: prod.id, ...out });
  }));

  // Re-checks Play subscriptions that end within 2 days (renewed? cancelled? expired?).
  // Called by the existing daily /api/cron/storage-cleanup job (no new route). Counts only in the answer.
  async function refreshPlaySubscriptions(now = Date.now()) {
    const out = { checked: 0, renewed: 0, ended: 0, failed: 0 };
    if (!playApi.ready()) return out;
    const snap = await db.collection('users').where('billingSource', '==', 'play').limit(500).get();
    for (const d of snap.docs) {
      const u = d.data();
      if (!u.playPurchaseKey || !u.playProductId || (u.planExpiry || 0) > now + 2 * DAY_MS) continue;
      const rec = (await db.collection('play_purchases').doc(u.playPurchaseKey).get()).data();
      const prod = play.parseProduct(u.playProductId);
      const token = rec && openToken(rec);
      if (!token || !prod || prod.kind !== 'plan') continue;
      out.checked++;
      try {
        const dec = play.subscriptionDecision(await playApi.getSubscription(token), prod.id, now);
        if (dec.action === 'refuse') continue; // pending or unknown: try again tomorrow
        await applyPlanDecision(d.id, prod, dec, { key: u.playPurchaseKey, token, isNew: false });
        if (dec.action === 'grant' && dec.expiry > (u.planExpiry || 0)) out.renewed++;
        if (dec.action === 'revoke') out.ended++;
      } catch (e) { out.failed++; log('warn', 'play_refresh_failed', { code: e.code || e.playStatus }); }
    }
    return out;
  }
  app.locals.play = { refreshPlaySubscriptions };

  const GRANT_EVENTS = ['INITIAL_PURCHASE', 'RENEWAL', 'UNCANCELLATION', 'PRODUCT_CHANGE', 'SUBSCRIPTION_EXTENDED'];
  const PRODUCT_RE = /cameras_(\d+)[:_](monthly|yearly)/i;
  const UID_RE = /^[A-Za-z0-9_-]{6,128}$/;

  function parseProduct(productId) {
    const m = PRODUCT_RE.exec(String(productId || ''));
    if (!m) return null;
    const count = parseInt(m[1], 10);
    if (!(count >= 1 && count <= 1000)) return null;
    return { count, billingType: m[2].toLowerCase() };
  }

  async function findUser(event) {
    const ids = [event.app_user_id, event.original_app_user_id].concat(Array.isArray(event.aliases) ? event.aliases : [])
      .filter(x => typeof x === 'string' && UID_RE.test(x));
    for (const id of [...new Set(ids)]) {
      const snap = await db.collection('users').doc(id).get();
      if (snap.exists) return id;
    }
    return null;
  }

  app.post('/api/play/webhook', wrap(async (req, res) => {
    const secret = process.env.REVENUECAT_WEBHOOK_AUTH;
    if (!secret) throw httpError(503, 'Play webhook is not configured');
    if (!safeCompare(req.headers.authorization, secret)) throw httpError(401, 'Unauthorized');

    const event = req.body && req.body.event;
    if (!event || !event.type) return res.json({ ok: true, ignored: 'no event' });
    if (event.type === 'TEST') return res.json({ ok: true, test: true });

    const eventId = String(event.id || [event.type, event.transaction_id, event.event_timestamp_ms].join('_'))
      .replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 200);
    const uid = await findUser(event);
    if (!uid) {
      notifyOwner('play-unknown-user', 'A Play purchase event arrived for a user that was not found. In FlutterFlow, log in to RevenueCat with the Firebase user id.');
      return res.json({ ok: true, ignored: 'unknown user' });
    }

    const when = Number(event.event_timestamp_ms) || Date.now();
    const result = await db.runTransaction(async t => {
      const evRef = db.collection('play_events').doc(eventId);
      const userRef = db.collection('users').doc(uid);
      const [evSnap, userSnap] = await Promise.all([t.get(evRef), t.get(userRef)]);
      if (evSnap.exists) return { ignored: 'duplicate' };
      const u = userSnap.data() || {};
      const log = {
        uid, type: String(event.type), product: String(event.product_id || '').slice(0, 80),
        environment: String(event.environment || '').slice(0, 20), eventMs: when, created: Date.now()
      };
      t.set(evRef, log);

      if (u.playLastEventMs && when < u.playLastEventMs && event.type !== 'BILLING_ISSUE') return { ignored: 'older event' };

      if (GRANT_EVENTS.includes(event.type)) {
        const expiry = Number(event.expiration_at_ms);
        const productId = event.type === 'PRODUCT_CHANGE' && event.new_product_id ? event.new_product_id : event.product_id;
        const prod = parseProduct(productId);
        if (!prod || !Number.isFinite(expiry) || expiry <= Date.now()) return { ignored: 'not a usable purchase' };
        const otherExpiry = u.billingSource === 'play' ? 0 : (u.planExpiry || 0);
        const planExpiry = Math.max(expiry, otherExpiry);
        t.set(userRef, {
          isPro: true, planExpiry, cameraCount: prod.count, billingType: prod.billingType,
          billingSource: 'play', playProductId: String(productId).slice(0, 80), playAutoRenew: true, playLastEventMs: when
        }, { merge: true });
        t.set(db.collection('play_subscriptions').doc(uid), {
          uid, lastEventType: String(event.type), productId: String(productId).slice(0, 80), expiry,
          environment: log.environment, updated: Date.now()
        }, { merge: true });
        return { granted: true, expiry: planExpiry };
      }

      if (event.type === 'EXPIRATION') {
        const exp = Number(event.expiration_at_ms) || Date.now();
        if (u.billingSource === 'play' && (u.planExpiry || 0) <= exp + 60000) {
          t.set(userRef, { isPro: false, planExpiry: Math.min(exp, Date.now()), playAutoRenew: false, playLastEventMs: when }, { merge: true });
          return { revoked: true };
        }
        return { ignored: 'plan is not from Play or was already extended' };
      }

      if (event.type === 'CANCELLATION') {
        if (u.billingSource === 'play') t.set(userRef, { playAutoRenew: false, playLastEventMs: when }, { merge: true });
        return { noted: 'cancelled, access stays until the end of the paid period' };
      }

      if (event.type === 'BILLING_ISSUE') return { billingIssue: true };
      return { ignored: 'event type not used' };
    });

    if (result.billingIssue) {
      const u = (await db.collection('users').doc(uid).get()).data() || {};
      await createAlert(uid, u, { alertType: 'Payment', message: 'Your Google Play payment could not be collected. Please update your payment method in Google Play.' });
    }
    res.json({ ok: true, ...result });
  }));
};