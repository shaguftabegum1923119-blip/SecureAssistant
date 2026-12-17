'use strict';
// Shared setup and helpers: environment check, Firebase, security helpers, limits,
// price rules and storage rules.
// Every route file receives these through require('./core').
// SECURE ASSISTANT BACKEND - V15 (needs staticData.js and b2Storage.js in the same folder)
// Files are stored in Backblaze B2 through b2Storage.js. `bucket` below has the same calls the old Firebase bucket had.
require('dotenv').config();
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const multer = require('multer');
const Razorpay = require('razorpay');
const admin = require('firebase-admin');
const fs = require('fs');
const path = require('path');
const fetch = (...args) => import('node-fetch').then(({ default: f }) => f(...args));
const { LANGUAGES, COUNTRY_CODES, AGENTS, CATEGORIES, AI_TOOLS, LIVE_TOOL_NAMES, BETA_TOOL_NAMES, COMING_SOON_NAMES, CAMERA_METHODS, emergencyFor, STORAGE_PLANS } = require('./staticData');
const b2 = require('./b2Storage');
const testerPlan = require('./testerPlan');
const retention = require('./retention');
const aiRules = require('./aiRules');
const aiRouter = require('./aiRouter');
const aiGuard = require('./aiGuard');
const { makeLedger } = require('./aiLedger');
const { makeChatCrypto } = require('./chatCrypto');
const { freeBytesOf, limitOf, percentOf } = retention;

let RtcTokenBuilder, RtcRole;
try { ({ RtcTokenBuilder, RtcRole } = require('agora-token')); } catch (e) { /* checked at use */ }

// ---------- ENV CHECK ----------
const REQUIRED_ENV = [
  'B2_KEY_ID', 'B2_BUCKET', 'B2_ENDPOINT', 'B2_REGION', 'VAULT_MASTER_SECRET', 'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET',
  'RAZORPAY_WEBHOOK_SECRET', 'CRON_SECRET', 'PYTHON_SECRET', 'PYTHON_AI_URL', 'AGORA_APP_ID', 'AGORA_APP_CERT'
]; // ANTHROPIC_API_KEY is optional: without it only Abdul Wahab chat is off, everything else runs
const missing = REQUIRED_ENV.filter(k => !process.env[k]);
if (!process.env.B2_KEY && !process.env.B2_APP_KEY) missing.push('B2_KEY');
if (!process.env.FIREBASE_SERVICE_ACCOUNT_BASE64 && !process.env.FIREBASE_SERVICE_ACCOUNT) missing.push('FIREBASE_SERVICE_ACCOUNT_BASE64');
if (missing.length) {
  console.error('MISSING ENV - cannot start:', missing.join(', '));
  process.exit(1);
}

const PORT = process.env.PORT || 10000;
const PYTHON_AI_URL = process.env.PYTHON_AI_URL;
const PYTHON_SECRET = process.env.PYTHON_SECRET;
const CRON_SECRET = process.env.CRON_SECRET;
const VAULT_MASTER_SECRET = process.env.VAULT_MASTER_SECRET;
const BASE_BYTES = 5 * 1024 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

// ---------- HELPERS ----------
const httpError = (status, message) => { const e = new Error(message); e.status = status; return e; };
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const sanitizeFilename = n => (n || 'file').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);
const num = (v, def = null) => { const n = Number(v); return Number.isFinite(n) ? n : def; };
function safeCompare(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8'), bb = Buffer.from(String(b || ''), 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

// Price rule. Tier rate per camera per month: 1-2 Rs 99, 3-5 Rs 85, 6-9 Rs 70, 10+ Rs 60. Yearly = 11 months (1 month free).
function calcRate(c) { if (c <= 2) return 99; if (c <= 5) return 85; if (c <= 9) return 70; return 60; }
// Owner's decision 17 Dec 2026 (docs/OWNER_DECISIONS.md A): the monthly total is cameras x the per-camera rate of the tier,
// so it CAN go down when a customer crosses a tier (5 cameras = Rs 425, 6 cameras = Rs 420). This is intentional, do not "fix" it.
// (It replaces the owner's rule of 5 Dec 2026, "adding a camera never lowers the total", which gave 5 cameras = Rs 420 and 9 = Rs 600.)
// Setting PRICE_NEVER_DROPS = true brings the old rule back. The same rule is in the app (lib/core/billing.dart
// planMonthlyTotal) and both are tested against test/fixtures/plan_prices.json.
const PRICE_NEVER_DROPS = false;
function planTotal(count) {
  const plain = c => c * calcRate(c);
  if (!PRICE_NEVER_DROPS) return plain(count);
  // From 10 cameras on the rate stays Rs 60, so no m above max(count, 10) can be cheaper.
  let best = plain(count);
  for (let m = count + 1; m <= Math.max(count, 10); m++) best = Math.min(best, plain(m));
  return best;
}
function getPrice(count, billingType) {
  count = Math.max(1, Math.min(1000, parseInt(count) || 1));
  const monthly = planTotal(count);
  // What one camera costs inside this total (can have paise, for example 9 cameras = Rs 66.67 each).
  const perCamera = Math.round((monthly / count) * 100) / 100;
  const yearly = monthly * 11;
  const type = String(billingType || 'monthly').toLowerCase() === 'yearly' ? 'yearly' : 'monthly';
  return { count, perCamera, effectivePerCamera: perCamera, tierRate: calcRate(count), monthly, yearly, billingType: type, payable: type === 'yearly' ? yearly : monthly, days: type === 'yearly' ? 365 : 30 };
}

function getTime(tz) {
  const now = new Date();
  const local = stamp12(now.getTime(), tz); // 12-hour with AM / PM, in the customer's own time zone
  return {
    ts: now.getTime(), utcExact: now.toISOString(), local,
    beforeExact: new Date(now.getTime() - 3 * 60 * 1000).toISOString(), // 3 min before
    afterExact: new Date(now.getTime() + 2 * 60 * 1000).toISOString()   // 2 min after
  };
}

// Same key derivation as before, so files already stored stay readable
const vaultKey = uid => crypto.createHash('sha256').update(VAULT_MASTER_SECRET + ':' + uid).digest();
function encryptBuffer(buf, uid) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', vaultKey(uid), iv);
  const enc = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]);
}
function decryptBuffer(buf, uid) {
  const d = crypto.createDecipheriv('aes-256-gcm', vaultKey(uid), buf.slice(0, 12));
  d.setAuthTag(buf.slice(12, 28));
  return Buffer.concat([d.update(buf.slice(28)), d.final()]);
}
const encryptText = (text, uid) => encryptBuffer(Buffer.from(String(text), 'utf8'), uid).toString('base64');

