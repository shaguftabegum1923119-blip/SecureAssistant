'use strict';
// A pretend DVR for tests: a tiny RTSP server on 127.0.0.1 that answers DESCRIBE like a real DVR.
// Channels can be: open (200 without login), digest-protected, basic-protected, or offline (404 / no answer).
// No video is sent. Test logins here are made-up values, never a real DVR password.
const net = require('net');
const crypto = require('crypto');
const md5 = s => crypto.createHash('md5').update(s).digest('hex');

// channels: { '/ch1': { mode: 'open' | 'digest' | 'basic' | 'offline' | 'silent' | 'huge' | 'garbage' } }
// huge = sends 80 KB of header text that never ends (the bridge must give up at 64 KB, not fill memory).
// garbage = answers with something that is not RTSP.
function startMockDvr({ channels, user = 'viewer', pass = 'test-only-pass', realm = 'mockdvr' } = {}) {
  const seen = [];
  const nonce = crypto.randomBytes(8).toString('hex');
  const server = net.createServer(sock => {
    let buf = '';
    sock.on('data', d => {
      buf += d.toString('latin1');
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) return;
      const head = buf.slice(0, end); buf = '';
      const [first, ...rest] = head.split('\r\n');
      const m = /^DESCRIBE (rtsp:\/\/[^ ]+) RTSP\/1\.0$/.exec(first);
      const headers = Object.fromEntries(rest.map(l => [l.slice(0, l.indexOf(':')).trim().toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]));
      const reply = (code, text, extra = '') => sock.end(`RTSP/1.0 ${code} ${text}\r\nCSeq: ${headers.cseq || 1}\r\n${extra}\r\n`);
      if (!m) return reply(400, 'Bad Request');
      const uri = m[1];
      const path = new URL(uri.replace(/^rtsp:/, 'http:')).pathname;
      const ch = channels[path];
      seen.push({ path, auth: headers.authorization ? headers.authorization.split(' ')[0] : null });
      if (!ch || ch.mode === 'offline') return reply(404, 'Not Found');
      if (ch.mode === 'silent') return; // the channel hangs: the bridge must time out
      if (ch.mode === 'huge') { sock.write('RTSP/1.0 200 OK\r\nX-Pad: ' + 'x'.repeat(80 * 1024)); return; }
      if (ch.mode === 'garbage') return sock.end('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
      if (ch.mode === 'open') return reply(200, 'OK', 'Content-Type: application/sdp\r\n');
      const a = headers.authorization || '';
      if (ch.mode === 'basic') {
        if (a === 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64')) return reply(200, 'OK');
        return reply(401, 'Unauthorized', `WWW-Authenticate: Basic realm="${realm}"\r\n`);
      }
      // digest
      const p = {};
      for (const x of a.matchAll(/(\w+)="?([^",]*)"?/g)) p[x[1].toLowerCase()] = x[2];
      const ok = /^Digest /.test(a) && p.username === user && p.response ===
        md5(`${md5(`${user}:${realm}:${pass}`)}:${nonce}:${md5(`DESCRIBE:${p.uri}`)}`);
      if (ok) return reply(200, 'OK');
      return reply(401, 'Unauthorized', `WWW-Authenticate: Digest realm="${realm}", nonce="${nonce}"\r\n`);
    });
    sock.on('error', () => {});
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    port: server.address().port, seen, user, pass,
    close: () => new Promise(r => server.close(r))
  })));
}

module.exports = { startMockDvr };
