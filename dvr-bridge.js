'use strict';
// Secure Assistant DVR bridge (version 2, 13 Dec 2026).
// Runs on a PC or old phone INSIDE the shop network. Every few minutes it asks the DVR whether each camera
// channel is alive and tells the server through POST /api/dvr/heartbeat (header X-Bridge-Token).
// Version 2: when the server's answer lists channels for the picture alerts (Intrusion in closed hours, Crowd), the
// bridge takes one still picture per listed channel every few seconds and sends it to POST /api/dvr/frame.
// The server checks it and drops it (docs/IPCAM_DVR_ALERTS_DESIGN.md). It never sends video, and the DVR login never
// leaves the shop. Needs Node.js 18 or newer.
// A picture comes from the camera's own picture address ("snapshotPath", nothing to install) or, with
// "useFfmpeg": true, from ffmpeg (must be installed on this PC).
//
// Run:           node dvr-bridge.js             (keeps running)
// Test once:     node dvr-bridge.js --once      (one check and, if the server asks, one round of pictures)
// Picture test:  node dvr-bridge.js --picture   (takes one picture per camera and says ok or not; sends nothing)
// Settings are read from bridge-config.json in the same folder (copy bridge-config.example.json and fill it).
// bridge-config.json holds the token and the DVR password: keep it private, never upload it anywhere.

const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const VERSION = '2.0';
const args = process.argv.slice(2);
const once = args.includes('--once');
const pictureTest = args.includes('--picture');
const MAX_PICTURE = 1536 * 1024; // the server takes pictures up to 1.5 MB
const NO_FRAMES = { everySec: 30, cameras: [] };
const cfgFile = path.resolve(args.find(a => !a.startsWith('--')) || path.join(__dirname, 'bridge-config.json'));

const log = (...a) => console.log(new Date().toISOString().replace('T', ' ').slice(0, 19), ...a);
const md5 = s => crypto.createHash('md5').update(s).digest('hex');
function fail(msg) { console.error('ERROR:', msg); process.exit(1); }

// ---------- settings ----------
function loadConfig() {
  let c;
  try { c = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); }
  catch (e) { return fail('Cannot read settings file ' + cfgFile + ' - ' + e.message); }
  const server = String(c.server || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\//.test(server) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(server)) fail('"server" must start with https://');
  if (!/^dvr_[a-f0-9]{48}$/.test(String(c.token || ''))) fail('"token" is missing or wrong. Paste the token the app showed when you created the bridge.');
  if (!c.dvrHost) fail('"dvrHost" is missing (the DVR address, for example 192.168.1.10)');
  if (!Array.isArray(c.cameras) || !c.cameras.length || c.cameras.length > 64) fail('"cameras" must have 1 to 64 entries');
  const cameras = c.cameras.map((cam, i) => {
    if (!cam || !cam.cameraId) fail('camera ' + (i + 1) + ': "cameraId" is missing');
    if (!String(cam.rtspPath || '').startsWith('/')) fail('camera ' + (i + 1) + ': "rtspPath" must start with /');
    if (cam.snapshotPath !== undefined && !String(cam.snapshotPath).startsWith('/')) fail('camera ' + (i + 1) + ': "snapshotPath" must start with /');
    const useFfmpeg = cam.useFfmpeg !== undefined ? cam.useFfmpeg : c.useFfmpeg;
    return {
      cameraId: String(cam.cameraId), rtspPath: String(cam.rtspPath),
      port: parseInt(cam.port || c.rtspPort, 10) || 554,
      username: cam.username !== undefined ? cam.username : c.username, password: cam.password !== undefined ? cam.password : c.password,
      snapshotPath: cam.snapshotPath ? String(cam.snapshotPath) : null,
      httpPort: parseInt(cam.httpPort || c.httpPort, 10) || 80,
      useFfmpeg: useFfmpeg === true
    };
  });
  return {
    server, token: c.token, dvrHost: String(c.dvrHost), cameras, intervalSeconds: Math.max(60, parseInt(c.intervalSeconds, 10) || 120),
    ffmpegPath: String(c.ffmpegPath || 'ffmpeg')
  };
}
const cfg = loadConfig();

// ---------- talk to the DVR (RTSP DESCRIBE) ----------
function rtspRequest(host, port, uri, authHeader, timeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    let buf = '', timer = null;
    const done = (fn, v) => { clearTimeout(timer); sock.destroy(); fn(v); };
    timer = setTimeout(() => done(reject, new Error('timeout')), timeoutMs);
    sock.on('error', e => done(reject, e));
    sock.on('close', () => done(reject, new Error('closed')));
    sock.on('connect', () => {
      let req = `DESCRIBE ${uri} RTSP/1.0\r\nCSeq: 1\r\nAccept: application/sdp\r\nUser-Agent: SecureAssistantBridge/${VERSION}\r\n`;
      if (authHeader) req += `Authorization: ${authHeader}\r\n`;
      sock.write(req + '\r\n');
    });
    sock.on('data', d => {
      buf += d.toString('latin1');
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) { if (buf.length > 65536) done(reject, new Error('bad response')); return; }
      const lines = buf.slice(0, end).split('\r\n');
      const m = /^RTSP\/\d\.\d\s+(\d{3})/.exec(lines[0]);
      if (!m) return done(reject, new Error('not an RTSP server'));
      const headers = {};
      for (const l of lines.slice(1)) {
        const i = l.indexOf(':');
        if (i > 0) (headers[l.slice(0, i).trim().toLowerCase()] ||= []).push(l.slice(i + 1).trim());
      }
      done(resolve, { status: Number(m[1]), headers });
    });
  });
}

