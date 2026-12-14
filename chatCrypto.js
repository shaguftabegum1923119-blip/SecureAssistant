'use strict';
// Chat messages are stored encrypted in the database (field level, AES-256-GCM). The key is made from the server secret
// that is already used for files (the setting VAULT_MASTER_SECRET, read by name only) and the customer's id, with its own
// label, so a chat key is never the same as a file key. Never change that secret: old messages could not be read again.
// A stored message starts with "enc1:". A message without it is old plain text and is still read (until it is migrated).
const crypto = require('crypto');

const PREFIX = 'enc1:';

function makeChatCrypto(secret) {
  const key = uid => crypto.createHash('sha256').update(`${secret}:chat:${uid}`).digest();
  const isSealed = v => typeof v === 'string' && v.startsWith(PREFIX);
  function seal(text, uid) {
    if (text == null) return text;
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key(uid), iv);
    const enc = Buffer.concat([c.update(Buffer.from(String(text), 'utf8')), c.final()]);
    return PREFIX + Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
  }
  function open(value, uid) {
    if (!isSealed(value)) return value; // old plain text, or not a text
    try {
      const buf = Buffer.from(value.slice(PREFIX.length), 'base64');
      const d = crypto.createDecipheriv('aes-256-gcm', key(uid), buf.subarray(0, 12));
      d.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
    } catch (e) {
      return '[This message could not be read]';
    }
  }
  // Returns a copy of a chat document with its message opened (and its Devanagari reading text, for Roman Hindi).
  const openDoc = (doc, uid) => {
    const out = doc && isSealed(doc.message) ? { ...doc, message: open(doc.message, uid) } : doc;
    return out && isSealed(out.speak) ? { ...out, speak: open(out.speak, uid) } : out;
  };

  // Moves old plain-text messages to encrypted ones. dryRun (the default) only counts. Safe to run again: sealed
  // messages are skipped. collections = names to migrate.
  async function migrate({ db, dryRun = true, collections = ['chats', 'support_chats'], batchSize = 400 }) {
    const report = {};
    for (const name of collections) {
      const r = { scanned: 0, plain: 0, sealed: 0, migrated: 0, skippedNoOwner: 0 };
      const snap = await db.collection(name).get();
      for (const d of snap.docs) {
        r.scanned++;
        const data = d.data() || {};
        if (typeof data.message !== 'string' || data.message === '') continue;
        if (isSealed(data.message)) { r.sealed++; continue; }
        r.plain++;
        if (!data.uid) { r.skippedNoOwner++; continue; }
        if (!dryRun) {
          await db.collection(name).doc(d.id).set({ message: seal(data.message, data.uid) }, { merge: true });
          r.migrated++;
        }
      }
      report[name] = r;
    }
    return { dryRun, report };
  }
  return { seal, open, openDoc, isSealed, migrate };
}

module.exports = { makeChatCrypto, PREFIX };
