'use strict';
// Fake versions of every outside package the server uses, so the real route code can run in tests with
// no npm install, no network, no Firebase/B2/Razorpay account and no real keys. Load with install() BEFORE
// requiring index.js. Everything lives in memory and is reset with reset().
const Module = require('module');

// ---------------- in-memory Firestore ----------------
const SENTINEL = Symbol('fieldValue');
const FieldValue = {
  increment: n => ({ [SENTINEL]: 'inc', n }),
  serverTimestamp: () => ({ [SENTINEL]: 'ts' }),
  arrayUnion: (...v) => ({ [SENTINEL]: 'union', v }),
  arrayRemove: (...v) => ({ [SENTINEL]: 'remove', v }),
  delete: () => ({ [SENTINEL]: 'del' })
};
const isSentinel = v => v && typeof v === 'object' && v[SENTINEL];
const clone = v => (v === undefined ? undefined : structuredClone(v));
const isPlain = v => v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !Buffer.isBuffer(v) && !isSentinel(v);

function applyValue(old, v) {
  if (!isSentinel(v)) return clone(v);
  switch (v[SENTINEL]) {
    case 'inc': return (typeof old === 'number' ? old : 0) + v.n;
    case 'ts': return Date.now();
    case 'union': { const a = Array.isArray(old) ? [...old] : []; for (const x of v.v) if (!a.includes(x)) a.push(x); return a; }
    case 'remove': return (Array.isArray(old) ? old : []).filter(x => !v.v.includes(x));
    default: return undefined;
  }
}
function mergeInto(target, data) {
  for (const [k, v] of Object.entries(data)) {
    if (isSentinel(v) && v[SENTINEL] === 'del') { delete target[k]; continue; }
    if (isPlain(v) && isPlain(target[k])) mergeInto(target[k], v);
    else target[k] = isPlain(v) ? mergeInto({}, v) : applyValue(target[k], v);
  }
  return target;
}
function setPath(target, dotted, v) {
  const parts = dotted.split('.');
  let o = target;
  for (const p of parts.slice(0, -1)) { if (!isPlain(o[p])) o[p] = {}; o = o[p]; }
  const last = parts[parts.length - 1];
  if (isSentinel(v) && v[SENTINEL] === 'del') delete o[last]; else o[last] = applyValue(o[last], v);
}
const getPath = (o, dotted) => dotted.split('.').reduce((a, p) => (a == null ? undefined : a[p]), o);
const cmpVal = v => (v instanceof Date ? v.getTime() : v);

class Store {
  constructor() { this.cols = new Map(); this.nextId = 1; }
  col(name) { if (!this.cols.has(name)) this.cols.set(name, new Map()); return this.cols.get(name); }
  all(name) { return [...this.col(name).entries()].map(([id, data]) => ({ id, data })); }
}