function authHeaderFor(wwwAuth, method, uri, user, pass) {
  const digest = wwwAuth.find(h => /^digest/i.test(h));
  if (digest) {
    const p = {};
    for (const m of digest.matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g)) p[m[1].toLowerCase()] = m[2] !== undefined ? m[2] : m[3];
    const ha1 = md5(`${user}:${p.realm}:${pass}`), ha2 = md5(`${method}:${uri}`);
    let resp, extra = '';
    if (p.qop && /auth/.test(p.qop)) {
      const nc = '00000001', cn = crypto.randomBytes(8).toString('hex');
      resp = md5(`${ha1}:${p.nonce}:${nc}:${cn}:auth:${ha2}`);
      extra = `, qop=auth, nc=${nc}, cnonce="${cn}"`;
    } else resp = md5(`${ha1}:${p.nonce}:${ha2}`);
    return `Digest username="${user}", realm="${p.realm}", nonce="${p.nonce}", uri="${uri}", response="${resp}"${extra}`;
  }
  if (wwwAuth.some(h => /^basic/i.test(h))) return 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
  return null;
}

// true = the DVR answered "200 OK" for this channel, so the camera is alive
async function channelOnline(cam) {
  const uri = `rtsp://${cfg.dvrHost}:${cam.port}${cam.rtspPath}`;
  const first = await rtspRequest(cfg.dvrHost, cam.port, uri, null, 8000);
  if (first.status === 200) return true;
  if (first.status !== 401 || !cam.username) return false;
  const h = authHeaderFor(first.headers['www-authenticate'] || [], 'DESCRIBE', uri, cam.username, cam.password || '');
  if (!h) return false;
  return (await rtspRequest(cfg.dvrHost, cam.port, uri, h, 8000)).status === 200;
}

// ---------- take one still picture ----------
// Way A: the camera's or DVR's own picture address over HTTP (with the DVR login: Digest or Basic).
async function httpPicture(cam) {
  const url = `http://${cfg.dvrHost}:${cam.httpPort}${cam.snapshotPath}`;
  let r = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (r.status === 401 && cam.username) {
    // One header can offer several login kinds ("Digest ..., Basic ..."): split them before reading.
    const offers = (r.headers.get('www-authenticate') || '').split(/,\s*(?=(?:digest|basic)\s)/i);
    await r.arrayBuffer().catch(() => null);
    const h = authHeaderFor(offers, 'GET', cam.snapshotPath, cam.username, cam.password || '');
    if (!h) return null;
    r = await fetch(url, { headers: { authorization: h }, signal: AbortSignal.timeout(8000) });
  }
  if (r.status !== 200 || !/^image\//i.test(r.headers.get('content-type') || '')) return null;
  if (Number(r.headers.get('content-length') || 0) > MAX_PICTURE) return null;
  const buf = Buffer.from(await r.arrayBuffer());
  return buf.length && buf.length <= MAX_PICTURE ? buf : null;
}

// Way B: ffmpeg reads one frame from the RTSP channel and makes a JPEG about 640 pixels wide.
function ffmpegPicture(cam) {
  const login = cam.username ? `${encodeURIComponent(cam.username)}:${encodeURIComponent(cam.password || '')}@` : '';
  const uri = `rtsp://${login}${cfg.dvrHost}:${cam.port}${cam.rtspPath}`;
  const opts = ['-hide_banner', '-loglevel', 'error', '-rtsp_transport', 'tcp', '-i', uri, '-frames:v', '1',
    '-vf', 'scale=640:-2', '-q:v', '5', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'];
  return new Promise(resolve => {
    // The error text of ffmpeg can hold the address with the login, so it is never logged.
    execFile(cfg.ffmpegPath, opts, { encoding: 'buffer', timeout: 15000, maxBuffer: MAX_PICTURE, windowsHide: true },
      (err, out) => resolve(!err && out && out.length ? out : null));
  });
}

// A JPEG, or null when this channel gives no picture. The reason is not logged (it can hold the DVR login).
async function takePicture(cam) {
  try {
    if (cam.snapshotPath) { const p = await httpPicture(cam); if (p) return p; }
    if (cam.useFfmpeg) return await ffmpegPicture(cam);
  } catch (e) { /* no picture */ }
  return null;
}

// ---------- talk to the server ----------
async function sendFrame(cameraId, jpeg) {
  const form = new FormData();
  form.append('cameraId', cameraId);
  form.append('frame', new Blob([jpeg], { type: 'image/jpeg' }), 'frame.jpg');
  const res = await fetch(cfg.server + '/api/dvr/frame', {
    method: 'POST', headers: { 'x-bridge-token': cfg.token }, body: form, signal: AbortSignal.timeout(60000)
  });
  let body = {};
  try { body = await res.json(); } catch (e) { /* no body */ }
  return { status: res.status, body };
}

// One round of pictures for the channels the server asked for. A busy or unreachable server pauses the pictures
// (30 seconds, then longer each time, at most 10 minutes); the bridge never retries in a fast loop.
let pauseSec = 0, pausedUntil = 0;
async function sendFrames(plan) {
  if (Date.now() < pausedUntil) return;
  const wanted = new Set((plan.cameras || []).map(c => String(c.cameraId)));
  let sent = 0, alerts = 0;
  const none = [];
  for (const cam of cfg.cameras.filter(c => wanted.has(c.cameraId))) {
    const jpeg = await takePicture(cam);
    if (!jpeg) { none.push(cam.cameraId); continue; }
    let r;
    try { r = await sendFrame(cam.cameraId, jpeg); } catch (e) { r = { status: 0, body: {} }; }
    if (r.status === 200) { sent++; alerts += (r.body.alertsCreated || []).length; pauseSec = 0; continue; }
    if (r.status === 401 || r.status === 403) { log('Server refused a picture: ' + (r.body.error || 'status ' + r.status)); break; }
    pauseSec = Math.min(600, Math.max(30, pauseSec * 2));
    pausedUntil = Date.now() + pauseSec * 1000;
    log(`Server busy or not reachable (status ${r.status || 'none'}). Pictures paused for ${pauseSec}s.`);
    break;
  }
  if (sent || none.length) log(`Pictures: ${sent} sent` + (alerts ? `, ${alerts} alert(s) made` : '') + (none.length ? `; no picture from: ${none.join(', ')}` : ''));
}

async function testPictures() {
  for (const cam of cfg.cameras) {
    if (!cam.snapshotPath && !cam.useFfmpeg) { log(`  ${cam.cameraId}: no picture way set (add "snapshotPath" or "useFfmpeg": true)`); continue; }
    const jpeg = await takePicture(cam);
    log(`  ${cam.cameraId}: ` + (jpeg ? `picture ok (${Math.ceil(jpeg.length / 1024)} KB)` : 'no picture (check snapshotPath, the login, or ffmpeg)'));
  }
}

async function sendHeartbeat(cameras) {
  const res = await fetch(cfg.server + '/api/dvr/heartbeat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-bridge-token': cfg.token },
    body: JSON.stringify({ version: VERSION, cameras }),
    signal: AbortSignal.timeout(60000) // the free Render server can take up to a minute to wake up
  });
  let body = {};
  try { body = await res.json(); } catch (e) { /* no body */ }
  return { status: res.status, body };
}

