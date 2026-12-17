'use strict';
// Tester plan (17 Dec 2026): an account whose email is in the TESTER_PLAN_EMAILS list gets the same access as a paid plan
// (add cameras, Wahab chat, live, storage screen) without payment, for people who test the app before launch.
// - TESTER_PLAN_EMAILS: comma separated emails, compared case-insensitive. Read ONLY from the environment (never in code or git).
// - TESTER_PLAN_UNTIL: a date (for example 2027-01-31). After the END of that day (UTC) the tester plan is off. If it is missing
//   or not a valid date, the tester plan is OFF (so a forgotten variable never gives free access for ever).
// - At most TESTER_MAX_CAMERAS (4) cameras per tester.
// - No email is ever logged or returned by this file. It must be removed before the production application (docs/OWNER_DECISIONS.md).
const TESTER_MAX_CAMERAS = 4;

function parseList(raw) {
  return new Set(String(raw || '').split(',').map(s => s.trim().toLowerCase()).filter(s => s.includes('@')));
}

// End of the last day of TESTER_PLAN_UNTIL in milliseconds, or null if there is no valid date.
function untilMs(raw) {
  const m = String(raw || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1); // start of the next day
  return Number.isFinite(t) ? t : null;
}

// Is this email a tester right now? Reads the environment on every call, so Render changes work after a restart only
// and tests can set their own values.
function isTesterEmail(email, now = Date.now(), env = process.env) {
  const e = String(email || '').trim().toLowerCase();
  if (!e) return false;
  const until = untilMs(env.TESTER_PLAN_UNTIL);
  if (until == null || now >= until) return false;
  return parseList(env.TESTER_PLAN_EMAILS).has(e);
}

// A user document counts as a tester when its saved email is in the list.
const isTesterDoc = (u, now = Date.now(), env = process.env) => !!u && isTesterEmail(u.email, now, env);

module.exports = { TESTER_MAX_CAMERAS, isTesterEmail, isTesterDoc, untilMs };