// ---------- FIREBASE + RAZORPAY ----------
let db, bucket, authAdmin;
{
  let raw = (process.env.FIREBASE_SERVICE_ACCOUNT_BASE64 || process.env.FIREBASE_SERVICE_ACCOUNT || '').trim().replace(/^["']|["']$/g, '').trim();
  if (raw.endsWith('.json')) raw = fs.readFileSync(path.resolve(raw), 'utf8');
  else if (!raw.startsWith('{')) raw = Buffer.from(raw, 'base64').toString('utf8');
  let sa = JSON.parse(raw.trim());
  if (typeof sa === 'string') sa = JSON.parse(sa);
  sa.private_key = sa.private_key.replace(/\\n/g, '\n');
  if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(sa) });
  db = admin.firestore(); bucket = b2.bucket; authAdmin = admin.auth();
}
const razorpay = new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID, key_secret: process.env.RAZORPAY_KEY_SECRET });
const FV = admin.firestore.FieldValue;
const aiLedger = makeLedger({ db, FV });
const chatCrypto = makeChatCrypto(VAULT_MASTER_SECRET);

const addUsage = async (uid, bytes) => {
  await db.collection('users').doc(uid).set({ storageUsed: FV.increment(bytes) }, { merge: true });
  checkStorageAlerts(uid); // runs in the background, never blocks or breaks the upload
};

// Tells the customer once when storage reaches 80% and once when it is full. The flags reset when usage drops below 80%.
async function checkStorageAlerts(uid) {
  try {
    const ref = db.collection('users').doc(uid);
    const u = (await ref.get()).data();
    if (!u) return;
    const limit = limitOf(u), used = u.storageUsed || 0;
    const pct = limit > 0 ? (used / limit) * 100 : 0;
    const flags = u.storageNotified || {};
    if (pct < 80) {
      if (flags.w80 || flags.full) await ref.set({ storageNotified: { w80: false, full: false } }, { merge: true });
      return;
    }
    const next = { w80: !!flags.w80, full: !!flags.full };
    if (pct >= 100 && !next.full) {
      await createAlert(uid, u, { alertType: 'Storage', message: 'Your storage is full. Buy extra storage or delete old files.' });
      next.full = true; next.w80 = true;
    } else if (pct < 100 && !next.w80) {
      await createAlert(uid, u, { alertType: 'Storage', message: 'Your storage is 80% full. Buy extra storage or delete old files.' });
      next.w80 = true;
    }
    if (next.w80 !== !!flags.w80 || next.full !== !!flags.full) await ref.set({ storageNotified: next }, { merge: true });
  } catch (e) { console.warn('storage alert check failed:', e.message); }
}

// Client address for rate limits. Render sits behind Cloudflare, which sets "cf-connecting-ip" itself
// (a customer cannot fake it). The old "true-client-ip" header is NOT trusted because a client can send it.
const clientIp = req => String(req.headers['cf-connecting-ip'] || req.ip || 'unknown');
// ---------- UPLOADS (security review 10 Dec 2026, H1) ----------
// Uploads are held in memory, so every route says what it takes: the largest file, how many files, the whole request
// and the allowed types. A gate counts the bytes of the uploads in progress (all customers, and per customer) and
// answers "busy" instead of letting a few big uploads run a small server out of memory.
// application/octet-stream is accepted where a client may not know the type; the AI service checks the picture itself.
const MB = 1024 * 1024;
const UPLOAD_KINDS = {
  image: { maxBytes: 10 * MB, maxFiles: 1, types: /^(image\/(jpeg|jpg|png|webp|gif|heic|heif)|application\/octet-stream)$/ },
  faces: { maxBytes: 10 * MB, maxFiles: 3, types: /^(image\/(jpeg|jpg|png|webp|gif|heic|heif)|application\/octet-stream)$/ },
  chat: { maxBytes: 10 * MB, maxFiles: 7, maxTotal: 26 * MB, types: /^(image\/(jpeg|png|webp|gif)|application\/pdf)$/ },
  video: { maxBytes: 20 * MB, maxFiles: 1, types: /^(video\/[a-z0-9.+-]+|application\/octet-stream)$/ },
  file: { maxBytes: 20 * MB, maxFiles: 1, types: null } // vault: any file, it is stored encrypted
};
const uploadBusy = { all: 0, users: new Map() };
function uploadGate(maxTotal) {
  return (req, res, next) => {
    const len = parseInt(req.headers['content-length'], 10);
    if (Number.isFinite(len) && len > maxTotal) return next(httpError(413, 'The upload is too large'));
    const need = Number.isFinite(len) && len > 0 ? len : maxTotal; // no length given: count the largest allowed
    const who = (req.user && req.user.uid) || clientIp(req);
    const mine = uploadBusy.users.get(who) || 0;
    // One customer's own uploads: 429 (no owner alert). All customers together: 503 (the owner is told, at most every 30 minutes).
    if (mine + need > envInt('UPLOAD_MAX_USER_INFLIGHT_MB', 60) * MB) {
      res.set('Retry-After', '5');
      return next(httpError(429, 'Too many uploads at the same time. Please wait for the others to finish.'));
    }
    if (uploadBusy.all + need > envInt('UPLOAD_MAX_INFLIGHT_MB', 160) * MB) {
      res.set('Retry-After', '5');
      return next(httpError(503, 'The server is busy with other uploads. Please try again in a moment.'));
    }
    uploadBusy.all += need; uploadBusy.users.set(who, mine + need);
    let freed = false;
    const free = () => {
      if (freed) return; freed = true;
      uploadBusy.all = Math.max(0, uploadBusy.all - need);
      const left = (uploadBusy.users.get(who) || 0) - need;
      if (left > 0) uploadBusy.users.set(who, left); else uploadBusy.users.delete(who);
    };
    res.on('finish', free); res.on('close', free);
    next();
  };
}
const uploadFileFilter = kind => (req, file, cb) => {
  const types = UPLOAD_KINDS[kind].types;
  if (types && !types.test(String(file.mimetype || '').toLowerCase())) return cb(httpError(400, 'This file type is not allowed here'));
  cb(null, true);
};
// uploadFor('image').single('face') or uploadFor('chat').array('media', 7): the gate first, then multer.
function uploadFor(kind) {
  const k = UPLOAD_KINDS[kind];
  const m = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: k.maxBytes, files: k.maxFiles, fields: 30, fieldSize: 64 * 1024, parts: k.maxFiles + 30 },
    fileFilter: uploadFileFilter(kind)
  });
  const maxTotal = k.maxTotal || k.maxBytes * k.maxFiles + MB; // + 1 MB for the text fields
  return { single: name => [uploadGate(maxTotal), m.single(name)], array: (name, n) => [uploadGate(maxTotal), m.array(name, Math.min(n, k.maxFiles))] };
}
const upload = uploadFor('file');