async function cycle() {
  try {
    const results = await Promise.all(cfg.cameras.map(async c => ({ cameraId: c.cameraId, online: await channelOnline(c).catch(() => false) })));
    log(`DVR check: ${results.filter(r => r.online).length} of ${results.length} cameras online`);
    results.filter(r => !r.online).forEach(r => log('  offline:', r.cameraId));
    const r = await sendHeartbeat(results);
    if (r.status === 200) {
      log(`Server OK (${r.body.camerasUpdated} cameras updated)`);
      const f = r.body.frames;
      if (f && Array.isArray(f.cameras)) return { everySec: Math.max(10, Number(f.everySec) || 30), cameras: f.cameras };
      return NO_FRAMES;
    }
    if (r.status === 401) log('Server says: token is wrong or this bridge was deleted. Create a new bridge in the app.');
    else if (r.status === 403) log('Server says: ' + (r.body.error || 'not allowed') + ' (the plan must be active).');
    else if (r.status === 429) log('Server says: too many heartbeats. Increase intervalSeconds.');
    else log('Server answered with status ' + r.status);
  } catch (e) {
    log('Could not reach the server:', e.name === 'TimeoutError' ? 'timeout (the server may be waking up, will retry)' : e.message);
  }
  return NO_FRAMES; // no pictures while the server has not said which channels need them
}

(async function main() {
  const withPictures = cfg.cameras.filter(c => c.snapshotPath || c.useFfmpeg).length;
  log(`Secure Assistant DVR bridge v${VERSION} started. Cameras: ${cfg.cameras.length} (${withPictures} can send pictures). Check every ${cfg.intervalSeconds}s.`);
  if (pictureTest) { await testPictures(); return; }
  if (once) {
    const plan = await cycle();
    if (plan.cameras.length) await sendFrames(plan);
    return;
  }
  let plan = NO_FRAMES, nextCheck = 0;
  for (;;) {
    if (Date.now() >= nextCheck) { plan = await cycle(); nextCheck = Date.now() + cfg.intervalSeconds * 1000; }
    if (plan.cameras.length) await sendFrames(plan);
    const wait = plan.cameras.length ? plan.everySec * 1000 : nextCheck - Date.now();
    await new Promise(r => setTimeout(r, Math.max(1000, wait)));
  }
})();
process.on('SIGINT', () => { log('Stopped.'); process.exit(0); });