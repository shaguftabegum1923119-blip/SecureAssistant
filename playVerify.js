'use strict';
// Google Play purchase check for POST /api/play/verify (owner-approved 5 Dec 2026, backend copy only).
// No extra package: the Google service-account login (OAuth2 JWT, RS256) is signed with Node's crypto.
// Server-side credentials come ONLY from environment variables (names, never values):
//   PLAY_SERVICE_ACCOUNT_BASE64  the Play Console API service account JSON, base64 (or PLAY_SERVICE_ACCOUNT = raw JSON)
//   PLAY_PACKAGE_NAME            the app id (default secure.assistant)
// Nothing here logs a token, a key or a purchase token.
const crypto = require('crypto');

const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';
const DAY_MS = 24 * 60 * 60 * 1000;

// The Play products (docs/PLAY_PRODUCTS_LIST.md: 40 plans + 4 packs). This is the one list: POST /api/play/verify
// accepts only these, and the app loads the same list from GET /api/play/products (13 Dec 2026), so a new pack or more
// cameras need a server update and the product in Play Console, not a new app.
// Camera plans: cameras_<1..PLAY_MAX_CAMERAS>_<monthly|yearly>. Packs: one per size in staticData STORAGE_PLANS.
const { STORAGE_PLANS } = require('./staticData');
const PLAY_MAX_CAMERAS = 20;
const PACK_DAYS = 30;
const PLAY_PACKS = Object.keys(STORAGE_PLANS).map(Number).sort((a, b) => a - b)
  .map(gb => ({ id: `storage_${gb}gb_${PACK_DAYS}d`, gb, days: PACK_DAYS, rupees: STORAGE_PLANS[gb] }));
const PLAN_RE = /^cameras_([1-9]\d{0,2})_(monthly|yearly)$/;
// Play purchase tokens are long strings of letters, digits, dots, dashes and underscores.
const TOKEN_RE = /^[A-Za-z0-9._\-:]{10,4096}$/;

function parseProduct(productId) {
  const id = String(productId || '');
  const p = PLAN_RE.exec(id);
  if (p && Number(p[1]) <= PLAY_MAX_CAMERAS) return { kind: 'plan', id, count: Number(p[1]), billingType: p[2] };
  const s = PLAY_PACKS.find(x => x.id === id);
  if (s) return { kind: 'pack', id, gb: s.gb };
  return null;
}
// What GET /api/play/products sends. rupees is the list price, shown only when Play shows no price of its own.
const catalog = () => ({ maxCameras: PLAY_MAX_CAMERAS, packs: PLAY_PACKS.map(x => ({ ...x })) });
const validToken = t => typeof t === 'string' && TOKEN_RE.test(t);
// The purchase record id: a one-way code of the token (the token itself is kept only inside the record).
const tokenKey = t => crypto.createHash('sha256').update('play:' + t).digest('hex');

function loadServiceAccount(env) {
  try {
    let raw = env.PLAY_SERVICE_ACCOUNT_BASE64 ? Buffer.from(env.PLAY_SERVICE_ACCOUNT_BASE64, 'base64').toString('utf8') : (env.PLAY_SERVICE_ACCOUNT || '');
    raw = raw.trim();
    if (!raw.startsWith('{')) return null;
    const sa = JSON.parse(raw);
    if (!sa.client_email || !sa.private_key) return null;
    return { email: sa.client_email, key: String(sa.private_key).replace(/\\n/g, '\n') };
  } catch (e) { return null; }
}

const b64url = buf => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
function signedJwt(sa, nowMs) {
  const iat = Math.floor(nowMs / 1000);
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iss: sa.email, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600 }));
  const sig = crypto.createSign('RSA-SHA256').update(head + '.' + body).sign(sa.key);
  return head + '.' + body + '.' + b64url(sig);
}

function apiError(status, code) { const e = new Error('Google Play API ' + status); e.playStatus = status; e.code = code; return e; }