// Per-user rate limiter (use after auth)
const userLimiter = (max, windowMs = 60 * 60 * 1000) => rateLimit({
  windowMs, max, standardHeaders: true, legacyHeaders: false,
  keyGenerator: req => req.user.uid,
  message: { error: 'Too many requests - try again later', code: 'TOO_MANY' } // same shape as log.js errorBody
});

// Per-user daily counter that resets at midnight in the customer's own timezone
function dayKey(tz) {
  try { return new Date().toLocaleDateString('en-CA', { timeZone: tz || 'UTC' }); }
  catch (e) { return new Date().toISOString().slice(0, 10); }
}
async function takeDaily(uid, kind, limit, tz) {
  const ref = db.collection('usage_daily').doc(`${uid}_${kind}_${dayKey(tz)}`);
  return db.runTransaction(async t => {
    const snap = await t.get(ref);
    const used = snap.exists ? (snap.data().count || 0) : 0;
    if (used >= limit) return { allowed: false, used };
    t.set(ref, { uid, kind, count: used + 1, updated: Date.now() }, { merge: true });
    return { allowed: true, used: used + 1 };
  });
}
// Count AFTER success (owner's rule 5 Dec 2026): peekDaily only reads, addDaily adds one when the answer was given.
async function peekDaily(uid, kind, tz) {
  const snap = await db.collection('usage_daily').doc(`${uid}_${kind}_${dayKey(tz)}`).get();
  return snap.exists ? (snap.data().count || 0) : 0;
}
async function addDaily(uid, kind, tz) {
  await db.collection('usage_daily').doc(`${uid}_${kind}_${dayKey(tz)}`)
    .set({ uid, kind, count: FV.increment(1), updated: Date.now() }, { merge: true });
}

// ---------- AI spend (rupees) per customer per day and for the whole app per day ----------
const utcDay = () => new Date().toISOString().slice(0, 10);
async function aiSpentToday(uid, tz) {
  const snap = await db.collection('usage_daily').doc(`${uid}_ai_cost_${dayKey(tz)}`).get();
  return snap.exists ? (snap.data().costInr || 0) : 0;
}
async function globalAiSpentToday() {
  const snap = await db.collection('ai_spend_daily').doc(utcDay()).get();
  return snap.exists ? (snap.data().costInr || 0) : 0;
}
// MOCKED owner alert: writes a row only. No Telegram, no SMS, no email (owner's rule until approved).
async function mockOwnerAlert(key, text) {
  await db.collection('owner_alert_outbox').add({ key, text: String(text).slice(0, 300), created: Date.now(), mocked: true });
  return true;
}
async function recordAiCost(uid, tz, inr) {
  if (!(inr > 0)) return;
  await db.collection('usage_daily').doc(`${uid}_ai_cost_${dayKey(tz)}`)
    .set({ uid, kind: 'ai_cost', costInr: FV.increment(inr), updated: Date.now() }, { merge: true });
  const ref = db.collection('ai_spend_daily').doc(utcDay());
  const alert = await db.runTransaction(async t => {
    const s = await t.get(ref);
    const d = s.exists ? s.data() : {};
    const spent = (d.costInr || 0) + inr;
    const send = aiRules.shouldAlertGlobal(spent, !!d.alerted80);
    t.set(ref, { costInr: spent, updated: Date.now(), ...(send ? { alerted80: true } : {}) }, { merge: true });
    return send ? spent : null;
  });
  // Counts only, no customer data.
  if (alert != null) await mockOwnerAlert('ai-spend-80', `AI spend today is Rs ${alert.toFixed(2)}, 80 percent of the daily cap Rs ${aiRules.GLOBAL_DAILY_CAP_INR}.`);
}

const envInt = (name, fallback) => { const n = parseInt(process.env[name], 10); return Number.isFinite(n) && n > 0 ? n : fallback; };

