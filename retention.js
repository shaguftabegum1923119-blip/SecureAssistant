'use strict';
// Pure rules (no Firebase, no network) so test-retention.js can run them with fakes:
// 1) recordings are deleted 7 days after a plan ends, and only after 3 warnings were recorded as sent;
// 2) the free 5 GB is given only once per verified phone number.
const crypto = require('crypto');

const DAY_MS = 24 * 60 * 60 * 1000;
const GB_BYTES = 1024 * 1024 * 1024;
const FREE_BYTES = 5 * GB_BYTES;
const RECORDING_KEEP_DAYS = 7;
const WARNING_DAYS = [0, 3, 6]; // day the plan ends, day 3, day 6
const LATE_START_MS = DAY_MS;   // a plan that ended more than 1 day before we first look starts its 7 days "now"
const MIN_GAP_AFTER_LAST_WARNING_MS = DAY_MS; // a late 3rd warning still gives at least 1 day before deletion

// ---------- free storage ----------
// Accounts made before this rule have no freeBytes field and keep their 5 GB.
const freeBytesOf = u => (u && typeof u.freeBytes === 'number' ? u.freeBytes : FREE_BYTES);
// storageLimit 0 is a real value (no free storage), so never use "|| FREE_BYTES" on it.
const limitOf = u => (u && typeof u.storageLimit === 'number' ? u.storageLimit : freeBytesOf(u));
const percentOf = (used, limit) => (limit > 0 ? Math.round((used / limit) * 100) : (used > 0 ? 100 : 0));

// The phone number is never stored for this rule: only a keyed one-way code made from it.
function phoneKey(phone, secret) {
  if (!secret) throw new Error('phoneKey needs a server secret');
  return crypto.createHmac('sha256', String(secret)).update('free-storage:' + String(phone).trim()).digest('hex');
}

// claim = the stored claim for this phone (or null), u = the user doc, uid = the user asking.
function freeClaimDecision(claim, u, uid) {
  if (u && u.freeClaimed && freeBytesOf(u) > 0) return { grant: true, writeClaim: false, reason: 'already-has-it' };
  if (!claim) return { grant: true, writeClaim: true, reason: 'first-time' };
  if (claim.uid === uid) return { grant: true, writeClaim: false, reason: 'same-account' };
  return { grant: false, writeClaim: false, reason: 'phone-used-before' };
}

// ---------- recordings after a plan ends ----------
const planActiveAt = (u, now) => !!(u && u.isPro && (!u.planExpiry || u.planExpiry > now));

// The state kept on the user doc (field recordingRetention):
// { planExpiry, startAt, sent: { '1': ms, '2': ms, '3': ms }, failed: { '1': ms, ... }, deletedAt }
// A new planExpiry (renewed, then ended again) starts a fresh cycle.
function cycleOf(u, now) {
  const rr = u.recordingRetention;
  if (rr && rr.planExpiry === u.planExpiry) return rr;
  const startAt = now - u.planExpiry > LATE_START_MS ? now : u.planExpiry;
  return { planExpiry: u.planExpiry, startAt, sent: {}, failed: {}, deletedAt: null };
}

function deleteOnOf(rr) {
  const byDays = rr.startAt + RECORDING_KEEP_DAYS * DAY_MS;
  const last = rr.sent && rr.sent['3'];
  return last ? Math.max(byDays, last + MIN_GAP_AFTER_LAST_WARNING_MS) : byDays;
}

// What to do for one user now. Never returns 'delete' unless all 3 warnings are recorded as sent.
// Returns { action: 'none' | 'clear' | 'start' | 'warn' | 'wait' | 'delete' | 'done', warning, rr, deleteOn }
function recordingStep(u, now, hasActivePack) {
  if (!u || u.deleteRequestedAt) return { action: 'none' }; // account deletion has its own 7-day path
  if (!u.planExpiry || planActiveAt(u, now) || hasActivePack) {
    return u.recordingRetention ? { action: 'clear' } : { action: 'none' }; // renewed (or never paid): cancel completely
  }
  const rr = cycleOf(u, now);
  if (rr.deletedAt) return { action: 'done', rr };
  const sent = rr.sent || {};
  for (let i = 0; i < WARNING_DAYS.length; i++) {
    const n = i + 1;
    if (sent[String(n)]) continue;
    const dueAt = rr.startAt + WARNING_DAYS[i] * DAY_MS;
    if (now >= dueAt) return { action: 'warn', warning: n, rr, deleteOn: deleteOnOf(rr) };
    return { action: rr === u.recordingRetention ? 'wait' : 'start', rr, deleteOn: deleteOnOf(rr) };
  }
  const deleteOn = deleteOnOf(rr);
  if (now >= deleteOn) return { action: 'delete', rr, deleteOn };
  return { action: 'wait', rr, deleteOn };
}