// deps: { fetchFn(url, opts), env, now(), timeoutMs }. Everything goes through fetchFn, so tests can mock Google.
// Reliability review 11 Dec 2026: every call to Google stops after timeoutMs (default 15 s, Render setting
// PLAY_TIMEOUT_MS), so a slow Google never holds a purchase check or the daily re-check open.
function createPlayApi({ fetchFn, env = process.env, now = () => Date.now(), timeoutMs }) {
  const waitMs = timeoutMs || Number(env.PLAY_TIMEOUT_MS) || 15000;
  const send = async (url, opts) => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), waitMs);
    try { return await fetchFn(url, { ...opts, signal: ctl.signal }); }
    catch (e) { throw apiError(504, e.name === 'AbortError' ? 'GOOGLE_TIMEOUT' : 'GOOGLE_UNREACHABLE'); }
    finally { clearTimeout(timer); }
  };
  let cached = null; // { token, exp }
  const pkg = () => env.PLAY_PACKAGE_NAME || 'secure.assistant';

  async function accessToken() {
    if (cached && cached.exp - 60000 > now()) return cached.token;
    const sa = loadServiceAccount(env);
    if (!sa) throw apiError(503, 'NOT_CONFIGURED');
    const r = await send(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + signedJwt(sa, now())
    });
    if (!r.ok) throw apiError(502, 'GOOGLE_LOGIN_FAILED');
    const out = await r.json();
    if (!out || !out.access_token) throw apiError(502, 'GOOGLE_LOGIN_FAILED');
    cached = { token: out.access_token, exp: now() + (Number(out.expires_in) || 3600) * 1000 };
    return cached.token;
  }
  async function call(method, url, body) {
    const r = await send(url, {
      method,
      headers: { authorization: 'Bearer ' + await accessToken(), ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    if (r.status === 404 || r.status === 410) throw apiError(404, 'PURCHASE_NOT_FOUND');
    if (!r.ok) throw apiError(502, 'GOOGLE_ERROR');
    const text = typeof r.text === 'function' ? await r.text() : JSON.stringify(await r.json());
    return text ? JSON.parse(text) : {};
  }
  const enc = encodeURIComponent;
  return {
    ready: () => !!loadServiceAccount(env),
    getSubscription: token => call('GET', `${API}/${enc(pkg())}/purchases/subscriptionsv2/tokens/${enc(token)}`),
    getProduct: (productId, token) => call('GET', `${API}/${enc(pkg())}/purchases/products/${enc(productId)}/tokens/${enc(token)}`),
    acknowledgeSubscription: (productId, token) => call('POST', `${API}/${enc(pkg())}/purchases/subscriptions/${enc(productId)}/tokens/${enc(token)}:acknowledge`, {}),
    acknowledgeProduct: (productId, token) => call('POST', `${API}/${enc(pkg())}/purchases/products/${enc(productId)}/tokens/${enc(token)}:acknowledge`, {})
  };
}

// ---------- pure decisions from Google's answer (tested directly) ----------
// subscriptionsv2: subscriptionState + lineItems[{ productId, expiryTime, autoRenewingPlan{ autoRenewEnabled } }]
function subscriptionDecision(sub, productId, nowMs) {
  const items = Array.isArray(sub && sub.lineItems) ? sub.lineItems : [];
  const item = items.find(li => li && li.productId === productId);
  if (!item) return { action: 'refuse', status: 409, code: 'PRODUCT_MISMATCH', message: 'This purchase is for a different plan.' };
  const expiry = Date.parse(item.expiryTime || '') || 0;
  const autoRenew = !!(item.autoRenewingPlan && item.autoRenewingPlan.autoRenewEnabled);
  const needsAck = sub.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_PENDING';
  const test = !!sub.testPurchase;
  switch (sub.subscriptionState) {
    case 'SUBSCRIPTION_STATE_ACTIVE':
    case 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD':
      return expiry > nowMs ? { action: 'grant', expiry, autoRenew, needsAck, test } : { action: 'revoke', expiry, test };
    case 'SUBSCRIPTION_STATE_CANCELED': // auto-renew turned off: usable until the paid period ends
      return expiry > nowMs ? { action: 'grant', expiry, autoRenew: false, needsAck, test } : { action: 'revoke', expiry, test };
    case 'SUBSCRIPTION_STATE_PENDING':
      return { action: 'refuse', status: 409, code: 'PENDING', message: 'The payment is still pending. The plan starts when Google Play confirms it.' };
    case 'SUBSCRIPTION_STATE_ON_HOLD':
    case 'SUBSCRIPTION_STATE_PAUSED':
    case 'SUBSCRIPTION_STATE_EXPIRED':
    case 'SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED':
      return { action: 'revoke', expiry, test };
    default:
      return { action: 'refuse', status: 502, code: 'UNKNOWN_STATE', message: 'Google Play gave an unknown answer. Please try again later.' };
  }
}
// Plan change (13 Dec 2026): a new plan that replaces an old one has a NEW token, and Google links it to the old
// token in linkedPurchaseToken. Returns that old token (or null). It comes from Google, never from the app.
function linkedToken(sub) {
  const t = sub && sub.linkedPurchaseToken;
  return validToken(t) ? t : null;
}
// products.get: purchaseState 0 purchased, 1 canceled, 2 pending; acknowledgementState 0 = not yet.
function productDecision(p) {
  const state = Number(p && p.purchaseState);
  if (state === 0) return { action: 'grant', needsAck: Number(p.acknowledgementState) === 0, test: Number(p.purchaseType) === 0 };
  if (state === 2) return { action: 'refuse', status: 409, code: 'PENDING', message: 'The payment is still pending. The pack starts when Google Play confirms it.' };
  return { action: 'refuse', status: 410, code: 'CANCELED', message: 'This purchase was cancelled or refunded.' };
}

module.exports = {
  DAY_MS, PLAN_RE, PLAY_MAX_CAMERAS, TOKEN_URL, SCOPE, API,
  parseProduct, catalog, validToken, tokenKey, loadServiceAccount, signedJwt, createPlayApi, subscriptionDecision, productDecision, linkedToken
};