// ---------- App holders (people who log in to the same account) ----------
// Holder 1 is the main owner. Up to 2 more people can be invited (3 in all). A holder logs in with their own login; the server
// links that login to the owner's account (team_links/<holder login id>). From then on every request of the holder works on the
// OWNER's data (req.user.uid is the owner's id) but only on the routes in HOLDER_ROUTES below. Everything else is refused
// (default deny), so a route added later is closed to holders until it is listed here on purpose.
// The owner can switch on extras for a holder: cameras (add and edit cameras, publish video), faces (add and delete people),
// delete (delete cameras, recordings and other records), plan (see plan and storage details). All are off by default.
const MAX_APP_HOLDERS = 3; // including the main owner
const HOLDER_PERMS = ['cameras', 'faces', 'delete', 'plan'];
const HOLDER_ROUTES = {
  // see the cameras, alerts, reports, the daily summary and the people list
  'GET /api/cameras/list': null, 'GET /api/cameras/methods': null, 'GET /api/camera/add-methods': null,
  'POST /api/agora/token': null, // live view (a holder gets a viewer token only, unless the owner allowed "cameras")
  'GET /api/alert/list': null, 'GET /api/alert/snapshot/:id': null, 'GET /api/settings/alerts': null, 'GET /api/settings/notifications': null,
  'POST /api/alert/register-token': null, // this phone also gets the alert pushes
  'GET /api/report/days': null, 'GET /api/report/summaries': null, 'GET /api/report/daily/:date': null, 'GET /api/analytics/summary': null,
  'GET /api/watch/state/:cameraId': null, 'GET /api/offline/list': null,
  'GET /api/facematch/list': null, 'GET /api/facematch/:id/last-seen': null, 'POST /api/facematch/identify': null,
  'GET /api/attendance/today': null, 'GET /api/attendance/report': null,
  'GET /api/home/data': null, 'GET /api/user/full-box': null,
  'GET /api/profile/place': null, // holders can SEE the place profile; only holder 1 (the owner) can change it (PUT is not listed = refused)
  // Abdul Wahab (each holder has their own private chat history) and the Emergency button
  'POST /api/wahab/chat': null, 'POST /api/chat': null, 'POST /api/chat/send': null, 'GET /api/chat/history': null,
  'DELETE /api/chat/history': null, 'DELETE /api/chat/:id': null, 'POST /api/wahab/feedback': null,
  'POST /api/emergency/action': null,
  // the holder's own details and leaving the account
  'GET /api/team/me': null, 'GET /api/team/list': null, 'POST /api/team/leave': null,
  'POST /api/auth/init-profile': null, 'POST /api/auth/update-profile': null, // these work on the holder's OWN record only
  'POST /api/client-error': null, 'POST /api/feedback': null,
  // extras the owner can switch on
  'POST /api/cameras/add': 'cameras', 'POST /api/cameras/update/:id': 'cameras', 'POST /api/camera/generate-secure-code': 'cameras', 'POST /api/camera/verify-code': 'cameras',
  'POST /api/facematch/enroll': 'faces', 'DELETE /api/facematch/:id': 'faces',
  'DELETE /api/cameras/:id': 'delete', 'DELETE /api/offline/:id': 'delete', 'DELETE /api/watch/state/:cameraId': 'delete',
  'DELETE /api/attendance/record/:id': 'delete', 'DELETE /api/attendance/person/:personId': 'delete', 'DELETE /api/vault/:hash': 'delete',
  'GET /api/storage/status': 'plan', 'GET /api/extras/my': 'plan'
};
const holderCan = (req, perm) => !(req.actor && req.actor.isHolder) || (Array.isArray(req.actor.permissions) && req.actor.permissions.includes(perm));
const holderLinkOf = async uid => {
  const s = await db.collection('team_links').doc(uid).get();
  const d = s.exists ? s.data() : null;
  return d && d.ownerUid && d.ownerUid !== uid ? d : null;
};

// Deleted, disabled or logged-out-everywhere accounts are refused immediately (one extra Firebase lookup).
// The two routes the camera phone calls every few minutes skip it to stay fast; they check the account themselves.
const NO_REVOKE_CHECK = ['/api/analytics/frame', '/api/camera/heartbeat'];
const auth = wrap(async (req, res, next) => {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) throw httpError(401, 'Login required');
  let dec;
  try {
    const checkRevoked = !NO_REVOKE_CHECK.some(p => req.originalUrl.startsWith(p));
    dec = await authAdmin.verifyIdToken(h.slice(7), checkRevoked);
  } catch (e) { throw httpError(401, 'Session expired'); }
  req.user = { uid: dec.uid, email: dec.email || '', phone: dec.phone_number || '', emailVerified: dec.email_verified === true };
  req.actor = { uid: dec.uid, isHolder: false };
  // A holder works on the owner's account. Removing the holder deletes the link, so the very next request is already refused.
  const link = await holderLinkOf(dec.uid);
  if (link) {
    const key = `${req.method} ${(req.route && req.route.path) || req.path}`;
    const need = Object.prototype.hasOwnProperty.call(HOLDER_ROUTES, key) ? HOLDER_ROUTES[key] : undefined;
    const perms = (Array.isArray(link.permissions) ? link.permissions : []).filter(p => HOLDER_PERMS.includes(p));
    if (need === undefined || (need !== null && !perms.includes(need))) {
      throw Object.assign(httpError(403, 'Only the main owner can do this'), { apiCode: 'HOLDER_NOT_ALLOWED' });
    }
    req.actor = { uid: dec.uid, isHolder: true, holderId: link.holderId, ownerUid: link.ownerUid, permissions: perms, name: link.name || '' };
    req.user = { ...req.user, uid: link.ownerUid };
  }
  next();
});

const requirePro = wrap(async (req, res, next) => {
  const u = (await db.collection('users').doc(req.user.uid).get()).data() || {};
  if (!planActive(u)) throw httpError(403, 'Active subscription required');
  req.userDoc = u;
  next();
});

async function assertStorage(uid, size) {
  const u = (await db.collection('users').doc(uid).get()).data() || {};
  if ((u.storageUsed || 0) + size > limitOf(u)) {
    checkStorageAlerts(uid); // sends the "storage is full" alert once
    throw httpError(403, 'Storage full - buy extra storage');
  }
}

// Health comes from heartbeats sent by the phone (battery, storage, network). No heartbeat = unknown, never faked.
function cameraHealthStatus(h) {
  if (!h || !h.updatedAt) return { state: 'unknown', issues: [] };
  if (Date.now() - h.updatedAt > 15 * 60 * 1000) return { state: 'offline', issues: ['no signal for 15 minutes'], lastSeen: h.updatedAt };
  const issues = [];
  if (h.battery != null && h.battery < 20 && !h.charging) issues.push('low battery');
  if (h.storageFreeMb != null && h.storageFreeMb < 500) issues.push('low storage');
  if (h.network === 'none') issues.push('no internet');
  return { state: issues.length ? 'warning' : 'ok', issues, lastSeen: h.updatedAt };
}
const publicCamera = d => {
  const { rtspEnc, passwordEnc, ...rest } = d.data();
  return { id: d.id, ...rest, hasCredentials: !!(rtspEnc || passwordEnc), healthStatus: cameraHealthStatus(rest.health) };
};