const WARNING_TEXT = (n, deleteOn) => {
  const date = new Date(deleteOn).toISOString().slice(0, 10);
  return `Warning ${n} of 3: your plan has ended. Your recordings will be deleted on ${date}. Renew before then to keep them, or download them first.`;
};

// Runs the step for one user and does the work through the given helpers:
// deps = { now, hasActivePack, sendWarning(uid, n, text, deleteOn) -> true/false, deleteRecordings(uid) -> { files, bytes },
//          saveState(uid, patch), deleteLive }
// A warning counts as sent only when sendWarning returns true. If it throws or returns false the failure time is
// saved and the next run tries again; deletion stays blocked. With deleteLive false nothing is deleted ('would-delete').
async function processUser(uid, u, deps) {
  const step = recordingStep(u, deps.now, deps.hasActivePack);
  switch (step.action) {
    case 'none': case 'done': return { result: step.action };
    case 'clear':
      await deps.saveState(uid, { recordingRetention: null, recordingsDeleteOn: null });
      return { result: 'cleared' };
    case 'start': case 'wait':
      if (step.action === 'start' || u.recordingsDeleteOn !== step.deleteOn) {
        await deps.saveState(uid, { recordingRetention: step.rr, recordingsDeleteOn: step.deleteOn });
      }
      return { result: 'waiting', deleteOn: step.deleteOn };
    case 'warn': {
      let ok = false;
      try { ok = (await deps.sendWarning(uid, step.warning, WARNING_TEXT(step.warning, step.deleteOn), step.deleteOn)) === true; }
      catch (e) { ok = false; }
      const key = String(step.warning);
      const rr = { ...step.rr, sent: { ...(step.rr.sent || {}) }, failed: { ...(step.rr.failed || {}) } };
      if (ok) { rr.sent[key] = deps.now; delete rr.failed[key]; } else rr.failed[key] = deps.now;
      const deleteOn = deleteOnOf(rr);
      await deps.saveState(uid, { recordingRetention: rr, recordingsDeleteOn: deleteOn });
      return { result: ok ? 'warned' : 'warning-failed', warning: step.warning, deleteOn };
    }
    case 'delete': {
      const sent = step.rr.sent || {};
      if (!(sent['1'] && sent['2'] && sent['3'])) return { result: 'waiting' }; // second guard, never delete without 3 warnings
      if (!deps.deleteLive) return { result: 'would-delete', deleteOn: step.deleteOn };
      const r = await deps.deleteRecordings(uid, u);
      await deps.saveState(uid, { recordingRetention: { ...step.rr, deletedAt: deps.now }, recordingsDeleteOn: null });
      return { result: 'deleted', files: r.files, bytes: r.bytes };
    }
    default: return { result: 'none' };
  }
}

// ---------- what may be deleted (owner plan, 8 Dec 2026) ----------
// The free 5 GB is a standing allowance (given once for each verified phone number), not a monthly gift. A customer's
// recordings are never deleted while all their stored data is inside their allowance. The allowance that is valid for the
// customer is: the free bytes of the account (freeBytesOf) plus every storage pack that is still active. Only the data
// ABOVE the allowance is deleted, oldest recordings first. Vault files (the free storage) are never deleted here; they
// count towards the allowance.
// usedBytes = all stored bytes of the customer; recordings = [{ id, col, size, created, path }].
function planRecordingDeletion({ usedBytes, allowanceBytes, recordings }) {
  const excess = Math.max(0, (usedBytes || 0) - (allowanceBytes || 0));
  if (excess <= 0) return { excessBytes: 0, toDelete: [], freedBytes: 0 };
  const oldestFirst = [...(recordings || [])].sort((a, b) => (a.created || 0) - (b.created || 0));
  const toDelete = [];
  let freed = 0;
  for (const r of oldestFirst) {
    if (freed >= excess) break;
    toDelete.push(r);
    freed += r.size || 0;
  }
  return { excessBytes: excess, toDelete, freedBytes: freed };
}

// ---------- account deletion (separate rule: everything erased within 7 days of the request) ----------
const ACCOUNT_DELETE_DAYS = 7;
function deletionCheck(askedAt, now) {
  const age = now - (askedAt || 0);
  return {
    tooNew: age < 10 * 60 * 1000,               // the request itself erases at once; the job only retries
    late: age > (ACCOUNT_DELETE_DAYS - 1) * DAY_MS, // owner is warned one day before the promise breaks
    overdue: age > ACCOUNT_DELETE_DAYS * DAY_MS
  };
}

module.exports = {
  ACCOUNT_DELETE_DAYS, deletionCheck,
  DAY_MS, FREE_BYTES, RECORDING_KEEP_DAYS, WARNING_DAYS, MIN_GAP_AFTER_LAST_WARNING_MS,
  freeBytesOf, limitOf, percentOf, phoneKey, freeClaimDecision,
  recordingStep, processUser, deleteOnOf, WARNING_TEXT, planRecordingDeletion
};