function makeDb(store) {
  const snapshot = (name, id) => {
    const data = store.col(name).get(id);
    return { id, exists: data !== undefined, data: () => clone(data), ref: docRef(name, id) };
  };
  function docRef(name, id) {
    const ref = {
      id, path: `${name}/${id}`, _col: name,
      async get() { return snapshot(name, id); },
      async set(data, opts) {
        const c = store.col(name);
        const base = opts && opts.merge && c.has(id) ? c.get(id) : {};
        c.set(id, mergeInto(opts && opts.merge ? base : {}, data));
      },
      async update(data) {
        const c = store.col(name);
        if (!c.has(id)) { const e = new Error('No document to update'); e.code = 5; throw e; }
        const cur = c.get(id);
        for (const [k, v] of Object.entries(data)) setPath(cur, k, v);
      },
      async delete() { store.col(name).delete(id); },
      collection: sub => collection(`${name}/${id}/${sub}`)
    };
    return ref;
  }
  function query(name, filters = [], order = null, max = Infinity) {
    const q = {
      where: (f, op, v) => query(name, [...filters, { f, op, v }], order, max),
      orderBy: (f, dir = 'asc') => query(name, filters, { f, dir }, max),
      limit: n => query(name, filters, order, n),
      async get() {
        let rows = store.all(name).filter(({ data }) => filters.every(({ f, op, v }) => {
          const x = cmpVal(getPath(data, f)), y = cmpVal(v);
          switch (op) {
            case '==': return x === y;
            case '!=': return x !== undefined && x !== y;
            case '<': return x !== undefined && x < y;
            case '<=': return x !== undefined && x <= y;
            case '>': return x !== undefined && x > y;
            case '>=': return x !== undefined && x >= y;
            case 'in': return Array.isArray(v) && v.includes(x);
            case 'array-contains': return Array.isArray(x) && x.includes(v);
            default: throw new Error('fake firestore: op not supported ' + op);
          }
        }));
        if (order) {
          rows = rows.filter(r => getPath(r.data, order.f) !== undefined)
            .sort((a, b) => (cmpVal(getPath(a.data, order.f)) > cmpVal(getPath(b.data, order.f)) ? 1 : -1) * (order.dir === 'desc' ? -1 : 1));
        }
        rows = rows.slice(0, max);
        const docs = rows.map(r => snapshot(name, r.id));
        return { docs, empty: docs.length === 0, size: docs.length, forEach: fn => docs.forEach(fn) };
      },
      count: () => ({ get: async () => { const s = await q.get(); return { data: () => ({ count: s.size }) }; } })
    };
    return q;
  }
  function collection(name) {
    return Object.assign(query(name), {
      doc: id => docRef(name, id == null ? `auto${store.nextId++}` : String(id)),
      async add(data) { const ref = docRef(name, `auto${store.nextId++}`); await ref.set(data); return ref; }
    });
  }
  return {
    collection,
    async getAll(...refs) { return refs.map(r => snapshot(r._col, r.id)); },
    async runTransaction(fn) {
      const t = {
        get: r => (r.get ? r.get() : r),
        set: (r, d, o) => { r.set(d, o); return t; },
        update: (r, d) => { r.update(d); return t; },
        delete: r => { r.delete(); return t; }
      };
      return fn(t);
    },
    batch() {
      const ops = [];
      return {
        set: (r, d, o) => ops.push(() => r.set(d, o)),
        update: (r, d) => ops.push(() => r.update(d)),
        delete: r => ops.push(() => r.delete()),
        async commit() { for (const op of ops) await op(); }
      };
    }
  };
}

// ---------------- fake login (Firebase Auth) ----------------
// A test token "tok-<uid>" belongs to <uid>. "tok-<uid>|+91..." also carries a verified phone number.
const authCalls = [];
const fakeAuth = {
  async verifyIdToken(token) {
    const m = /^tok-([A-Za-z0-9_-]+)(?:\|(\+\d{8,15}))?$/.exec(String(token || ''));
    if (!m) { const e = new Error('bad token'); e.code = 'auth/argument-error'; throw e; }
    return { uid: m[1], email: `${m[1]}@example.test`, email_verified: !m[1].endsWith('_nv'), phone_number: m[2] };
  },
  // A test can set fakeAuth.failCreate to an error; the next createUser call throws it.
  async createUser(u) {
    authCalls.push(['createUser']);
    if (fakeAuth.failCreate) { const e = fakeAuth.failCreate; fakeAuth.failCreate = null; throw e; }
    return { uid: 'new' + Math.random().toString(36).slice(2, 8), ...u };
  },
  async deleteUser(uid) { authCalls.push(['deleteUser', uid]); },
  // A test can set fakeAuth.failUpdate to an error; the next updateUser call throws it.
  async updateUser(uid) {
    authCalls.push(['updateUser', uid]);
    if (fakeAuth.failUpdate) { const e = fakeAuth.failUpdate; fakeAuth.failUpdate = null; throw e; }
  },
  async createCustomToken(uid) { return 'custom-' + uid; }
};

// ---------------- fake file storage (Backblaze B2) ----------------
const files = new Map();
const b2 = {
  bucket: {
    file(p) {
      return {
        async save(data) { files.set(p, Buffer.isBuffer(data) ? data : Buffer.from(data)); },
        async download() { if (!files.has(p)) throw new Error('no such file'); return [files.get(p)]; },
        async delete() { files.delete(p); },
        async getSignedUrl(o) { return [`https://files.test/${encodeURIComponent(p)}?exp=${o && o.expires}`]; }
      };
    },
    async deleteFiles(o) { let n = 0; for (const k of [...files.keys()]) if (k.startsWith(o.prefix)) { files.delete(k); n++; } return n; }
  }
};