const GB_BYTES = 1024 * 1024 * 1024;
const STORAGE_PACK_DAYS = envInt('STORAGE_PACK_DAYS', 30);
// Extra storage is sold in packs that last STORAGE_PACK_DAYS days. Limit = free base + every pack that has not ended.
// base = the user's free bytes (freeBytesOf(u)): 5 GB, or 0 when the phone number already had its free 5 GB.
function storagePackState(packs, now, base = BASE_BYTES) {
  const active = (Array.isArray(packs) ? packs : []).filter(p => p && p.expiresAt > now);
  const extraBytes = active.reduce((sum, p) => sum + (p.gb || 0) * GB_BYTES, 0);
  return { active, limitBytes: base + extraBytes, nextExpiry: active.length ? Math.min(...active.map(p => p.expiresAt)) : null };
}

// BACKEND_TODO H: the free 5 GB is given once per verified phone number. The claim is stored under a keyed
// one-way code of the number (free_storage_claims), never the number itself, and it is kept after account deletion
// so a new account with the same number gets no second free 5 GB. Returns true when the account has the free 5 GB.
async function claimFreeStorage(uid, phone) {
  if (!phone) return false;
  const claimRef = db.collection('free_storage_claims').doc(retention.phoneKey(phone, VAULT_MASTER_SECRET));
  const userRef = db.collection('users').doc(uid);
  return db.runTransaction(async t => {
    const [c, us] = await Promise.all([t.get(claimRef), t.get(userRef)]);
    const u = us.data() || {};
    const d = retention.freeClaimDecision(c.exists ? c.data() : null, u, uid);
    // Refused: nothing changes. New accounts already start with freeBytes 0; accounts made before this rule
    // (no freeBytes field) keep the 5 GB they had.
    if (!d.grant) return false;
    if (d.writeClaim) t.set(claimRef, { uid, claimedAt: Date.now() });
    if (!(u.freeClaimed && freeBytesOf(u) > 0)) {
      const st = storagePackState(u.storageExtraPacks, Date.now(), BASE_BYTES);
      t.set(userRef, { freeBytes: BASE_BYTES, freeClaimed: true, storageLimit: st.limitBytes }, { merge: true });
    }
    return true;
  });
}

// ---------- ABDUL WAHAB (AI advisor) + ANALYTICS ----------
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';

function localParts(ts, tz) {
  const make = zone => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short' });
  let f;
  try { f = make(tz || 'UTC'); } catch (e) { f = make('UTC'); }
  const p = Object.fromEntries(f.formatToParts(new Date(ts)).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: parseInt(p.hour, 10) % 24, weekday: p.weekday };
}
// ---------- 12-hour clock text (every clock time the customer reads: reports, pushes, Wahab) ----------
// The 24-hour number (0 to 23) is only used for storing and comparing. Text for the customer is always 12-hour with AM / PM.
// hour12Text(21) = '9:00 PM', hour12Text(0, 5) = '12:05 AM'.
function hour12Text(hour24, minute) {
  const n = Math.trunc(Number(hour24));
  const h = Number.isFinite(n) ? ((n % 24) + 24) % 24 : 0;
  const m = Math.min(59, Math.max(0, Math.trunc(Number(minute)) || 0));
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}
// The wall clock of one moment (ms) in the customer's time zone, as numbers and as month text.
function clockParts(ms, tz) {
  const make = zone => new Intl.DateTimeFormat('en-GB', { timeZone: zone, year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
  let f;
  try { f = make(tz || 'UTC'); } catch (e) { f = make('UTC'); }
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { year: parseInt(p.year, 10), month: p.month, day: parseInt(p.day, 10), hour: parseInt(p.hour, 10) % 24, minute: parseInt(p.minute, 10) };
}
// '9:05 PM' for one moment in the customer's time zone.
function clock12(ms, tz) { const c = clockParts(ms, tz); return hour12Text(c.hour, c.minute); }
// '10 Dec 2026, 9:05 PM'.
function stamp12(ms, tz) { const c = clockParts(ms, tz); return `${c.day} ${c.month} ${c.year}, ${hour12Text(c.hour, c.minute)}`; }
async function recentDocs(col, ownerField, uid, since, limit) {
  try {
    return (await db.collection(col).where(ownerField, '==', uid).where('created', '>=', since).limit(limit).get()).docs.map(d => d.data());
  } catch (e) {
    console.warn(col + ' index missing:', e.message);
    return (await db.collection(col).where(ownerField, '==', uid).limit(limit).get()).docs.map(d => d.data()).filter(x => (x.created || 0) >= since);
  }
}
const bump = (obj, key, n) => { obj[key] = (obj[key] || 0) + n; };

// Compact numbers the AI advisor (and the reports page) can use
async function buildContext(uid, tz, days) {
  const since = Date.now() - days * DAY_MS;
  const [ff, bills, alerts] = await Promise.all([
    recentDocs('footfall', 'uid', uid, since, 3000),
    recentDocs('billing_clips', 'uid', uid, since, 2000),
    recentDocs('alerts', 'userUid', uid, since, 1000)
  ]);
  const people = { byDay: {}, byHour: {}, byWeekday: {} }, vehicles = { byDay: {}, byHour: {} }, sales = { byDay: {}, byHour: {} }, alertsByType = {};
  ff.forEach(r => {
    const p = localParts(r.created, tz), pc = r.personCount || 0, vc = r.vehicleCount || 0;
    bump(people.byDay, p.date, pc); bump(people.byHour, p.hour, pc); bump(people.byWeekday, p.weekday, pc);
    bump(vehicles.byDay, p.date, vc); bump(vehicles.byHour, p.hour, vc);
  });
  bills.forEach(b => { const p = localParts(b.created, tz), a = b.amount || 0; bump(sales.byDay, p.date, a); bump(sales.byHour, p.hour, a); });
  alerts.forEach(a => bump(alertsByType, a.alertType || 'Unknown', 1));
  // The ten newest alerts, so "did anything happen?" can be answered. No names: alerts never name a person.
  const recentAlerts = alerts.slice().sort((a, b) => (b.created || 0) - (a.created || 0)).slice(0, 10)
    .map(a => ({ type: a.alertType || 'Unknown', at: a.createdAtExact || null, atText: a.created ? stamp12(a.created, tz) : null, camera: a.cameraId || null, note: String(a.message || '').slice(0, 160) }));
  return { periodDays: days, timezone: tz || 'UTC', footfallSamples: ff.length, people, vehicles, billsCount: bills.length, sales, alertsByType, recentAlerts };
}

// Messages for the owner only (problems and the daily summary). Free Telegram bot, optional:
// set OWNER_TELEGRAM_BOT_TOKEN and OWNER_TELEGRAM_CHAT_ID on Render. Without them the message is only written to the logs.
// The same problem is sent at most once per minGapMs. Customer data is never put in these messages.
const ownerNoticeTimes = new Map();
async function notifyOwner(key, text, minGapMs = 30 * 60 * 1000) {
  try {
    const now = Date.now();
    if ((ownerNoticeTimes.get(key) || 0) + minGapMs > now) return false;
    ownerNoticeTimes.set(key, now);
    const token = process.env.OWNER_TELEGRAM_BOT_TOKEN, chat = process.env.OWNER_TELEGRAM_CHAT_ID;
    if (!token || !chat) { console.warn('[owner notice]', String(text).slice(0, 300)); return false; }
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 10000); // never wait long for Telegram
    try {
      const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: ctl.signal,
        body: JSON.stringify({ chat_id: chat, text: String(text).slice(0, 3500) })
      });
      return r.ok;
    } finally { clearTimeout(timer); }
  } catch (e) { console.warn('owner notice failed:', e.message); return false; }
}

