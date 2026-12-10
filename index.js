'use strict';
// SECURE ASSISTANT BACKEND - V15 (main file).
// Files: index.js, core.js, b2Storage.js, routes-account.js, routes-cameras.js, routes-money.js, routes-play.js, routes-facematch.js, routes-watch.js, routes-attendance.js, routes-extras.js, routes-wahab.js, routes-help.js, routes-agent.js, routes-dvr.js, routes-owner.js, routes-pdf.js, cron.js, staticData.js, plus the folder legal/ with the 4 legal pages.
const path = require('path');
const core = require('./core');
const { errorBody, log } = require('./log');
const { PORT, clientIp, cors, express, helmet, multer, notifyOwner, rateLimit } = core;

// ---------- APP + MIDDLEWARE ----------
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use('/api/payment/webhook', express.raw({ type: 'application/json' })); // MUST be before express.json
app.use(helmet({ contentSecurityPolicy: false }));
const corsRules = cors({
  origin: (origin, cb) => {
    if (!origin) return cb(null, true); // mobile apps send no Origin
    try {
      const allowed = (process.env.FRONTEND_URL || '').split(',').map(s => s.trim()).filter(Boolean);
      if (allowed.includes(origin)) return cb(null, true);
      const h = new URL(origin).hostname;
      if (h === 'localhost' || h === '127.0.0.1') return cb(null, true);
    } catch (e) { /* fall through */ }
    return cb(new Error('CORS blocked'));
  },
  credentials: true
});
// The pages this backend serves itself (/owner) call the API from the same address, so they skip the CORS check.
app.use((req, res, next) => {
  const o = req.headers.origin;
  if (o) {
    try {
      const mine = [req.headers.host, req.headers['x-forwarded-host']].filter(Boolean).map(h => String(h).split(',')[0].trim().toLowerCase());
      if (mine.includes(new URL(o).host.toLowerCase())) return next();
    } catch (e) { /* not a valid Origin, use the normal rules */ }
  }
  return corsRules(req, res, next);
});
app.use(express.json({ limit: '10mb' }));

// General limit per client. Health check and cron routes are not counted here (cron is protected by its secret).
app.use(rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  keyGenerator: clientIp,
  message: { error: 'Too many requests - try again later', code: 'TOO_MANY' },
  skip: req => req.path === '/health' || req.path.startsWith('/api/cron/')
}));

// Legal pages (privacy, terms, refund, delete-account): put the 4 .html files in a folder called "legal" next to this file.
// They open at /privacy, /terms, /refund and /delete-account.
app.use(express.static(path.join(__dirname, 'legal'), { extensions: ['html'], maxAge: '1h' }));

// Route files, loaded in this order
for (const file of ['./routes-account', './routes-cameras', './routes-money', './routes-play', './routes-facematch', './routes-watch', './routes-attendance', './routes-extras', './routes-wahab', './routes-help', './routes-agent', './routes-dvr', './routes-owner', './routes-pdf', './cron']) {
  require(file)(app, core);
}

// ---------- ERRORS ----------
// One format for every error answer: { error, code } (log.js errorBody). Logs are JSON lines without personal data.
app.use((req, res) => res.status(404).json(errorBody(404, 'Not found')));
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err instanceof multer.MulterError) return res.status(400).json(errorBody(400, 'Upload error: ' + err.message));
  // Security review 5 Dec 2026: the answer no longer echoes the origin and host headers back.
  if (err.message === 'CORS blocked') return res.status(403).json(errorBody(403, 'This website is not allowed to call the server.'));
  const status = err.status || 500;
  const where = req.route && req.route.path ? req.route.path : 'unknown route'; // pattern only, never the real address
  const code = String(err.code || err.name || 'Error').replace(/[^A-Za-z0-9_./-]/g, '').slice(0, 60);
  if (status >= 500) {
    // The message is redacted by log(); the stack stays out of the log line.
    log('error', 'server_error', { status, method: req.method, route: where, code, msg: err.message });
    // BACKEND_TODO I4: the owner alert carries only fixed fields (status, method, route pattern, error code), never the
    // error text, because an error text can contain an email, a phone number or other customer data.
    notifyOwner('err:' + req.method + where, `Server error ${status} on ${req.method} ${where} (${code}). Details are in the server log.`);
  }
  // 502/503 texts are written by this server (for example "AI timeout"), so they are safe to show
  // A route can give its own stable code (err.apiCode), for example HOLDER_NOT_ALLOWED.
  res.status(status).json({ ...errorBody(status, err.message), ...(err.apiCode ? { code: String(err.apiCode).slice(0, 40) } : {}) });
});

process.on('unhandledRejection', e => {
  const code = String((e && (e.code || e.name)) || 'Error').replace(/[^A-Za-z0-9_./-]/g, '').slice(0, 60);
  log('error', 'unhandled_rejection', { code, msg: e && e.message });
  notifyOwner('unhandled', `Unhandled error (${code}). Details are in the server log.`); // fixed text, no customer data
});

// Tests (test-routes.js) load this file with fake packages and use the app without opening a port.
if (process.env.SA_TEST_NO_LISTEN === '1') module.exports = app;
else app.listen(PORT, '0.0.0.0', () => console.log('Secure Assistant V15 live on port ' + PORT));