// ---------------- fake express ----------------
function compile(pattern) {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\?:([A-Za-z_]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '/?$');
  return { re, keys };
}
function createApp() {
  const stack = [];
  const app = { locals: {}, settings: {} };
  app.set = (k, v) => { app.settings[k] = v; };
  app.disable = () => {};
  app.use = (...args) => {
    const prefix = typeof args[0] === 'string' ? args.shift() : null;
    for (const h of args.flat()) stack.push({ prefix, handler: h });
  };
  for (const m of ['get', 'post', 'put', 'delete', 'patch']) {
    app[m] = (p, ...hs) => {
      if (m === 'get' && hs.length === 0) return app.settings[p];
      stack.push({ method: m.toUpperCase(), path: p, ...compile(p), handlers: hs.flat() });
    };
  }
  app.listen = () => ({ close() {} });
  app.routes = () => stack.filter(s => s.method).map(s => ({ method: s.method, path: s.path }));

  // Runs one request through the middleware and routes. Returns { status, body, headers }.
  app.request = (method, url, { headers = {}, body, file, files, ip } = {}) => new Promise((resolve, reject) => {
    const [pathname, qs = ''] = url.split('?');
    const req = {
      method, url, originalUrl: url, path: pathname, query: Object.fromEntries(new URLSearchParams(qs)),
      headers: { 'cf-connecting-ip': ip || `10.0.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`, ...headers },
      body: body === undefined ? {} : body, file, files, params: {}, ip: ip || '127.0.0.1'
    };
    req.get = h => req.headers[String(h).toLowerCase()];
    let done = false;
    const res = {
      statusCode: 200, headers: {},
      status(n) { this.statusCode = n; return this; },
      set(k, v) { if (typeof k === 'object') Object.assign(this.headers, k); else this.headers[k] = v; return this; },
      setHeader(k, v) { this.headers[k] = v; }, getHeader(k) { return this.headers[k]; }, type() { return this; },
      json(b) { finish(this.statusCode, b); return this; },
      send(b) { finish(this.statusCode, b); return this; },
      end(b) { finish(this.statusCode, b); return this; },
      redirect(a, b) { finish(typeof a === 'number' ? a : 302, { redirect: b || a }); },
      write() { return true; }, once() { return this; }, emit() { return true; },
      // 'finish' listeners run when the answer is sent (the upload gate frees its bytes there).
      _on: [], on(ev, fn) { if (ev === 'finish') this._on.push(fn); return this; }
    };
    function finish(status, b) { if (!done) { done = true; for (const fn of res._on) fn(); resolve({ status, body: b, headers: res.headers }); } }
    let i = 0, j = 0, layer = null;
    function next(err) {
      if (done) return;
      // inside a route: walk its handlers first
      if (layer && j < layer.handlers.length && !err) {
        const h = layer.handlers[j++];
        return run(h, err);
      }
      layer = null; j = 0;
      while (i < stack.length) {
        const s = stack[i++];
        if (s.method) {
          if (err || s.method !== method) continue;
          const m = s.re.exec(pathname);
          if (!m) continue;
          req.params = Object.fromEntries(s.keys.map((k, n) => [k, decodeURIComponent(m[n + 1])]));
          req.route = { path: s.path };
          layer = s; j = 0;
          return next();
        }
        if (s.prefix && !pathname.startsWith(s.prefix)) continue;
        const isErr = s.handler.length === 4;
        if (err && !isErr) continue;
        if (!err && isErr) continue;
        return run(s.handler, err);
      }
      if (err) reject(err); else finish(404, { error: 'unhandled' });
    }
    function run(h, err) {
      try {
        const r = h.length === 4 ? h(err, req, res, next) : h(req, res, next);
        if (r && typeof r.catch === 'function') r.catch(next);
      } catch (e) { next(e); }
    }
    next();
    setTimeout(() => { if (!done) reject(new Error(`no answer from ${method} ${url}`)); }, 3000).unref();
  });
  return app;
}
const pass = () => (req, res, next) => next();
const express = Object.assign(createApp, { json: pass, raw: pass, static: pass, urlencoded: pass, Router: createApp });

// express-rate-limit: counts per key in memory (reset with reset()).
const limiterCounts = new Map();
function rateLimit(opts = {}) {
  const id = Symbol('limiter');
  return (req, res, next) => {
    if (opts.skip && opts.skip(req)) return next();
    const key = String(id.toString()) + '|' + (opts.keyGenerator ? opts.keyGenerator(req) : req.ip);
    const n = (limiterCounts.get(key) || 0) + 1;
    limiterCounts.set(key, n);
    if (n > (opts.max || Infinity)) return res.status(429).json(opts.message || { error: 'Too many requests' });
    next();
  };
}