// Sends a push to a customer's phones and removes the tokens that Firebase says are dead (app removed, token expired),
// so they are not tried again. Never throws.
const DEAD_TOKEN_CODES = ['messaging/registration-token-not-registered', 'messaging/invalid-registration-token'];
async function sendPush(uid, tokens, notification, options = {}) {
  if (!Array.isArray(tokens) || !tokens.length) return { sent: 0, removed: 0 };
  try {
    // options.high = urgent (a fall): delivered at once, also when the phone is resting.
    const urgent = options.high ? { android: { priority: 'high' }, apns: { headers: { 'apns-priority': '10' } } } : {};
    const resp = await admin.messaging().sendEachForMulticast({ tokens, notification, ...urgent });
    const dead = [];
    (resp && Array.isArray(resp.responses) ? resp.responses : []).forEach((r, i) => {
      if (r && !r.success && r.error && DEAD_TOKEN_CODES.includes(r.error.code)) dead.push(tokens[i]);
    });
    if (dead.length) await db.collection('users').doc(uid).set({ fcmTokens: FV.arrayRemove(...dead) }, { merge: true });
    return { sent: (resp && resp.successCount) || 0, removed: dead.length };
  } catch (e) { console.warn('push failed:', e.message); return { sent: 0, removed: 0 }; }
}

// Alerts that are sent as urgent pushes (a person who may have fallen).
const URGENT_ALERTS = new Set(['Person Down']);

// ---- Notification settings (the customer chooses which alerts reach the phone, quiet hours and the daily summary) ----
// Alert codes a customer may switch off. Emergency types can never be switched off and ignore quiet hours.
const NOTIFY_TYPES = ['person_down', 'intrusion', 'loitering', 'crowd', 'unattended_baggage', 'camera_offline'];
const EMERGENCY_TYPES = ['person_down'];
const alertCode = t => String(t || '').trim().toLowerCase().replace(/[^a-z]+/g, '_').replace(/^_+|_+$/g, '');
const hourOr = (v, d) => (Number.isInteger(v) && v >= 0 && v <= 23 ? v : d);
function notifyOf(u) {
  const s = (u && u.notifySettings) || {};
  return {
    mutedTypes: (Array.isArray(s.mutedTypes) ? s.mutedTypes : []).filter(c => NOTIFY_TYPES.includes(c) && !EMERGENCY_TYPES.includes(c)),
    quietEnabled: s.quietEnabled === true, quietFrom: hourOr(s.quietFrom, 22), quietTo: hourOr(s.quietTo, 7),
    dailySummary: s.dailySummary !== false && !(u && u.dailyReportEnabled === false),
    summaryHour: hourOr(s.summaryHour, 21) // default 9 pm
  };
}
const inHours = (hour, from, to) => from !== to && (from < to ? hour >= from && hour < to : hour >= from || hour < to);
// Should this alert reach the phone as a push? (The alert is always saved in the alert list.)
function pushDecision(u, alertType, now = Date.now()) {
  const code = alertCode(alertType);
  if (EMERGENCY_TYPES.includes(code)) return { send: true, code };
  const n = notifyOf(u);
  if (n.mutedTypes.includes(code)) return { send: false, reason: 'muted', code };
  if (n.quietEnabled && inHours(localParts(now, u && u.timezone).hour, n.quietFrom, n.quietTo)) return { send: false, reason: 'quiet', code };
  return { send: true, code };
}
// Push words by alert code in the customer's language (config/push_text.json, built from the app's translation files).
const PUSH_TEXT = (() => { try { return require('./config/push_text.json'); } catch (e) { return {}; } })();
function pushWord(lang, key) {
  const l = String(lang || 'en');
  return (PUSH_TEXT[l] && PUSH_TEXT[l][key]) || (PUSH_TEXT[l.split('-')[0]] && PUSH_TEXT[l.split('-')[0]][key]) || (PUSH_TEXT.en && PUSH_TEXT.en[key]) || '';
}
function pushWords(lang, alertType, message, cameraName) {
  const code = alertCode(alertType);
  const title = pushWord(lang, 'alert_type_' + code) || alertType;
  const text = pushWord(lang, 'alert_msg_' + code) || message;
  return { title, body: cameraName ? `${cameraName}: ${text}` : text };
}
// A Person Down alert may carry the camera picture of that moment. It is stored encrypted for ALERT_SNAPSHOT_DAYS days and only the
// owner (and app holders) can open it. A picture bigger than the limit is skipped; the alert itself is never blocked.
const ALERT_SNAPSHOT_DAYS = 7;
const ALERT_SNAPSHOT_MAX_BYTES = 600 * 1024;
async function createAlert(uid, u, { cameraId, alertType, message, snapshot }) {
  const wt = getTime(u.timezone);
  // The camera's name makes the alert useful at a glance ("Shop door: ..."). A missing camera never blocks the alert.
  let cameraName = '';
  if (cameraId) {
    try {
      const cam = await db.collection('cameras').doc(String(cameraId)).get();
      if (cam.exists && cam.data().uid === uid) cameraName = String(cam.data().name || '').slice(0, 60);
    } catch (e) { /* the alert is still sent */ }
  }
  const alertData = { alertId: 'alert_' + wt.ts, userUid: uid, cameraId: cameraId || null, ...(cameraName ? { cameraName } : {}), alertType, message, created: wt.ts, createdAtExact: wt.utcExact, beforeExact: wt.beforeExact, afterExact: wt.afterExact, auto: true };
  if (Buffer.isBuffer(snapshot) && snapshot.length > 0 && snapshot.length <= ALERT_SNAPSHOT_MAX_BYTES) {
    try {
      const snapRef = await db.collection('alert_snapshots').add({ uid, created: wt.ts, expiresAt: new Date(Date.now() + ALERT_SNAPSHOT_DAYS * 86400000), data: encryptBuffer(snapshot, uid).toString('base64') });
      alertData.snapshotId = snapRef.id;
    } catch (e) { console.warn('alert snapshot not saved:', e.message); }
  }
  await db.collection('alerts').add(alertData);
  const decision = pushDecision(u, alertType, wt.ts);
  if (decision.send) {
    await sendPush(uid, u.fcmTokens || [], pushWords(u.language, alertType, message, cameraName), { high: URGENT_ALERTS.has(alertType) });
  }
  return alertData;
}

