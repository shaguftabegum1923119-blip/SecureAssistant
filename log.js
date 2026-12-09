'use strict';
// One error format for every API answer, and one log line format (JSON) without personal data.
// No Firebase, no network: tested by test-routes.js.

// Error answer: { error: "<text for people>", code: "<CODE for programs>" }.
// The app reads "error" (unchanged); "code" is new and stable.
const CODES = {
  400: 'BAD_REQUEST', 401: 'LOGIN_REQUIRED', 403: 'NOT_ALLOWED', 404: 'NOT_FOUND', 409: 'CONFLICT',
  410: 'EXPIRED', 413: 'TOO_LARGE', 429: 'TOO_MANY', 500: 'SERVER_ERROR', 502: 'UPSTREAM_BUSY', 503: 'NOT_READY'
};
const codeFor = status => CODES[status] || (status >= 500 ? 'SERVER_ERROR' : 'BAD_REQUEST');
function errorBody(status, message) {
  // 5xx texts (except 502/503, which this server writes itself) are never shown: they may hold internal details.
  const text = status >= 500 && status !== 502 && status !== 503 ? 'Internal error' : String(message || 'Error');
  return { error: text, code: codeFor(status) };
}

// Removes personal data from any text before it is logged: emails, phone numbers, long tokens/keys, IP addresses.
function redact(text) {
  return String(text == null ? '' : text)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/\+?\d[\d\s-]{7,}\d/g, '[number]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[ip]')
    .replace(/\b(?:eyJ[\w-]+\.[\w-]+\.[\w-]+|[A-Za-z0-9_\-]{32,})\b/g, '[token]')
    .slice(0, 300);
}

// One JSON line per event. Only the fields listed here are written; everything is redacted.
const ALLOWED = ['status', 'method', 'route', 'code', 'msg', 'count', 'provider', 'kind'];
function logLine(level, event, fields = {}) {
  const out = { t: new Date().toISOString(), level, event: String(event).slice(0, 60) };
  for (const k of ALLOWED) if (fields[k] !== undefined) out[k] = typeof fields[k] === 'number' ? fields[k] : redact(fields[k]);
  return JSON.stringify(out);
}
function log(level, event, fields) {
  const line = logLine(level, event, fields);
  (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(line);
  return line;
}

module.exports = { CODES, codeFor, errorBody, redact, logLine, log };
