'use strict';
// Account, profile, team, feedback, public lists and emergency numbers.
module.exports = function register(app, core) {
  const {
    AGENTS, AI_TOOLS, CATEGORIES, COUNTRY_CODES, LANGUAGES,
    auth, authAdmin, chatCrypto, claimFreeStorage, cleanOwnCategories, cleanPlaceInput, clientIp, db, eraseUserData, freeBytesOf, FV, getTime, holderCan, holderLinkOf, HOLDER_PERMS, httpError, limitOf, MAX_APP_HOLDERS, notifyOwner,
    num, percentOf, placeOf, planActive, publicCamera, rateLimit, userLimiter, wrap
  } = core;

  const PHONE_RE = /^\+[1-9]\d{7,14}$/;
  const isEmail = v => typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
  const isStrongPassword = p => typeof p === 'string' && p.length >= 8 && /[a-z]/.test(p) && /[A-Z]/.test(p) && /\d/.test(p) && /[^A-Za-z0-9]/.test(p);
  const PW_RULE = 'Password needs 8+ characters with upper, lower, number and symbol';
  const coded = (status, message, apiCode) => Object.assign(httpError(status, message), { apiCode });
  // Sign up (12 Dec 2026): a Firebase login error gets its real status and a stable code, so the app can say the real
  // cause in the customer's language. Before, it became a 500 and the app said "Our server is not available right now".
  // The Firebase text itself is never sent back (it can hold the email or internal details).
  function signupError(e) {
    const code = String((e && e.code) || '');
    if (code === 'auth/email-already-exists') return coded(409, 'This email already has an account. Please log in.', 'EMAIL_EXISTS');
    if (code === 'auth/invalid-email') return coded(400, 'Valid email required', 'INVALID_EMAIL');
    if (code === 'auth/invalid-password' || code === 'auth/password-does-not-meet-requirements') return coded(400, PW_RULE, 'WEAK_PASSWORD');
    if (code === 'auth/too-many-requests') return coded(429, 'Too many tries. Please wait a little and try again.', 'TOO_MANY');
    return e;
  }
  const registerLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 20, keyGenerator: clientIp, message: { error: 'Too many requests - try again later', code: 'TOO_MANY' } });

  // ---------- PUBLIC DATA ----------
  app.get('/', (req, res) => res.json({ ok: true, app: 'Secure Assistant', version: 'V15' }));
  app.get('/health', (req, res) => res.json({
    ok: true, version: 'V15', categories: CATEGORIES.length, languages: LANGUAGES.length, countries: COUNTRY_CODES.length,
    wahabReady: !!process.env.ANTHROPIC_API_KEY,
    ownerNoticesReady: !!(process.env.OWNER_TELEGRAM_BOT_TOKEN && process.env.OWNER_TELEGRAM_CHAT_ID)
  }));
  app.get('/api/languages', (req, res) => res.json({ languages: LANGUAGES, countryCodes: COUNTRY_CODES, search: ['voice', 'text', 'manual'] }));
  app.get('/api/countries', (req, res) => res.json({ count: COUNTRY_CODES.length, countries: COUNTRY_CODES }));
  app.get('/api/categories', (req, res) => res.json(CATEGORIES));
  app.get('/api/categories/detailed', (req, res) => res.json({ count: CATEGORIES.length, categories: CATEGORIES }));
  app.get('/api/ai-tools', (req, res) => res.json(AI_TOOLS));

  // "Who came and where did they go" needs face recognition and recorder (DVR) access, which are not built yet.
  app.post('/api/live-search', auth, (req, res) => res.json({
    available: false, status: 'coming_soon',
    message: 'Live Search (who came, where did they go) is coming soon. It needs face recognition and recorder access, which are not available yet.'
  }));

  // ---------- AUTH / PROFILE ----------
  // Security review 10 Dec 2026 (M2): the first profile gets the same limits as update-profile. A value that fails a
  // check falls back to the default instead of blocking the signup.
  const validTz = tz => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch (e) { return false; } };
  const inRange = (v, max) => { const n = num(v); return n !== null && Math.abs(n) <= max ? n : null; };
  function buildUserDoc(uid, b, extra = {}) {
    const photo = String(b.photoUrl || '').trim(), lang = String(b.language || ''), tz = String(b.timezone || '').slice(0, 64);
    return {
      uid, email: String(b.email || '').slice(0, 200), phone: '', name: String(b.name || '').trim().slice(0, 100),
      photoUrl: /^https:\/\/[^\s"'<>]+$/.test(photo) && photo.length <= 500 ? photo : '', address: String(b.address || '').trim().slice(0, 300),
      countryCode: String(b.countryCode || '').split(' ')[0].slice(0, 8), countryIso: String(b.countryIso || '').toUpperCase().slice(0, 2),
      language: /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(lang) ? lang : 'en', timezone: tz && validTz(tz) ? tz : 'UTC',
      location: { lat: inRange(b.lat, 90), lng: inRange(b.lng, 180) },
      // The free 5 GB comes only from claimFreeStorage (once per verified phone number), so a new account starts at 0.
      created: Date.now(), storageUsed: 0, storageLimit: 0, freeBytes: 0, ...extra
    };
  }
  // A failed claim never blocks login or signup; the next phone check (or the daily job) can try again.
  const tryClaim = (uid, phone) => claimFreeStorage(uid, phone).catch(e => { console.warn('free storage claim failed:', e.message); return false; });
  async function verifyPhoneToken(phone, token) {
    if (!PHONE_RE.test(phone || '')) throw httpError(400, 'Phone must be in +countrycode format');
    if (!token) throw httpError(400, 'Phone OTP verification token required');
    let dec;
    try { dec = await authAdmin.verifyIdToken(token); } catch (e) { throw httpError(400, 'Invalid phone verification token'); }
    if (dec.phone_number !== phone) throw httpError(400, 'Phone does not match the verified number');
  }

  app.post('/api/auth/register', registerLimiter, wrap(async (req, res) => {
    const b = req.body || {};
    if (!isEmail(b.email)) throw coded(400, 'Valid email required', 'INVALID_EMAIL');
    if (!isStrongPassword(b.password)) throw coded(400, PW_RULE, 'WEAK_PASSWORD');
    const phoneOk = b.phone ? (await verifyPhoneToken(b.phone, b.phoneIdToken), true) : false;
    let user;
    try { user = await authAdmin.createUser({ email: b.email, password: b.password, displayName: b.name || undefined, photoURL: b.photoUrl || undefined }); }
    catch (e) { throw signupError(e); }
    try {
      const doc = buildUserDoc(user.uid, b, { phone: phoneOk ? b.phone : '', phoneVerified: phoneOk });
      await db.collection('users').doc(user.uid).set(doc, { merge: true });
      if (phoneOk) await tryClaim(user.uid, b.phone);
      res.json({ success: true, uid: user.uid, token: await authAdmin.createCustomToken(user.uid) });
    } catch (e) { await authAdmin.deleteUser(user.uid).catch(() => {}); throw e; }
  }));

  // A holder's own login has its own small profile (name, language, terms); it never touches the owner's account.
  app.post('/api/auth/init-profile', auth, wrap(async (req, res) => {
    const selfUid = req.actor.uid;
    const ref = db.collection('users').doc(selfUid);
    const snap = await ref.get();
    if (!snap.exists) {
      await ref.set(buildUserDoc(selfUid, { ...req.body, email: req.user.email || (req.body || {}).email }, { phone: req.user.phone, phoneVerified: !!req.user.phone }));
      if (req.user.phone && !req.actor.isHolder) await tryClaim(selfUid, req.user.phone);
    }
    res.json({ success: true, user: publicUser((await ref.get()).data()) });
  }));

  app.post('/api/auth/update-profile', auth, wrap(async (req, res) => {
    const b = req.body || {}, selfUid = req.actor.uid;
    const authUpdate = {}, updates = {};
    // Security review 5 Dec 2026: every field is checked and limited in length.
    if (b.name !== undefined) { const n = String(b.name).trim().slice(0, 100); updates.name = n; authUpdate.displayName = n || null; }
    if (b.photoUrl !== undefined) {
      const p = String(b.photoUrl || '').trim();
      if (p && (!/^https:\/\/[^\s"'<>]+$/.test(p) || p.length > 500)) throw httpError(400, 'Photo link must be an https address');
      updates.photoUrl = p; authUpdate.photoURL = p || null;
    }
    if (b.newEmail !== undefined) {
      if (!isEmail(b.newEmail) || String(b.newEmail).length > 200) throw httpError(400, 'Valid email required');
      updates.email = b.newEmail; authUpdate.email = b.newEmail; authUpdate.emailVerified = false;
    }
    if (b.phone !== undefined) { await verifyPhoneToken(b.phone, b.phoneIdToken); updates.phone = b.phone; updates.phoneVerified = true; }
    if (b.address !== undefined) updates.address = String(b.address).trim().slice(0, 300);
    if (b.language !== undefined) {
      if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(String(b.language))) throw httpError(400, 'Invalid language code');
      updates.language = String(b.language);
    }
    if (b.timezone !== undefined) {
      const tz = String(b.timezone).slice(0, 64);
      try { new Intl.DateTimeFormat('en', { timeZone: tz }); } catch (e) { throw httpError(400, 'Invalid timezone'); }
      updates.timezone = tz;
    }
    // The customer agreed to the Terms and the Privacy Policy: the version and the time are checked, nothing else is stored.
    if (b.termsVersion !== undefined || b.termsAcceptedAt !== undefined) {
      const v = String(b.termsVersion || '').trim();
      if (!/^[0-9A-Za-z._-]{1,20}$/.test(v)) throw httpError(400, 'Invalid terms version');
      const at = new Date(String(b.termsAcceptedAt || ''));
      if (isNaN(at.getTime()) || at.getTime() < Date.UTC(2026, 0, 1) || at.getTime() > Date.now() + 10 * 60 * 1000) throw httpError(400, 'Invalid terms time');
      updates.termsVersion = v; updates.termsAcceptedAt = at.toISOString();
    }
    if (b.biometricLock !== undefined) updates.biometricLock = b.biometricLock === true || b.biometricLock === 'true';
    if (b.countryCode !== undefined) updates.countryCode = String(b.countryCode).split(' ')[0].slice(0, 8);
    if (b.countryIso !== undefined) updates.countryIso = String(b.countryIso).toUpperCase().slice(0, 2);
    if (b.lat !== undefined || b.lng !== undefined) updates.location = { lat: num(b.lat), lng: num(b.lng) };
    if (!Object.keys(updates).length) throw httpError(400, 'No fields to update');
    if (Object.keys(authUpdate).length) {
      // The Firebase error text is never sent back (it can contain an email or internal details).
      try { await authAdmin.updateUser(selfUid, authUpdate); }
      catch (e) {
        const code = String(e.code || '');
        if (code === 'auth/email-already-exists') throw coded(409, 'This email is already used by another account.', 'EMAIL_EXISTS');
        if (code === 'auth/invalid-email') throw coded(400, 'Valid email required', 'INVALID_EMAIL');
        throw httpError(400, 'Could not update the login details. Please try again.');
      }
    }
    updates.updatedAt = Date.now();
    await db.collection('users').doc(selfUid).set(updates, { merge: true });
    if (updates.phoneVerified && !req.actor.isHolder) await tryClaim(selfUid, updates.phone);
    res.json({ success: true, user: publicUser((await db.collection('users').doc(selfUid).get()).data()) });
  }));

  // ---------- MY PLACE (Settings > My place) ----------
  // Four optional free-text fields: place name, place type, team name and a short place label. Every login of the account can SEE
  // them; only holder 1 (the main owner) can change them. A holder is refused by the route table in core.js (PUT is not listed there)
  // and once more here. The data belongs to req.user.uid, which for a holder is the owner's account, so nobody can reach another account.
  app.get('/api/profile/place', auth, userLimiter(120), wrap(async (req, res) => {
    const u = (await db.collection('users').doc(req.user.uid).get()).data() || {};
    res.json({ success: true, place: placeOf(u), canEdit: !(req.actor && req.actor.isHolder) });
  }));

  app.put('/api/profile/place', auth, userLimiter(60), wrap(async (req, res) => {
    if (req.actor && req.actor.isHolder) throw Object.assign(httpError(403, 'Only the main owner can do this'), { apiCode: 'HOLDER_NOT_ALLOWED' });
    const input = cleanPlaceInput(req.body || {}); // only the fields that were sent, cleaned (HTML removed, 2 to 60 characters)
    const u = (await db.collection('users').doc(req.user.uid).get()).data() || {};
    const place = { ...placeOf(u), ...input };
    await db.collection('users').doc(req.user.uid).set({ myPlace: { ...place, updatedAt: Date.now() } }, { merge: true });
    res.json({ success: true, place, canEdit: true });
  }));

  app.post('/api/feedback', auth, userLimiter(20), wrap(async (req, res) => {
    const b = req.body || {}, uid = req.user.uid;
    const type = ['wrong_alert', 'missed_alert', 'bug', 'idea', 'other'].includes(b.type) ? b.type : 'other';
    const message = String(b.message || '').trim().slice(0, 1000);
    const r = Number(b.rating), rating = Number.isInteger(r) && r >= 1 && r <= 5 ? r : null;
    const alertId = b.alertId ? String(b.alertId).slice(0, 80) : null;
    if (!message && !alertId && rating == null) throw httpError(400, 'Send a message, a rating or an alertId');
    await db.collection('feedback').add({
      uid, type, message, rating, alertId, cameraId: b.cameraId ? String(b.cameraId).slice(0, 80) : null,
      toolId: Number.isInteger(Number(b.toolId)) ? Number(b.toolId) : null, appVersion: String(b.appVersion || '').slice(0, 20), created: Date.now()
    });
    if (type === 'wrong_alert' && alertId) {
      const q = await db.collection('alerts').where('userUid', '==', uid).where('alertId', '==', alertId).limit(1).get();
      if (!q.empty) await q.docs[0].ref.update({ feedback: 'wrong', feedbackAt: Date.now() });
    }
    res.json({ success: true });
  }));

  const clientErrorLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 30, keyGenerator: clientIp, message: { error: 'Too many requests - try again later', code: 'TOO_MANY' } });
  const clientErrorTimes = [];
  app.post('/api/client-error', clientErrorLimiter, wrap(async (req, res) => {
    const b = req.body || {};
    let uid = null;
    const h = req.headers.authorization || '';
    if (h.startsWith('Bearer ')) { try { uid = (await authAdmin.verifyIdToken(h.slice(7))).uid; } catch (e) { uid = null; } }
    const now = Date.now();
    await db.collection('client_errors').add({
      uid, page: String(b.page || '').slice(0, 80), action: String(b.action || '').slice(0, 80), message: String(b.message || '').slice(0, 500),
      appVersion: String(b.appVersion || '').slice(0, 20), platform: String(b.platform || '').slice(0, 20), created: now
    });
    clientErrorTimes.push(now);
    while (clientErrorTimes.length && clientErrorTimes[0] < now - 10 * 60 * 1000) clientErrorTimes.shift();
    if (clientErrorTimes.length >= 10) notifyOwner('client-spike', `Many app errors: ${clientErrorTimes.length} in the last 10 minutes. Latest page: ${String(b.page || '?').slice(0, 40)}`, 60 * 60 * 1000);
    res.json({ success: true });
  }));

  // ---------- APP HOLDERS ----------
  // Up to 3 people (the main owner and 2 more) log in to ONE account, each with their own login. The owner invites by phone
  // number or email; the invited person logs in, sees the invitation and accepts it. Rules for what a holder may do are
  // enforced in core.js (HOLDER_ROUTES, default deny); docs/APP_HOLDERS.md lists them.
  const phoneNorm = v => { const d = String(v || '').replace(/\D/g, ''); return d ? '+' + d : ''; };
  const holderOut = x => ({
    id: x.id, name: x.name, phone: x.phone || '', email: x.email || '', role: 'App Holder', status: x.status || 'invited',
    permissions: (Array.isArray(x.permissions) ? x.permissions : []).filter(p => HOLDER_PERMS.includes(p)), created: x.created || null, linkedAt: x.linkedAt || null
  });
  const ownerNameOf = async ownerUid => String(((await db.collection('users').doc(ownerUid).get()).data() || {}).name || '').slice(0, 80);

  app.get('/api/team/list', auth, wrap(async (req, res) => {
    const ownerUid = req.user.uid;
    const [h, s] = await Promise.all([
      db.collection('team_holders').where('ownerUid', '==', ownerUid).get(),
      db.collection('team_staff').where('ownerUid', '==', ownerUid).get()
    ]);
    const holders = h.docs.map(d => ({ id: d.id, ...d.data() }));
    const base = { appHolders: { used: 1 + holders.length, max: MAX_APP_HOLDERS }, holdersLimit: MAX_APP_HOLDERS - 1, role: req.actor.isHolder ? 'holder' : 'owner', ownerName: await ownerNameOf(ownerUid) };
    if (req.actor.isHolder) {
      // A holder sees only their own entry and the names of the staff (no phone numbers, no other holder).
      const me = holders.find(x => x.id === req.actor.holderId);
      return res.json({ ...base, holders: me ? [holderOut(me)] : [], staff: s.docs.map(d => ({ id: d.id, name: d.data().name, role: d.data().role })) });
    }
    res.json({ ...base, holders: holders.map(holderOut), staff: s.docs.map(d => ({ id: d.id, ...d.data() })) });
  }));

  // Who am I in this app: the main owner or a holder of somebody else's account.
  app.get('/api/team/me', auth, wrap(async (req, res) => {
    const ownerUid = req.user.uid;
    const n = (await db.collection('team_holders').where('ownerUid', '==', ownerUid).get()).size;
    res.json({
      role: req.actor.isHolder ? 'holder' : 'owner', ownerName: req.actor.isHolder ? await ownerNameOf(ownerUid) : '',
      holderId: req.actor.isHolder ? req.actor.holderId : null, permissions: req.actor.isHolder ? req.actor.permissions : HOLDER_PERMS,
      appHolders: { used: 1 + n, max: MAX_APP_HOLDERS }
    });
  }));

  // Security review 5 Dec 2026: team entries are details of OTHER people, so every field is checked and limited.
  function teamFields(b, { needEmailOk = false } = {}) {
    const name = String(b.name || '').trim().slice(0, 80);
    if (!name) throw httpError(400, 'Name required');
    const phone = String(b.phone || '').trim();
    const digits = phone.replace(/\D/g, '').length;
    if (phone && (!/^\+?[0-9 ()\-]{6,24}$/.test(phone) || digits < 6 || digits > 15)) throw httpError(400, 'Phone number is not valid');
    const email = String(b.email || '').trim();
    if (needEmailOk && email && (!isEmail(email) || email.length > 200)) throw httpError(400, 'Valid email required');
    return { name, phone, email };
  }
  const inviteHolder = wrap(async (req, res) => {
    const f = teamFields(req.body || {}, { needEmailOk: true });
    if (!f.phone && !f.email) throw httpError(400, 'Enter a phone number or an email, so the person can log in');
    const ownerUid = req.user.uid;
    const u = (await db.collection('users').doc(ownerUid).get()).data() || {};
    let pn = phoneNorm(f.phone);
    if (pn && !f.phone.trim().startsWith('+')) pn = phoneNorm((u.countryCode || '') + pn.replace(/^\+0*/, '')); // no "+": use the owner's country code
    if (pn && !/^\+[1-9]\d{7,14}$/.test(pn)) throw httpError(400, 'Phone must include the country code, for example +919812345678');
    const el = f.email.toLowerCase();
    if ((pn && pn === req.user.phone) || (el && el === String(req.user.email || '').toLowerCase())) throw httpError(400, 'You are already the main owner of this account');
    const snap = await db.collection('team_holders').where('ownerUid', '==', ownerUid).get();
    if (1 + snap.size >= MAX_APP_HOLDERS) throw httpError(400, `Maximum ${MAX_APP_HOLDERS} app holders including you`);
    const dup = snap.docs.some(d => { const x = d.data(); return (pn && (x.phoneNorm === pn || phoneNorm(x.phone) === pn)) || (el && String(x.email || '').toLowerCase() === el); });
    if (dup) throw httpError(409, 'This person has already been invited');
    const asked = Array.isArray(req.body.permissions) ? req.body.permissions.map(String) : [];
    const permissions = [...new Set(asked.filter(p => HOLDER_PERMS.includes(p)))];
    const ref = await db.collection('team_holders').add({
      ownerUid, name: f.name, phone: f.phone, email: f.email, phoneNorm: pn, emailLower: el, role: 'App Holder',
      status: 'invited', permissions, created: Date.now()
    });
    res.json({ success: true, id: ref.id, status: 'invited', appHolders: { used: 2 + snap.size, max: MAX_APP_HOLDERS } });
  });
  app.post('/api/team/add-holder', auth, userLimiter(30), inviteHolder); // the first route name
  app.post('/api/team/invite', auth, userLimiter(30), inviteHolder);

  // Invitations waiting for the person who is logged in now (matched by their verified phone number or verified email).
  async function invitesFor(user) {
    const found = new Map();
    const looks = [];
    if (user.phone) looks.push(['phoneNorm', user.phone]);
    if (user.email && user.emailVerified) looks.push(['emailLower', String(user.email).toLowerCase()]);
    for (const [field, value] of looks) {
      const snap = await db.collection('team_holders').where(field, '==', value).limit(20).get();
      snap.docs.forEach(d => { if ((d.data().status || 'invited') === 'invited') found.set(d.id, { id: d.id, ...d.data() }); });
    }
    return [...found.values()];
  }
  app.get('/api/team/invites', auth, userLimiter(60), wrap(async (req, res) => {
    const list = await invitesFor(req.user);
    res.json({ invites: await Promise.all(list.map(async x => ({ id: x.id, ownerName: await ownerNameOf(x.ownerUid), created: x.created || null }))) });
  }));
  app.post('/api/team/accept', auth, userLimiter(20), wrap(async (req, res) => {
    const me = req.user.uid;
    const invite = (await invitesFor(req.user)).find(x => x.id === String((req.body || {}).id || ''));
    if (!invite) throw httpError(404, 'Invitation not found. Log in with the phone number or the verified email that was invited.');
    if (invite.ownerUid === me) throw httpError(400, 'You are the main owner of this account');
    if (await holderLinkOf(me)) throw httpError(409, 'This login already works on another account');
    const own = (await db.collection('users').doc(me).get()).data() || {};
    if (planActive(own)) throw httpError(409, 'This login has its own plan. Use another login to join this account.');
    const perms = (Array.isArray(invite.permissions) ? invite.permissions : []).filter(p => HOLDER_PERMS.includes(p));
    await db.collection('team_links').doc(me).set({ ownerUid: invite.ownerUid, holderId: invite.id, permissions: perms, name: invite.name || '', created: Date.now() });
    await db.collection('team_holders').doc(invite.id).set({ status: 'active', holderUid: me, linkedAt: Date.now() }, { merge: true });
    res.json({ success: true, ownerName: await ownerNameOf(invite.ownerUid), permissions: perms });
  }));

  // Ends one holder's access: the link goes first (so the next request is already refused), then their alert push tokens are taken
  // out of the owner's list, then the entry.
  async function endHolder(ownerUid, holderDoc) {
    const d = holderDoc.data() || {};
    if (d.holderUid) {
      const linkRef = db.collection('team_links').doc(d.holderUid);
      const link = await linkRef.get();
      const tokens = link.exists && link.data().ownerUid === ownerUid && Array.isArray(link.data().tokens) ? link.data().tokens.filter(Boolean) : [];
      if (link.exists && link.data().ownerUid === ownerUid) await linkRef.delete();
      if (tokens.length) await db.collection('users').doc(ownerUid).set({ fcmTokens: FV.arrayRemove(...tokens) }, { merge: true });
    }
    await holderDoc.ref.delete();
  }
  app.post('/api/team/leave', auth, wrap(async (req, res) => {
    if (!req.actor.isHolder) throw httpError(400, 'You are not an app holder of another account');
    const snap = await db.collection('team_holders').doc(req.actor.holderId).get();
    if (snap.exists && snap.data().ownerUid === req.actor.ownerUid) await endHolder(req.actor.ownerUid, snap);
    else await db.collection('team_links').doc(req.actor.uid).delete();
    res.json({ success: true });
  }));
  app.post('/api/team/holder/:id/permissions', auth, userLimiter(60), wrap(async (req, res) => {
    const ref = db.collection('team_holders').doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists || snap.data().ownerUid !== req.user.uid) throw httpError(404, 'Not found');
    const asked = Array.isArray(req.body.permissions) ? req.body.permissions.map(String) : [];
    const permissions = [...new Set(asked.filter(p => HOLDER_PERMS.includes(p)))];
    await ref.set({ permissions }, { merge: true });
    if (snap.data().holderUid) await db.collection('team_links').doc(snap.data().holderUid).set({ permissions }, { merge: true });
    res.json({ success: true, permissions });
  }));
  app.post('/api/team/add-staff', auth, userLimiter(60), wrap(async (req, res) => {
    const f = teamFields(req.body || {});
    const role = String(req.body.role || 'Staff').trim().slice(0, 40) || 'Staff';
    await db.collection('team_staff').add({ ownerUid: req.user.uid, name: f.name, phone: f.phone, role, created: Date.now() });
    res.json({ success: true });
  }));
  app.delete('/api/team/:kind/:id', auth, wrap(async (req, res) => {
    const col = req.params.kind === 'holder' ? 'team_holders' : req.params.kind === 'staff' ? 'team_staff' : null;
    if (!col) throw httpError(400, 'kind must be holder or staff');
    const ref = db.collection(col).doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists || snap.data().ownerUid !== req.user.uid) throw httpError(404, 'Not found');
    if (col === 'team_holders') await endHolder(req.user.uid, snap);
    else await ref.delete();
    res.json({ success: true });
  }));

  app.post('/api/categories/select', auth, wrap(async (req, res) => {
    // The normal form is a list (categoryIds). Old clients sent one categoryId: it still works.
    const rawIds = Array.isArray(req.body.categoryIds) ? req.body.categoryIds : (req.body.categoryId !== undefined && req.body.categoryId !== null ? [req.body.categoryId] : []);
    const ids = [...new Set(rawIds.map(Number))];
    if (!ids.length || ids.some(id => !CATEGORIES.some(c => c.id === id))) throw httpError(400, 'categoryIds must be a list of valid category ids');
    const subs = Array.isArray(req.body.subCategories) ? req.body.subCategories.map(x => String(x).replace(/[<>\x00-\x1f]/g, '').trim().slice(0, 60)).filter(Boolean).slice(0, 150) : [];
    // Own categories: a validated list (customCategories) plus the old single text (customCategory), kept in step.
    const own = req.body.customCategories !== undefined && req.body.customCategories !== null ? cleanOwnCategories(req.body.customCategories) : null;
    const customCategory = String(req.body.customCategory !== undefined && req.body.customCategory !== null ? req.body.customCategory : (own || []).join(', ')).trim().slice(0, 100);
    const customCategories = own || (customCategory ? [customCategory] : []);
    const doc = { selectedCategories: ids, selectedSubCategories: subs, customCategory, customCategories };
    // Optional size of the place: small, medium or big (empty clears it). It only shapes the advice.
    if (req.body.shopSize !== undefined && req.body.shopSize !== null) {
      const size = String(req.body.shopSize).trim().toLowerCase();
      if (size && !['small', 'medium', 'big'].includes(size)) throw httpError(400, 'shopSize must be small, medium or big');
      doc.shopSize = size;
    }
    await db.collection('users').doc(req.user.uid).set(doc, { merge: true });
    res.json({ success: true, selectedCategories: ids, selectedSubCategories: subs, customCategory, customCategories, ...(doc.shopSize !== undefined ? { shopSize: doc.shopSize } : {}) });
  }));

  app.get('/api/agents', (req, res) => res.json(AGENTS));
  app.post('/api/location/update', auth, wrap(async (req, res) => {
    const lat = num(req.body.lat), lng = num(req.body.lng);
    if (lat === null || lng === null || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw httpError(400, 'Valid lat and lng required');
    await db.collection('users').doc(req.user.uid).set({ location: { lat, lng, updated: Date.now() } }, { merge: true });
    res.json({ success: true });
  }));

  app.post('/api/emergency/action', auth, userLimiter(30), wrap(async (req, res) => {
    // Security review 5 Dec 2026: only known types are stored and echoed back (no free text in the SMS text).
    const asked = String(req.body.emergencyType || 'General');
    const type = ['General', 'Fall', 'Fire', 'Weapon', 'Intrusion', 'Medical'].includes(asked) ? asked : 'General';
    const u = (await db.collection('users').doc(req.user.uid).get()).data() || {};
    const { emergencyFor } = core;
    const e = emergencyFor(req.body.countryIso || u.countryIso, u.countryCode);
    const key = { Fall: 'medical', Medical: 'medical', Fire: 'fire', Weapon: 'police', Intrusion: 'police' }[type] || 'general';
    const loc = u.location || {};
    const hasLoc = loc.lat != null && loc.lng != null;
    const liveLink = hasLoc ? `https://maps.google.com/?q=${loc.lat},${loc.lng}` : null;
    const wt = getTime(req.body.timezone);
    await db.collection('emergencies').add({ uid: req.user.uid, type, number: e[key], location: hasLoc ? loc : null, created: wt.ts, createdAtExact: wt.utcExact });
    res.json({
      success: true, country: e.country, emergencyType: type, emergencyNumber: e[key], location: hasLoc ? loc : null, liveLink,
      smsText: `EMERGENCY: ${type}.${liveLink ? ' Location: ' + liveLink : ' Location not shared.'}`,
      verified: e.verified,
      note: [hasLoc ? null : 'Location not saved - ask the user to allow location', e.verified ? null : 'This number is a general default (112). Please check the local emergency number for this country.'].filter(Boolean).join(' ') || undefined
    });
  }));

  function publicUser(u) {
    const { fcmTokens, subscriptionId, ...rest } = u || {};
    return { ...rest };
  }

  app.get('/api/user/full-box', auth, wrap(async (req, res) => {
    const uid = req.user.uid;
    if (req.actor.isHolder) {
      // A holder sees their own profile, the cameras and their own holder entry. No plan, payment, storage or other holder's details.
      const [own, camSnap, mine] = await Promise.all([
        db.collection('users').doc(req.actor.uid).get(),
        db.collection('cameras').where('uid', '==', uid).limit(200).get(),
        db.collection('team_holders').doc(req.actor.holderId).get()
      ]);
      return res.json({
        user: publicUser(own.data() || {}),
        cameras: { count: camSnap.size, list: camSnap.docs.map(publicCamera) },
        team: { holders: mine.exists ? [holderOut({ id: mine.id, ...mine.data() })] : [], staff: [] },
        role: 'holder'
      });
    }
    const [userSnap, camSnap, holdSnap, staffSnap] = await Promise.all([
      db.collection('users').doc(uid).get(),
      db.collection('cameras').where('uid', '==', uid).limit(200).get(),
      db.collection('team_holders').where('ownerUid', '==', uid).get(),
      db.collection('team_staff').where('ownerUid', '==', uid).get()
    ]);
    const u = userSnap.data() || {};
    const used = u.storageUsed || 0, limit = limitOf(u);
    res.json({
      user: publicUser(u),
      cameras: { count: camSnap.size, list: camSnap.docs.map(publicCamera) },
      team: { holders: holdSnap.docs.map(d => ({ id: d.id, ...d.data() })), staff: staffSnap.docs.map(d => ({ id: d.id, ...d.data() })) },
      storage: { used, limit, percent: percentOf(used, limit), freeGB: Math.round(freeBytesOf(u) / (1024 ** 3)) },
      subscription: { isPro: planActive(u), planExpiry: u.planExpiry || null, cameraCount: u.cameraCount || 0, billingType: u.billingType || null, autoRenew: !!u.autoRenew }
    });
  }));

  app.get('/api/user/export', auth, userLimiter(5), wrap(async (req, res) => {
    const uid = req.user.uid;
    const pull = async (col, field) => (await db.collection(col).where(field, '==', uid).limit(5000).get()).docs.map(d => {
      const { path: _p, rtspEnc, passwordEnc, ...rest } = d.data();
      return { id: d.id, ...rest };
    });
    const [userSnap, cameras, billing, chats, faces, alerts, offline, reports, payments] = await Promise.all([
      db.collection('users').doc(uid).get(), pull('cameras', 'uid'), pull('billing_clips', 'uid'), pull('chats', 'uid'), pull('faces', 'uid'),
      pull('alerts', 'userUid'), pull('offline_clips', 'uid'), pull('daily_reports', 'uid'), pull('payments', 'userUid')
    ]);
    for (const c of chats) c.message = chatCrypto.open(c.message, uid); // the export is readable by its owner
    res.setHeader('Content-Disposition', 'attachment; filename="secure-assistant-export.json"');
    res.json({ exportedAt: new Date().toISOString(), user: publicUser(userSnap.data()), cameras, billing_clips: billing, chats, faces_metadata: faces, alerts, offline_clips_metadata: offline, daily_reports: reports, payments });
  }));

  app.post('/api/user/delete', auth, userLimiter(3), wrap(async (req, res) => {
    if (req.body.confirm !== 'DELETE') throw httpError(400, 'Send {"confirm":"DELETE"} to confirm account deletion');
    const uid = req.user.uid;
    await db.collection('users').doc(uid).set({ deleteRequestedAt: Date.now(), deletionStatus: 'pending' }, { merge: true });
    res.status(202).json({ success: true, message: 'Account deletion started' });
    eraseUserData(uid).catch(e => console.error('account erase failed for', uid, e.message));
  }));
};