// A tester (email in TESTER_PLAN_EMAILS, before TESTER_PLAN_UNTIL) counts as a paid plan. See testerPlan.js.
const planActive = u => !!(u && ((u.isPro && (!u.planExpiry || u.planExpiry > Date.now())) || testerPlan.isTesterDoc(u)));

// Delete every doc of a user in a collection (batches of 300). Optional onDoc(data) runs before each delete.
async function deleteWhere(col, field, uid, onDoc) {
  let total = 0;
  for (;;) {
    const snap = await db.collection(col).where(field, '==', uid).limit(300).get();
    if (snap.empty) break;
    const batch = db.batch();
    for (const d of snap.docs) { if (onDoc) await onDoc(d.data()); batch.delete(d.ref); }
    await batch.commit();
    total += snap.size;
  }
  return total;
}

// Erases everything of a user. Payment and subscription records are kept (tax/accounting records).
async function eraseUserData(uid) {
  const u = (await db.collection('users').doc(uid).get()).data() || {};
  if (u.subscriptionId) { // stop future charges first; if that fails, stay pending and retry
    try { await razorpay.subscriptions.cancel(u.subscriptionId, false); }
    catch (e) {
      const msg = String((e && e.error && e.error.description) || e.message || '');
      if (!/already|cancel|complet|expire/i.test(msg)) throw e;
    }
  }
  // Security review 10 Dec 2026 (M6): a failed file delete stops the run, so the account stays 'pending' and the
  // process-deletions job tries again (and tells the owner if a request gets close to the 7-day promise).
  for (const prefix of ['vault', 'faces', 'capsules', 'offline', 'reports']) {
    await bucket.deleteFiles({ prefix: `${prefix}/${uid}/`, force: true });
  }
  // People who log in to this account (app holders): their links end and their private chats go with the account.
  try {
    const links = await db.collection('team_links').where('ownerUid', '==', uid).get();
    for (const l of links.docs) await deleteWhere('chats', 'uid', l.id).catch(() => {});
  } catch (e) { console.warn('holder cleanup', e.message); }
  const targets = [['team_links', 'ownerUid'], ['cameras', 'uid'], ['vault', 'uid'], ['faces', 'uid'], ['chats', 'uid'], ['billing_clips', 'uid'], ['offline_clips', 'uid'],
    ['footfall', 'uid'], ['alerts', 'userUid'], ['incidents', 'userUid'], ['team_holders', 'ownerUid'], ['team_staff', 'ownerUid'],
    ['secure_codes', 'uid'], ['share_links', 'uid'], ['daily_reports', 'uid'], ['emergencies', 'uid'], ['feedback', 'uid'],
    ['usage_daily', 'uid'], ['client_errors', 'uid'], ['watch_state', 'uid'],
    ['support_chats', 'uid'], ['support_tickets', 'uid'], ['pending_approvals', 'uid'], ['dvr_bridges', 'uid'],
    ['alert_snapshots', 'uid'], // Person Down pictures (encrypted, 7 days)
    ['face_events', 'uid'], // the last camera sighting of each person added with consent
    ['attendance', 'uid'], // attendance holds staff names; it must not wait for its 90-day expiry
    ['recording_warning_outbox', 'uid'],
    ['wahab_reviews', 'uid'], // answers the customer chose to send for review (stored encrypted)
    ['extras', 'uid'], // bought live-minute packs (DELETION_COVERAGE G2)
    ['ai_ledger', 'uid'], ['ai_totals', 'uid']]; // the AI usage rows of the customer (numbers only, no text)
  // free_storage_claims is NOT deleted on purpose: it holds only a one-way code of the phone number and the date,
  // so the free 5 GB is not given again to a new account with the same number (privacy page says so).
  for (const [col, field] of targets) await deleteWhere(col, field, uid);
  // Google Play purchases (M4): the record stays so one purchase is never granted twice, but the purchase token and
  // the link to this account are removed.
  const plays = await db.collection('play_purchases').where('uid', '==', uid).get();
  for (const p of plays.docs) await p.ref.set({ uid: null, token: FV.delete(), tokenEnc: FV.delete(), erasedAt: Date.now() }, { merge: true });
  try { await authAdmin.deleteUser(uid); } catch (e) { if (e.code !== 'auth/user-not-found') throw e; }
  // BACKEND_TODO I1: proof that the 7-day promise was kept. Account id and dates only, no personal data.
  await db.collection('deletion_log').doc(uid).set({ uid, requestedAt: u.deleteRequestedAt || null, doneAt: Date.now() }, { merge: true });
  await db.collection('users').doc(uid).delete(); // last, so a failed run stays 'pending' and the cron retries
}

