'use strict';
// DVR bridge (backend side only). The owner creates a bridge in the app and gets a token ONCE.
// A small program on the shop's old phone/PC then calls /api/dvr/heartbeat with header X-Bridge-Token.
// Only a hash of the token is stored, so a leaked database does not leak working tokens.
module.exports = function register(app, core) {
  const { auth, clientIp, crypto, db, envInt, httpError, planActive, rateLimit, requirePro, uploadFor, userLimiter, wrap } = core;

  const hashToken = t => (t ? crypto.createHash('sha256').update(String(t)).digest('hex') : '');
  const TOKEN_RE = /^dvr_[a-f0-9]{48}$/;
  const ONLINE_MS = 5 * 60 * 1000;
  // DVR review 5 Dec 2026: a camera id is a plain record id. Ids with '/' or very long ids made the database
  // lookup fail with a server error; they are now skipped.
  const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

  const publicBridge = d => {
    const { tokenHash, ...rest } = d.data();
    const seen = rest.lastSeen || 0;
    return { id: d.id, ...rest, status: !seen ? 'never_connected' : (Date.now() - seen < ONLINE_MS ? 'online' : 'offline') };
  };

  const heartbeatLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, max: envInt('DVR_HEARTBEATS_PER_HOUR', 120), standardHeaders: true, legacyHeaders: false,
    keyGenerator: req => hashToken(req.headers['x-bridge-token']) || clientIp(req),
    message: { error: 'Too many heartbeats - slow down', code: 'TOO_MANY' }
  });

  // Owner creates a bridge. The token is shown only in this response.
  app.post('/api/dvr/register', auth, requirePro, userLimiter(20), wrap(async (req, res) => {
    const uid = req.user.uid, b = req.body || {};
    const existing = await db.collection('dvr_bridges').where('uid', '==', uid).limit(20).get();
    const max = envInt('DVR_MAX_BRIDGES', 5);
    if (existing.size >= max) throw httpError(403, `Maximum ${max} bridges reached`);
    const name = String(b.name || `Bridge ${existing.size + 1}`).trim().slice(0, 80);
    let cameraIds = [];
    if (Array.isArray(b.cameraIds) && b.cameraIds.length) {
      const ids = [...new Set(b.cameraIds.map(String))].filter(id => ID_RE.test(id)).slice(0, 64);
      const snaps = ids.length ? await db.getAll(...ids.map(id => db.collection('cameras').doc(id))) : [];
      cameraIds = snaps.filter(s => s.exists && s.data().uid === uid).map(s => s.id);
    }
    const token = 'dvr_' + crypto.randomBytes(24).toString('hex');
    const ref = await db.collection('dvr_bridges').add({ uid, name, tokenHash: hashToken(token), cameraIds, created: Date.now(), lastSeen: null, health: null });
    res.json({ success: true, id: ref.id, name, token, note: 'Save this token now. It will not be shown again.' });
  }));

  // The bridge token is the key (no login). Checks the token, the account and the plan; sets req.bridge.
  // req.user carries only the owner's id, so the upload gate counts the bridge's pictures as that customer's.
  const bridgeAuth = wrap(async (req, res, next) => {
    const token = String(req.headers['x-bridge-token'] || '');
    if (!TOKEN_RE.test(token)) throw httpError(401, 'Unauthorized');
    const found = await db.collection('dvr_bridges').where('tokenHash', '==', hashToken(token)).limit(1).get();
    if (found.empty) throw httpError(401, 'Unauthorized');
    const bridgeRef = found.docs[0].ref, bridge = found.docs[0].data(), uid = bridge.uid;
    const u = (await db.collection('users').doc(uid).get()).data();
    if (!u || u.deleteRequestedAt) throw httpError(403, 'Account is not active');
    if (!planActive(u)) throw httpError(403, 'Active subscription required');
    req.bridge = { id: found.docs[0].id, ref: bridgeRef, data: bridge, uid, u };
    req.user = { uid };
    next();
  });

  // Pictures from the bridge for the picture alerts (13 Dec 2026, docs/IPCAM_DVR_ALERTS_DESIGN.md).
  // The server decides: the heartbeat answer lists the channels that need pictures right now, and how often.
  const FRAME_SEC = Math.max(10, envInt('DVR_FRAME_SEC', 30));
  const FRAME_MAX_CHANNELS = Math.max(1, envInt('DVR_FRAME_MAX_CHANNELS', 8));
  const FRAME_MAX_BYTES = 1536 * 1024;
  const frameCameras = bridge => (Array.isArray(bridge.cameraIds) ? bridge.cameraIds : []).slice(0, FRAME_MAX_CHANNELS);
  function framePlan(bridge, u, now) {
    const on = app.locals.alertToolsNow ? app.locals.alertToolsNow(u, now) : {};
    const tools = Object.keys(on).filter(k => on[k]);
    return { everySec: FRAME_SEC, cameras: tools.length ? frameCameras(bridge).map(cameraId => ({ cameraId, tools })) : [] };
  }
  const frameLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, max: envInt('DVR_FRAMES_PER_HOUR', 1000), standardHeaders: true, legacyHeaders: false,
    keyGenerator: req => 'frame:' + (hashToken(req.headers['x-bridge-token']) || clientIp(req)),
    message: { error: 'Too many pictures - slow down', code: 'TOO_MANY' }
  });
  const lastFrameAt = new Map(); // "<bridge>:<camera>" -> time of the last picture (in memory; the gap is a cost guard)

  // Called by the bridge program. No login: the token is the key.
  // Body: { version, cameras: [{ cameraId, online }] }. Cameras that are online get fresh health, so the
  // camera-health cron raises "Camera Offline" for channels that stop reporting.
  // The answer also has frames: { everySec, cameras: [{ cameraId, tools }] } (empty when no picture alert is on now).
  app.post('/api/dvr/heartbeat', heartbeatLimiter, bridgeAuth, wrap(async (req, res) => {
    const { ref: bridgeRef, data: bridge, uid, u } = req.bridge;
    const b = req.body || {}, now = Date.now();
    const list = (Array.isArray(b.cameras) ? b.cameras : []).filter(c => c && ID_RE.test(String(c.cameraId || ''))).slice(0, 64);
    let updated = 0;
    if (list.length) {
      const snaps = await db.getAll(...list.map(c => db.collection('cameras').doc(String(c.cameraId))));
      const batch = db.batch();
      snaps.forEach((s, i) => {
        if (!s.exists || s.data().uid !== uid) return;
        if (list[i].online === true || list[i].online === 'true') {
          batch.update(s.ref, { health: { battery: null, charging: false, storageFreeMb: null, network: 'wifi', updatedAt: now } });
          updated++;
        }
      });
      if (updated) await batch.commit();
    }
    await bridgeRef.update({ lastSeen: now, version: String(b.version || '').slice(0, 20), health: { reported: list.length, online: updated } });
    res.json({ success: true, serverTime: now, camerasUpdated: updated, frames: framePlan(bridge, u, now) });
  }));

  // One picture from a bridge channel: form fields frame (JPEG, at most 1.5 MB) and cameraId.
  // Only a camera of the same account that is on this bridge's list (the first DVR_FRAME_MAX_CHANNELS), only while a
  // picture alert is on, and at most one picture per camera every DVR_FRAME_SEC/2 seconds. The picture is never saved.
  app.post('/api/dvr/frame', frameLimiter, bridgeAuth, uploadFor('image').single('frame'), wrap(async (req, res) => {
    const { id: bridgeId, data: bridge, uid, u } = req.bridge;
    if (!req.file) throw httpError(400, 'NO_FRAME');
    if (req.file.size > FRAME_MAX_BYTES) throw httpError(413, 'The picture must be under 1.5 MB');
    const cameraId = String((req.body && req.body.cameraId) || '');
    if (!ID_RE.test(cameraId) || !frameCameras(bridge).includes(cameraId)) throw httpError(403, 'This camera is not on this bridge');
    const cam = await db.collection('cameras').doc(cameraId).get();
    if (!cam.exists || cam.data().uid !== uid) throw httpError(403, 'This camera is not on this bridge');
    const now = Date.now();
    const plan = framePlan(bridge, u, now);
    if (!plan.cameras.length) return res.json({ success: true, skipped: 'No picture alert is on right now.', frames: plan });
    const k = bridgeId + ':' + cameraId;
    if (now - (lastFrameAt.get(k) || 0) < (FRAME_SEC / 2) * 1000) {
      res.set('Retry-After', String(Math.ceil(FRAME_SEC / 2)));
      throw httpError(429, 'Pictures are coming too fast for this camera');
    }
    if (lastFrameAt.size > 10000) lastFrameAt.clear();
    lastFrameAt.set(k, now);
    const out = await app.locals.analyzeFrame(uid, u, { cameraId, label: cam.data().name, buffer: req.file.buffer, fileName: 'frame.jpg' });
    res.json({ success: true, ...out, stored: 'counts only - image not saved' });
  }));

  app.get('/api/dvr/list', auth, wrap(async (req, res) => {
    const snap = await db.collection('dvr_bridges').where('uid', '==', req.user.uid).limit(20).get();
    res.json({ count: snap.size, bridges: snap.docs.map(publicBridge) });
  }));

  app.delete('/api/dvr/:id', auth, wrap(async (req, res) => {
    const ref = db.collection('dvr_bridges').doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists || snap.data().uid !== req.user.uid) throw httpError(404, 'Bridge not found');
    await ref.delete();
    res.json({ success: true });
  }));
};