class MulterError extends Error {}
// Records the options of every multer instance, so tests can check the upload limits.
const multerOpts = [];
function multer(opts) { multerOpts.push(opts || {}); return { single: () => (req, res, next) => next(), array: () => (req, res, next) => next() }; }
multer.memoryStorage = () => ({});
multer.MulterError = MulterError;

function cors(opts = {}) {
  return (req, res, next) => {
    if (typeof opts.origin !== 'function') return next();
    opts.origin(req.headers.origin, err => next(err || undefined));
  };
}

const razorpayCalls = [];
class Razorpay {
  constructor() {
    const rec = (name, out) => async (...a) => { razorpayCalls.push([name, ...a]); return typeof out === 'function' ? out(...a) : out; };
    this.orders = { create: rec('orders.create', o => ({ id: 'order_test_' + Math.random().toString(36).slice(2, 8), ...o })) };
    this.plans = { create: rec('plans.create', { id: 'plan_test' }) };
    this.subscriptions = { create: rec('subscriptions.create', { id: 'sub_test', short_url: 'https://pay.test' }), cancel: rec('subscriptions.cancel', {}) };
  }
}

const pushes = [];
const store = new Store();
const db = makeDb(store);
const firestore = Object.assign(() => db, { FieldValue });
const admin = {
  apps: [], initializeApp() { admin.apps.push({}); }, credential: { cert: () => ({}) },
  firestore, auth: () => fakeAuth,
  messaging: () => ({ async sendEachForMulticast(m) { pushes.push(m); if (pushPlan.responses) return { successCount: pushPlan.responses.filter(r => r.success).length, responses: pushPlan.responses }; return { successCount: (m.tokens || []).length }; } })
};

// Tests can set pushPlan.responses to a list like Firebase's answer (success or an error code per token).
const pushPlan = { responses: null };

const agora = {
  RtcRole: { PUBLISHER: 1, SUBSCRIBER: 2 },
  RtcTokenBuilder: { buildTokenWithUid: (app, cert, channel, uid, role, a, b) => `agora-test-${channel}-${role}-${a}` }
};
class FormData { append() {} getHeaders() { return {}; } }
class PDFDocument { pipe(r) { this.r = r; } text() { return this; } fontSize() { return this; } moveDown() { return this; } font() { return this; } end() { if (this.r) this.r.end('pdf'); } }

const FAKES = {
  dotenv: { config: () => ({}) },
  express, helmet: () => (req, res, next) => next(), cors, 'express-rate-limit': rateLimit, multer,
  razorpay: Razorpay, 'firebase-admin': admin, 'agora-token': agora, 'form-data': FormData, pdfkit: PDFDocument,
  './b2Storage': b2, 'libphonenumber-js': undefined
};

// Dummy settings only (no real key anywhere). The values are only there so the env check passes.
const TEST_ENV = {
  B2_KEY_ID: 'test', B2_KEY: 'test', B2_BUCKET: 'test', B2_ENDPOINT: 'https://b2.test', B2_REGION: 'test',
  VAULT_MASTER_SECRET: 'test-vault-secret', RAZORPAY_KEY_ID: 'rzp_test_dummy', RAZORPAY_KEY_SECRET: 'test-rzp-secret',
  RAZORPAY_WEBHOOK_SECRET: 'test-webhook-secret', CRON_SECRET: 'test-cron-secret', PYTHON_SECRET: 'test', PYTHON_AI_URL: 'http://python.test',
  AGORA_APP_ID: 'test-agora', AGORA_APP_CERT: 'test-cert', FIREBASE_SERVICE_ACCOUNT: '{"private_key":"test","project_id":"test"}',
  SA_TEST_NO_LISTEN: '1', OWNER_TELEGRAM_BOT_TOKEN: '', OWNER_TELEGRAM_CHAT_ID: '', ANTHROPIC_API_KEY: '', GEMINI_API_KEY: ''
};

let installed = false;
function install() {
  if (installed) return;
  installed = true;
  Object.assign(process.env, TEST_ENV);
  const orig = Module._load;
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(FAKES, request)) {
      if (FAKES[request] === undefined) throw new Error('not installed (test)');
      return FAKES[request];
    }
    return orig.apply(this, arguments);
  };
}
function reset() {
  store.cols.clear(); files.clear(); limiterCounts.clear();
  pushes.length = 0; razorpayCalls.length = 0; authCalls.length = 0; fakeAuth.failUpdate = null; pushPlan.responses = null;
}

module.exports = { pushPlan, install, reset, store, db, files, pushes, razorpayCalls, authCalls, fakeAuth, FieldValue, TEST_ENV, multerOpts };