// The customer's own categories: at most 5, each 2 to 40 letters/numbers (any language) with spaces and a few safe signs.
// Old accounts kept one text in customCategory; ownCategoriesOf() reads both forms.
const OWN_CATEGORY_MAX = 5;
const OWN_CATEGORY_RE = /^[\p{L}\p{N}\p{M}][\p{L}\p{N}\p{M} &.,'\-/()]*$/u;
function cleanOwnCategories(list) {
  if (!Array.isArray(list)) throw httpError(400, 'customCategories must be a list');
  if (list.length > OWN_CATEGORY_MAX) throw httpError(400, `You can add up to ${OWN_CATEGORY_MAX} own categories`);
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (typeof raw !== 'string') throw httpError(400, 'Each own category must be text');
    const v = raw.trim().replace(/\s+/g, ' ');
    const len = [...v].length;
    if (len < 2 || len > 40 || !OWN_CATEGORY_RE.test(v)) throw httpError(400, 'An own category must be 2 to 40 letters or numbers');
    const key = v.toLowerCase().replace(/\s+/g, '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  return out;
}
// ---------- My place (profile): four optional free-text fields ----------
// name = place name, type = place type, team = team name, label = a short label (for example a house name).
// Nothing is prefilled or hardcoded. Every field is optional; a filled field is 2 to 60 characters, plain text only (HTML is removed).
const PLACE_FIELDS = { name: 'Place name', type: 'Place type', team: 'Team name', label: 'Short place label' };
const PLACE_MIN = 2, PLACE_MAX = 60;
function cleanPlaceText(v) {
  let s = String(v === undefined || v === null ? '' : v).normalize('NFC');
  s = s.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]*>/g, ' ').replace(/[<>]/g, ' ');
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
}
// Returns only the fields that were sent, cleaned. '' clears a field. A wrong length is a clear 400 error.
function cleanPlaceInput(body) {
  const out = {};
  for (const key of Object.keys(PLACE_FIELDS)) {
    if (!body || body[key] === undefined || body[key] === null) continue;
    if (typeof body[key] !== 'string') throw httpError(400, `${PLACE_FIELDS[key]} must be text`);
    const v = cleanPlaceText(body[key]);
    const len = [...v].length;
    if (len !== 0 && (len < PLACE_MIN || len > PLACE_MAX)) throw httpError(400, `${PLACE_FIELDS[key]} must be ${PLACE_MIN} to ${PLACE_MAX} characters`);
    out[key] = v;
  }
  return out;
}
// What is saved on the account, always as four plain strings (empty when not set).
function placeOf(u) {
  const p = (u && u.myPlace) || {};
  const get = k => (typeof p[k] === 'string' ? cleanPlaceText(p[k]).slice(0, 200) : '');
  return { name: get('name'), type: get('type'), team: get('team'), label: get('label') };
}
function ownCategoriesOf(u) {
  if (u && Array.isArray(u.customCategories) && u.customCategories.length) return u.customCategories.filter(x => typeof x === 'string' && x);
  const one = String((u && u.customCategory) || '').trim();
  return one ? [one] : [];
}

module.exports = {
  cleanOwnCategories, ownCategoriesOf, cleanPlaceText, cleanPlaceInput, placeOf, PLACE_MIN, PLACE_MAX,
  AGENTS, AI_TOOLS, ANTHROPIC_API_KEY, BASE_BYTES, BETA_TOOL_NAMES, CAMERA_METHODS, CATEGORIES, COMING_SOON_NAMES,
  COUNTRY_CODES, CRON_SECRET, DAY_MS, FV, GB_BYTES, LANGUAGES, LIVE_TOOL_NAMES, NO_REVOKE_CHECK, PORT, PYTHON_AI_URL,
  PYTHON_SECRET, REQUIRED_ENV, Razorpay, RtcRole, RtcTokenBuilder, STORAGE_PACK_DAYS, STORAGE_PLANS, VAULT_MASTER_SECRET,
  addUsage, admin, assertStorage, auth, authAdmin, bucket, buildContext, bump, calcRate, cameraHealthStatus,
  checkStorageAlerts, claimFreeStorage, freeBytesOf, limitOf, percentOf, retention,
  aiRules, aiRouter, aiGuard, aiLedger, chatCrypto, sendPush, peekDaily, addDaily, aiSpentToday, globalAiSpentToday, recordAiCost, mockOwnerAlert, clientIp, cors, createAlert, crypto, dayKey, db, decryptBuffer, deleteWhere, emergencyFor,
  NOTIFY_TYPES, EMERGENCY_TYPES, alertCode, notifyOf, pushDecision, pushWord, pushWords,
  encryptBuffer, encryptText, envInt, eraseUserData, express, fetch, fs, getPrice, HOLDER_PERMS, HOLDER_ROUTES, holderCan, holderLinkOf, MAX_APP_HOLDERS, planTotal, PRICE_NEVER_DROPS, getTime, helmet, httpError, localParts, hour12Text, clock12, stamp12,
  missing, multer, notifyOwner, num, ownerNoticeTimes, path, planActive, publicCamera, rateLimit, razorpay, recentDocs,
  requirePro, safeCompare, sanitizeFilename, storagePackState, takeDaily, upload, uploadFor, uploadGate, uploadFileFilter, uploadBusy, UPLOAD_KINDS,
  userLimiter, vaultKey, wrap
};