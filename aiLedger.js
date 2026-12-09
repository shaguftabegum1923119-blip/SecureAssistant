'use strict';
// Usage ledger. One row per AI call (no question text, ever) plus daily and monthly totals per user and for the whole app.
// db and FV (FieldValue) come from core.js, so tests can pass fakes.
const { weekKey } = require('./aiGuard');

function makeLedger({ db, FV, now = () => Date.now() }) {
  const dayOf = ts => new Date(ts).toISOString().slice(0, 10);
  const ids = (uid, ts) => {
    const d = dayOf(ts), m = d.slice(0, 7);
    return { uDay: `u_${uid}_d_${d}`, uWeek: `u_${uid}_w_${weekKey(ts)}`, uMonth: `u_${uid}_m_${m}`, gDay: `g_d_${d}`, gMonth: `g_m_${m}` };
  };

  // entry: { uid, planId, model, inputTokens, outputTokens, searchCount, costUsd, reason, escalated, countsAsQuestion }
  async function record(entry) {
    const ts = now();
    const row = {
      ts, uid: entry.uid, planId: entry.planId || 'none', model: entry.model,
      inputTokens: entry.inputTokens || 0, outputTokens: entry.outputTokens || 0, searchCount: entry.searchCount || 0,
      costUsd: entry.costUsd || 0, reason: entry.reason || 'normal', escalated: !!entry.escalated
    };
    await db.collection('ai_ledger').add(row);
    const inc = {
      calls: FV.increment(1), costUsd: FV.increment(row.costUsd), inputTokens: FV.increment(row.inputTokens),
      outputTokens: FV.increment(row.outputTokens), searchCount: FV.increment(row.searchCount),
      sonnetCalls: FV.increment(row.model === 'sonnet' ? 1 : 0), questions: FV.increment(entry.countsAsQuestion === false ? 0 : 1),
      updated: ts
    };
    const id = ids(entry.uid, ts);
    await Promise.all([
      db.collection('ai_totals').doc(id.uDay).set({ scope: 'user', uid: entry.uid, ...inc }, { merge: true }),
      db.collection('ai_totals').doc(id.uWeek).set({ scope: 'user', uid: entry.uid, ...inc }, { merge: true }),
      db.collection('ai_totals').doc(id.uMonth).set({ scope: 'user', uid: entry.uid, ...inc }, { merge: true }),
      db.collection('ai_totals').doc(id.gDay).set({ scope: 'global', ...inc }, { merge: true }),
      db.collection('ai_totals').doc(id.gMonth).set({ scope: 'global', ...inc }, { merge: true })
    ]);
    return row;
  }

  const zero = { calls: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, searchCount: 0, sonnetCalls: 0, questions: 0 };
  async function read(docId) {
    const s = await db.collection('ai_totals').doc(docId).get();
    return s.exists ? { ...zero, ...s.data() } : { ...zero };
  }
  async function totals(uid) {
    const id = ids(uid, now());
    const [userDay, userWeek, userMonth, globalDay, globalMonth] = await Promise.all([read(id.uDay), read(id.uWeek), read(id.uMonth), read(id.gDay), read(id.gMonth)]);
    return { userDay, userWeek, userMonth, globalDay, globalMonth };
  }
  return { record, totals, ids };
}
module.exports = { makeLedger };
