'use strict';
// Consent-based face matching (OpenCV YuNet + SFace, run by the Python service).
// A face photo becomes a 128-number template. Only the template is stored, encrypted per customer; the photo is never saved.
// It can only match people who were added with their consent. It is a helper, not proof of identity.
const FormData = require('form-data');

module.exports = function register(app, core) {
  const {
    PYTHON_AI_URL, PYTHON_SECRET, addUsage, auth, bucket, db, decryptBuffer, deleteWhere, encryptText, envInt, fetch, getTime,
    httpError, recentDocs, requirePro, uploadFor, userLimiter, wrap
  } = core;

  const MATCH_MIN = parseFloat(process.env.FACE_MATCH_MIN) || 0.363;      // cosine score published for SFace as "same person"
  const CONFIRM_BELOW = parseFloat(process.env.FACE_CONFIRM_BELOW) || 0.5; // below this, a human must confirm
  // There is NO limit on the number of people a customer can add (owner order, 10 Dec 2026). READ_CEILING only bounds
  // the size of ONE database read, so a runaway account cannot make one request unbounded.
  const READ_CEILING = envInt('FACE_READ_CEILING', 5000);

  async function embedPhoto(file) {
    const form = new FormData();
    form.append('file', file.buffer, { filename: 'face.jpg', contentType: file.mimetype || 'image/jpeg' });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), envInt('PYTHON_TIMEOUT_SEC', 60) * 1000);
    try {
      const r = await fetch(`${PYTHON_AI_URL}/face/embed`, {
        method: 'POST', body: form, headers: { 'X-CORE-SECRET': PYTHON_SECRET, ...form.getHeaders() }, signal: controller.signal
      });
      let data = {};
      try { data = await r.json(); } catch (e) { /* not JSON */ }
      if (r.status === 503) throw httpError(502, 'Face service is not ready, try again in a minute');
      if (r.status === 400) throw httpError(400, data.error || 'Could not read the photo');
      if (!r.ok) throw httpError(502, 'Face service error');
      return data;
    } catch (e) {
      if (e.name === 'AbortError') throw httpError(502, 'Face service timeout - it may be waking up, retry in a minute');
      if (!e.status) throw httpError(502, 'Face service unreachable');
      throw e;
    } finally { clearTimeout(timer); }
  }

  // The other routes call the service through this object, so a test can replace "embed".
  const api = { embed: embedPhoto };
  app.locals.faceMatch = api;

  const validVector = v => Array.isArray(v) && v.length === 128 && v.every(x => typeof x === 'number' && Number.isFinite(x));
  function cosine(a, b) {
    let dot = 0, na = 0, nb = 0;
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
  }

  // Add a person with their consent: 1 to 3 clear photos of the same person (one face in each). Only the averaged numeric
  // face code is stored, encrypted per customer; the photos are never saved. A child or an elderly person needs the guardian's agreement too.
  const KINDS = ['staff', 'family', 'child', 'elderly', 'relative', 'other'];
  const average = vecs => {
    const out = new Array(128).fill(0);
    for (const v of vecs) {
      const n = Math.sqrt(v.reduce((a, x) => a + x * x, 0)) || 1;
      v.forEach((x, i) => { out[i] += x / n; });
    }
    return out.map(x => x / vecs.length);
  };

  // The customer's people with their face codes decrypted (in memory only, for one request).
  async function loadKnown(uid) {
    const snap = await db.collection('faces').where('uid', '==', uid).limit(READ_CEILING).get();
    const known = [];
    snap.docs.forEach(d => {
      const x = d.data();
      if (!x.embEnc) return;
      try {
        const vec = JSON.parse(decryptBuffer(Buffer.from(x.embEnc, 'base64'), uid).toString('utf8'));
        if (validVector(vec)) known.push({ id: d.id, name: x.name, role: x.role, vec });
      } catch (e) { /* skip an unreadable template */ }
    });
    return known;
  }

  const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];
  // Where each face is in the photo, counted from the left: "second from the left of 3 faces".
  function addPositions(faces) {
    const order = faces.map((f, i) => ({ i, x: Array.isArray(f.box) ? Number(f.box[0]) + Number(f.box[2]) / 2 : 0 })).sort((a, b) => a.x - b.x);
    order.forEach((o, rank) => {
      const f = faces[o.i];
      f.fromLeft = rank + 1;
      f.of = faces.length;
      f.position = faces.length === 1 ? 'the only face in the photo' : `${ORDINALS[rank] || (rank + 1) + 'th'} from the left of ${faces.length} faces`;
    });
    return faces;
  }

  // Compare every face in one photo with this customer's people. Only people added with consent can be named.
  async function matchPhoto(uid, file, known) {
    const list = known || await loadKnown(uid);
    if (!list.length) return { enrolled: 0, facesFound: 0, faces: [] };
    const out = await api.embed(file);
    const found = Array.isArray(out.faces) ? out.faces.filter(f => f && validVector(f.embedding)) : [];
    const faces = found.map(f => {
      let best = null, bestScore = -1;
      for (const k of list) {
        const s = cosine(f.embedding, k.vec);
        if (s > bestScore) { bestScore = s; best = k; }
      }
      const matched = !!best && bestScore >= MATCH_MIN;
      return {
        box: f.box, matched, score: Math.round(bestScore * 1000) / 1000,
        askConfirm: matched && bestScore < CONFIRM_BELOW,
        person: matched ? { id: best.id, name: best.name, role: best.role } : null
      };
    });
    return { enrolled: list.length, facesFound: faces.length, faces: addPositions(faces) };
  }
  api.loadKnown = loadKnown;
  api.matchPhoto = matchPhoto;

  // A stored clip of this camera that covers the moment (phone-clock times), if any.
  async function clipFor(uid, cameraId, atMs) {
    if (!cameraId) return null;
    const snap = await db.collection('offline_clips').where('uid', '==', uid).limit(300).get();
    const hit = snap.docs.find(d => { const x = d.data(); return x.cameraId === cameraId && x.deviceStartMs <= atMs && atMs <= x.deviceEndMs; });
    return hit ? hit.id : null;
  }
  const iso = ms => (typeof ms === 'number' && ms > 0 ? new Date(ms).toISOString() : null);
  const eventShape = e => (e ? {
    cameraId: e.cameraId || null, camera: e.cameraName || null, at: iso(e.at), score: e.score, needsConfirm: !!e.needsConfirm, clipId: e.clipId || null
  } : null);
  const eventId = (uid, personId) => `${uid}__${personId}`;
  // The newest camera sighting of one person (one small record per person, replaced by every newer sighting).
  async function lastEvent(uid, personId) {
    const s = await db.collection('face_events').doc(eventId(uid, personId)).get();
    return s.exists && s.data().uid === uid ? eventShape(s.data()) : null;
  }
  api.lastEvent = lastEvent;

  // A camera frame with a person in it: match the faces and remember where and when each known person was seen.
  async function sightFrame(uid, cameraId, cameraName, file, nowMs) {
    const r = await matchPhoto(uid, file);
    const best = new Map();
    for (const f of r.faces) {
      if (!f.matched) continue;
      const old = best.get(f.person.id);
      if (!old || f.score > old.score) best.set(f.person.id, f);
    }
    for (const [personId, f] of best) {
      const clipId = await clipFor(uid, cameraId, nowMs).catch(() => null);
      await db.collection('face_events').doc(eventId(uid, personId)).set({
        uid, personId, cameraId: cameraId || null, cameraName: cameraName || null, at: nowMs, score: f.score, needsConfirm: f.askConfirm, clipId, expiresAt: new Date(nowMs + 30 * 86400000)
      });
    }
    return { enrolled: r.enrolled, facesFound: r.facesFound, matched: best.size };
  }
  api.sightFrame = sightFrame;

  app.post('/api/facematch/enroll', auth, requirePro, userLimiter(30), uploadFor('faces').array('face', 3), wrap(async (req, res) => {
    const files = req.files || [];
    if (!files.length) throw httpError(400, 'NO_FACE');
    if (req.body.consent !== 'true' && req.body.consent !== true) throw httpError(400, 'Consent of the person is required');
    const name = String(req.body.name || '').trim().slice(0, 80);
    if (!name) throw httpError(400, 'name required');
    const kind = KINDS.includes(String(req.body.role || '').toLowerCase()) ? String(req.body.role).toLowerCase() : 'staff';
    const guardian = req.body.guardian === 'true' || req.body.guardian === true;
    if ((kind === 'child' || kind === 'elderly') && !guardian) throw httpError(400, 'The guardian must agree for a child or an elderly person');
    const uid = req.user.uid;
    const vecs = [];
    for (const f of files) {
      const out = await api.embed(f);
      if (!out.count) throw httpError(400, 'No clear face found. Use a bright, front-facing photo.');
      if (out.count > 1) throw httpError(400, 'Please use a photo with only one face.');
      if (!validVector(out.faces[0].embedding)) throw httpError(502, 'Face service returned an unexpected answer');
      vecs.push(out.faces[0].embedding);
    }
    // All photos must show the same person, otherwise one wrong photo would weaken the match for everybody.
    for (let i = 1; i < vecs.length; i++) {
      if (cosine(vecs[0], vecs[i]) < MATCH_MIN) throw httpError(400, 'The photos do not look like the same person. Use photos of one person only.');
    }
    const vec = vecs.length === 1 ? vecs[0] : average(vecs);
    const wt = getTime(req.body.timezone);
    const ref = await db.collection('faces').add({
      uid, name, nameLower: name.toLowerCase(), role: kind, kind,
      purpose: String(req.body.purpose || (kind === 'staff' ? 'Staff attendance' : 'Family safety')).slice(0, 100),
      consent: true, consentTimestamp: wt.utcExact, consentText: 'face-v1', guardianAgreed: (kind === 'child' || kind === 'elderly') ? true : null,
      addedBy: req.actor && req.actor.isHolder ? 'holder' : 'owner',
      photoCount: vecs.length, embEnc: encryptText(JSON.stringify(vec), uid), embModel: 'sface-2021dec', path: null, size: 0, created: wt.ts
    });
    res.json({ success: true, id: ref.id, photos: vecs.length });
  }));

  // Compare a photo with the people added by this customer.
  app.post('/api/facematch/identify', auth, requirePro, userLimiter(60), uploadFor('image').single('face'), wrap(async (req, res) => {
    if (!req.file) throw httpError(400, 'NO_FACE');
    const known = await loadKnown(req.user.uid);
    if (!known.length) throw httpError(400, 'No people added yet. Add a person with their consent first.');
    const r = await matchPhoto(req.user.uid, req.file, known);
    if (!r.facesFound) return res.json({ facesFound: 0, results: [], message: 'No clear face found in this photo' });
    res.json({
      facesFound: r.facesFound, results: r.faces,
      note: 'This is a helper, not proof of identity. A person should confirm before any action is taken.'
    });
  }));

  app.get('/api/facematch/list', auth, wrap(async (req, res) => {
    const snap = await db.collection('faces').where('uid', '==', req.user.uid).limit(READ_CEILING).get();
    const people = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(x => x.embEnc)
      .map(x => ({ id: x.id, name: x.name, role: x.role, kind: x.kind || x.role, purpose: x.purpose, created: x.created, consentTimestamp: x.consentTimestamp || null, photoCount: x.photoCount || 1, lastInAt: x.lastInAt || null, lastOutAt: x.lastOutAt || null }));
    res.json({ count: people.length, people });
  }));

  // Erases one saved person completely. DELETE /api/faces/:id is the old name of the same action (M3: it used to keep
  // the attendance records and the last sighting). A person added by the old faces/add route also had an encrypted
  // photo in storage: it is deleted first, and if that fails nothing is removed, so the customer can try again.
  const erasePerson = wrap(async (req, res) => {
    const ref = db.collection('faces').doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists || snap.data().uid !== req.user.uid) throw httpError(404, 'Not found');
    const x = snap.data();
    if (x.path) {
      // B2 answers success for a file that is already gone, so any error here is real.
      try { await bucket.file(x.path).delete(); }
      catch (e) { throw httpError(503, 'The photo could not be erased right now. Please try again.'); }
      if (x.size) await addUsage(req.user.uid, -x.size);
    }
    await ref.delete();
    // The person's check-in records carry their name, so they go too, and so does the last camera sighting.
    await deleteWhere('attendance', 'personId', req.params.id);
    await db.collection('face_events').doc(eventId(req.user.uid, req.params.id)).delete().catch(() => {});
    res.json({ success: true, message: 'Face data erased' });
  });
  app.delete('/api/facematch/:id', auth, erasePerson);
  app.delete('/api/faces/:id', auth, erasePerson);

  // Where was this person last? Only people added with consent. A camera sighting exists only when a camera sent
  // frames with the faces tool on (POST /api/watch/frame, tools=faces); the staff check-in times are separate.
  app.get('/api/facematch/:id/last-seen', auth, wrap(async (req, res) => {
    const snap = await db.collection('faces').doc(req.params.id).get();
    if (!snap.exists || snap.data().uid !== req.user.uid || !snap.data().embEnc) throw httpError(404, 'Not found');
    const x = snap.data();
    const hours = Math.min(Math.max(parseInt(req.query.hours, 10) || 6, 1), 24);
    const since = Date.now() - hours * 3600 * 1000;
    const alerts = (await recentDocs('alerts', 'userUid', req.user.uid, since, 50))
      .sort((a, b) => (b.created || 0) - (a.created || 0)).slice(0, 10)
      .map(a => ({ type: a.alertType || 'Unknown', at: a.createdAtExact || null, camera: a.cameraName || a.cameraId || null, note: String(a.message || '').slice(0, 160) }));
    const ev = await lastEvent(req.user.uid, snap.id);
    res.json({
      person: { id: snap.id, name: x.name, role: x.role },
      lastCheckIn: iso(x.lastInAt), lastCheckOut: iso(x.lastOutAt),
      seenOnCamera: !!ev, camera: ev ? { id: ev.cameraId, name: ev.camera } : null, seenAt: ev ? ev.at : null,
      needsConfirm: ev ? ev.needsConfirm : false, clip: ev && ev.clipId ? { id: ev.clipId } : null,
      note: ev
        ? 'This is the newest time a camera matched this face. It is a helper, not proof; please confirm.'
        : 'No camera sighting is recorded for this person. Cameras only match faces when they send frames with the faces tool switched on. The times above are staff check-ins.',
      hours, alerts
    });
  }));
};
