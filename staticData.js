// staticData.js - Secure Assistant static lists (keep next to index.js)
// Country list comes from libphonenumber-js (every country / territory with a calling code).
// Language and country NAMES come from Node's built-in Intl, so nothing is typed by hand.
'use strict';
let libphone = null;
try { libphone = require('libphonenumber-js'); } catch (e) { console.warn('libphonenumber-js not installed - using a short fallback country list. Run: npm install'); }

// ---------- LANGUAGES ----------
const LANGUAGE_CODES = [
  'en','hi','bn','te','mr','ta','ur','gu','kn','ml','pa','or','as','ne','si','sa','mai',
  'bho','doi','kok','brx','sat','mni','ks','sd',
  'ar','fa','he','tr','ps','ku','ug','yi','az','kk','ky','tg','tk','uz','mn','hy','ka',
  'zh','zh-Hant','ja','ko','vi','th','lo','km','my','id','ms','fil','jv','su','mg','sm','mi',
  'fr','es','pt','it','de','nl','ru','uk','pl','cs','sk','sl','hr','bs','sr','bg','mk',
  'ro','hu','el','sq','be','lt','lv','et','fi','sv','no','da','is','ga','gd','cy','mt','lb','ca','gl','eu',
  'sw','am','so','ha','yo','ig','zu','xh','af','sn','st','rw','ti',
  'tt','eo','la',
  'ab','aa','ak','an','av','ay','ba','bi','bm','bo','br','ce','ch','co','cv','dv','dz','ee','ff','fj','fo','fy','gn','gv','ht','ia','ik','io','iu',
  'kg','ki','kl','kr','kv','kw','lg','li','ln','lu','mh','na','nb','nn','nr','ny','oc','om','os','pi','qu','rm','rn','sc','se','sg','ss','tn','to',
  'ts','tw','ty','ve','vo','wa','wo','za'
];
const LANGUAGE_NAME_OVERRIDE = { bho: 'Bhojpuri', doi: 'Dogri', kok: 'Konkani', mai: 'Maithili', brx: 'Bodo', sat: 'Santali', mni: 'Manipuri', ks: 'Kashmiri', sa: 'Sanskrit', 'zh-Hant': 'Chinese (Traditional)' };
const RTL = new Set(['ar', 'fa', 'he', 'ur', 'ps', 'sd', 'ug', 'yi']);

function buildLanguages() {
  const en = new Intl.DisplayNames(['en'], { type: 'language' });
  const out = [];
  for (const code of LANGUAGE_CODES) {
    let name, native;
    try { name = LANGUAGE_NAME_OVERRIDE[code] || en.of(code); } catch (e) { name = LANGUAGE_NAME_OVERRIDE[code]; }
    if (!name || name === code) continue; // unsupported on this Node build
    try { native = new Intl.DisplayNames([code], { type: 'language' }).of(code); } catch (e) { native = name; }
    out.push({ code, name, nativeName: native || name, rtl: RTL.has(code) });
  }
  return out;
}
const LANGUAGES = buildLanguages();

// ---------- COUNTRIES (ISO code, name, calling code) ----------
const FALLBACK_CODES = {
  IN: '+91', US: '+1', CA: '+1', AE: '+971', SA: '+966', GB: '+44', AU: '+61', QA: '+974', KW: '+965', PK: '+92', BD: '+880',
  CN: '+86', JP: '+81', KR: '+82', FR: '+33', DE: '+49', RU: '+7', TR: '+90', IR: '+98', ZA: '+27', NG: '+234', KE: '+254',
  BR: '+55', MX: '+52', IT: '+39', ES: '+34', NL: '+31', PL: '+48', ID: '+62', MY: '+60', TH: '+66', VN: '+84', LK: '+94',
  NP: '+977', EG: '+20', SG: '+65', NZ: '+64'
};

function buildCountries() {
  const names = new Intl.DisplayNames(['en'], { type: 'region' });
  let isoList = [];
  if (libphone) { try { isoList = libphone.getCountries(); } catch (e) { isoList = []; } }
  if (!isoList.length) isoList = Object.keys(FALLBACK_CODES);
  const out = [];
  for (const iso of isoList) {
    let code = null;
    if (libphone) { try { code = '+' + libphone.getCountryCallingCode(iso); } catch (e) { code = null; } }
    code = code || FALLBACK_CODES[iso];
    if (!code) continue;
    let country;
    try { country = names.of(iso); } catch (e) { country = iso; }
    out.push({ iso, country, code });
  }
  return out.sort((a, b) => a.country.localeCompare(b.country));
}
const COUNTRY_CODES = buildCountries();

// ---------- EMERGENCY NUMBERS ----------
const EMERGENCY_BY_ISO = {};
[
  ['IN', '108', '101', '100', '112'], ['US', '911', '911', '911', '911'], ['CA', '911', '911', '911', '911'], ['AE', '998', '997', '999', '999'],
  ['SA', '997', '998', '999', '911'], ['GB', '999', '999', '999', '999'], ['AU', '000', '000', '000', '000'], ['QA', '999', '999', '999', '999'],
  ['KW', '112', '112', '112', '112'], ['PK', '115', '16', '15', '15'], ['BD', '999', '999', '999', '999'], ['CN', '120', '119', '110', '110'],
  ['JP', '119', '119', '110', '110'], ['KR', '119', '119', '112', '112'], ['FR', '15', '18', '17', '112'], ['DE', '112', '112', '110', '112'],
  ['RU', '103', '101', '102', '112'], ['TR', '112', '110', '155', '112'], ['IR', '115', '125', '110', '115'], ['ZA', '10177', '10177', '10111', '112'],
  ['NG', '112', '112', '112', '112'], ['KE', '999', '999', '999', '999'], ['BR', '192', '193', '190', '190'], ['MX', '911', '911', '911', '911'],
  ['IT', '118', '115', '112', '112'], ['ES', '112', '112', '112', '112'], ['NL', '112', '112', '112', '112'], ['PL', '999', '998', '997', '112'],
  ['ID', '118', '113', '110', '112'], ['MY', '999', '994', '999', '999'], ['TH', '1669', '199', '191', '191'], ['VN', '115', '114', '113', '113'],
  ['LK', '1990', '110', '119', '119'], ['NP', '102', '101', '100', '112'], ['EG', '123', '180', '122', '122'], ['SG', '995', '995', '999', '999'],
  ['NZ', '111', '111', '111', '111']
].forEach(([iso, medical, fire, police, general]) => { EMERGENCY_BY_ISO[iso] = { medical, fire, police, general }; });
['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'GR', 'HU', 'IE', 'LV', 'LT', 'LU', 'MT', 'PT', 'RO', 'SK', 'SI', 'SE']
  .forEach(iso => { EMERGENCY_BY_ISO[iso] = { medical: '112', fire: '112', police: '112', general: '112' }; });

const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
const CODE_TO_ISO = {};
COUNTRY_CODES.forEach(c => { if (EMERGENCY_BY_ISO[c.iso] && !['+1', '+7', '+44'].includes(c.code) && !CODE_TO_ISO[c.code]) CODE_TO_ISO[c.code] = c.iso; });

function emergencyFor(iso, callingCode) {
  let key = String(iso || '').toUpperCase();
  if (!EMERGENCY_BY_ISO[key] && callingCode && CODE_TO_ISO[callingCode]) key = CODE_TO_ISO[callingCode];
  let country = null;
  try { if (key) country = regionNames.of(key); } catch (e) { country = null; }
  if (EMERGENCY_BY_ISO[key]) return { country, ...EMERGENCY_BY_ISO[key], verified: true };
  return { country, medical: '112', fire: '112', police: '112', general: '112', verified: false };
}

// ---------- AGENTS (single agent: Abdul Wahab) ----------
const AGENTS = {
  ABDUL_WAHAB: { name: 'Abdul Wahab', role: 'AI business and security advisor', engine: 'Claude (Anthropic API)', work: 'Answers questions in the customer language, reads photos, explains footfall, sales and alert numbers' }
};

// ---------- CATEGORIES ----------
// The feature lists of every category (liveFeatures, betaFeatures, comingSoonFeatures), its status and its notice
// are worked out below from the AI tools and their status, so a category can never promise more than the tools deliver.
// The names, sub-categories and tool needs of the 13 categories live in config/category_catalog.json
// (built by tools/build_category_catalog.js; the app has the same file in assets/data). toolIds = what the category needs + what would help later.
const CATALOG = require('./config/category_catalog.json');
const CATEGORY_DISCLAIMERS = {
  7: 'This is not a certified industrial safety system. Do not use it as your only fire or worker-safety protection.',
  8: 'This is not a certified or approved system for police, prison, military or other official security use. Use it only as an extra aid.',
  10: 'This is not a medical device. Do not use it to monitor patients or in place of nurse or doctor supervision.'
};
const CATEGORIES = CATALOG.categories.map(c => ({
  id: c.id, name: c.name, place: c.place, subCategories: c.subs.slice(), needs: c.needs.slice(), later: c.later.slice(),
  toolIds: [...new Set([...c.needs, ...c.later])],
  ...(CATEGORY_DISCLAIMERS[c.id] ? { disclaimer: CATEGORY_DISCLAIMERS[c.id] } : {})
}));

// ---------- AI TOOLS ----------
// Status words: live = works today, beta = built but not fully tested on real cameras (do not rely on it), coming_soon = not available.
// Owner's rule (10 Dec 2026): every camera-based detection (4 intrusion, 5 loitering, 6 person down, 10 crowd, 11 unattended bag) stays beta.
// Photo matching (1) and the selfie attendance (22) are live.
// 17 Dec 2026 (owner): Camera Placement Advisor (17) is live: it is a normal photo question to Abdul Wahab and works today.
// Person counting (3) and vehicle counting (9) are beta until the real DVR test passes: the app sends no camera pictures to the
// server, so only the DVR bridge can feed them (docs/TOOLS_STATUS.md).
const TOOL_STATUS = {
  1: 'live', 2: 'coming_soon', 3: 'beta', 4: 'beta', 5: 'beta', 6: 'beta', 7: 'coming_soon', 8: 'coming_soon',
  9: 'beta', 10: 'beta', 11: 'beta', 12: 'coming_soon', 13: 'coming_soon', 14: 'beta', 15: 'live', 16: 'live', 17: 'live',
  18: 'beta', 19: 'beta', 20: 'live', 21: 'coming_soon', 22: 'live'
};
const AI_TOOLS = [
  { id: 1, name: 'Face Matching (Consent Based)', work: 'Match a face in a photo against people saved with their consent, such as staff or known visitors. It works on photos you send and does not watch cameras on its own. Only a numeric face code is stored, never the photo.', proof: 'Match result with a confidence score', action: 'Show the matched person name, or no match', whereUsed: 'Home, Education, Office, Shopping, Police' },
  { id: 2, name: 'Number Plate Recognition ANPR', work: 'Read vehicle number plates', proof: 'Photo with plate number', action: 'Log entry/exit time with photo', whereUsed: 'Transport, Roads, Industrial' },
  { id: 3, name: 'Person Detection and Counting', work: 'Count people seen in camera frames', proof: 'Counts per hour and day', action: 'Show in daily report', whereUsed: 'All categories' },
  { id: 4, name: 'Intrusion Detection', work: 'Alert when a person is counted on camera during the closed hours you set (no photo is stored)', proof: 'Alert with time', action: 'Push notification with time', whereUsed: 'Home, Office, Shopping, Industrial, Health, Agriculture' },
  { id: 5, name: 'Loitering Detection', work: 'Alert when a person stays in the same small area for a long time (no photo is stored). Staff who always stand in one place can cause wrong alerts, so choose a zone', proof: 'Alert with time', action: 'Push notification', whereUsed: 'Office, Shopping' },
  { id: 6, name: 'Person Down Detection (Possible Fall)', work: 'Alert when a person lies on the floor without moving for about a minute, which may be a fall (no photo is stored). It cannot tell a fall from lying down on purpose, can miss a fall the camera did not see, and is not a medical device', proof: 'Alert with time', action: 'Push notification', whereUsed: 'Home elders, Roads, Health' },
  { id: 7, name: 'Fire and Smoke Detection', work: 'Fire and smoke alert', proof: 'Photo of the event', action: 'High-priority alert', whereUsed: 'Home kitchen, Industrial, Agriculture' },
  { id: 8, name: 'Weapon Detection', work: 'Weapon in hand alert', proof: 'Photo of the event', action: 'High security alert', whereUsed: 'Police, Education, Malls' },
  { id: 9, name: 'Vehicle Detection', work: 'Count cars, bikes, buses and trucks in frames', proof: 'Counts per hour and day', action: 'Show in daily report', whereUsed: 'Transport, Roads, Industrial, Agriculture' },
  { id: 10, name: 'Crowd Detection', work: 'Alert when people counted on camera cross the limit you set', proof: 'Alert with count and time', action: 'Push notification', whereUsed: 'Education, Transport, Religious, Outdoor, Shopping' },
  { id: 11, name: 'Unattended Baggage Detection', work: 'Alert when a bag has had nobody near it for a few minutes (no photo is stored)', proof: 'Alert with time', action: 'Push notification', whereUsed: 'Transport, Education, Religious, Outdoor' },
  { id: 12, name: 'Audio Anomaly Scream Detection', work: 'Scream or breaking sound alert', proof: 'Audio clip with time', action: 'Audio alert with live location', whereUsed: 'Home, Outdoor, Roads' },
  { id: 13, name: 'Visitor Background Intelligence', work: 'Visit history of known visitors', proof: 'History with photos', action: 'Show full history on search', whereUsed: 'All categories' },
  { id: 14, name: 'Offline Revive and Rewind', work: 'Phone records while offline and uploads when internet returns', proof: 'Clip with upload time', action: 'Auto rewind when back online', whereUsed: 'All categories' },
  { id: 15, name: 'QR Generator and Scanner', work: 'Connect an old phone as a camera with a QR code', proof: 'Connect log', action: 'Connect in 2 seconds', whereUsed: 'Setup' },
  { id: 16, name: 'Camera Health Monitoring', work: 'Battery, storage, internet and offline status reported by the camera phone, with an alert if it goes silent', proof: 'Health status with last seen time', action: 'Show battery/storage/internet status', whereUsed: 'All' },
  { id: 17, name: 'Camera Placement Advisor', work: 'Send a photo of the spot to Abdul Wahab and ask for the best angle and height', proof: 'Written advice', action: 'Suggest angle and height', whereUsed: 'Setup' },
  { id: 18, name: 'Live Location and Status Share', work: 'Share camera or incident location link', proof: 'Map link', action: 'Share button', whereUsed: 'Religious, All' },
  { id: 19, name: 'Proof Capsule with Time Window', work: 'Encrypted clip stored with the time window around an event', proof: 'Capsule with server time', action: 'Show real photo with before/after', whereUsed: 'All' },
  { id: 20, name: 'Encrypted Capsule Save', work: 'Save analysed video clips encrypted', proof: 'Capsule storage', action: 'Save capsule', whereUsed: 'All' },
  { id: 21, name: 'Smart Search and Loyal Customer History', work: 'Search visitor history', proof: 'History search', action: 'Show search results', whereUsed: 'Shopping, Home, Office' },
  { id: 22, name: 'Staff Attendance (Selfie Check-in)', work: 'Staff take a selfie in the app to check in and out. People who were added with their consent are matched, and only their name and the time are saved, never the photo. It does not track movement and it is not proof of identity.', proof: 'Daily attendance report with first check-in and last check-out', action: 'Show the attendance report and who has not checked in', whereUsed: 'Office, Education' }
].map(t => ({ ...t, status: TOOL_STATUS[t.id] || 'coming_soon' }));

const LIVE_TOOL_NAMES = AI_TOOLS.filter(t => t.status === 'live').map(t => t.name);
const BETA_TOOL_NAMES = AI_TOOLS.filter(t => t.status === 'beta').map(t => t.name);
const COMING_SOON_NAMES = AI_TOOLS.filter(t => t.status === 'coming_soon').map(t => t.name);

// ---------- CATEGORY STATUS (worked out from the tools above) ----------
// status: live = 2 or more tools work today, limited = 1 tool works today, beta = nothing is fully live but beta tools exist, coming_soon = nothing yet.
// expertFeatures is kept for older screens and now lists ONLY what works today.
const GENERAL_DISCLAIMER = 'Alerts are an aid, not a guarantee. Do not rely on the app as your only security or safety measure.';
const CATEGORY_NOTICE = 'Only the features under liveFeatures work today. betaFeatures are still being tested, so do not rely on them. comingSoonFeatures are not available yet.';
for (const c of CATEGORIES) {
  const tools = c.toolIds.map(id => AI_TOOLS.find(t => t.id === id)).filter(Boolean);
  const names = status => tools.filter(t => t.status === status).map(t => t.name);
  c.liveFeatures = names('live');
  c.betaFeatures = names('beta');
  c.comingSoonFeatures = names('coming_soon');
  c.expertFeatures = c.liveFeatures;
  // badge (what the customer sees): live = every needed tool works, beta = a needed tool is still being tested, off = a needed tool is not available yet.
  const needStates = c.needs.map(id => (AI_TOOLS.find(t => t.id === id) || {}).status);
  c.badge = needStates.includes('coming_soon') ? 'off' : needStates.includes('beta') ? 'beta' : 'live';
  c.status = c.liveFeatures.length >= 2 ? 'live' : c.liveFeatures.length === 1 ? 'limited' : (c.betaFeatures.length ? 'beta' : 'coming_soon');
  c.notice = CATEGORY_NOTICE;
  c.disclaimer = c.disclaimer ? c.disclaimer + ' ' + GENERAL_DISCLAIMER : GENERAL_DISCLAIMER;
}

const CAMERA_METHODS = [
  { id: 1, type: 'qr_scan', name: 'QR Code Scan' },
  { id: 2, type: 'wifi_auto', name: 'Same WiFi Auto Detect' },
  { id: 3, type: 'ip_rtsp', name: 'IP Address / RTSP Link' },
  { id: 4, type: 'serial_password', name: 'Serial Number + Password' },
  { id: 5, type: 'tv_link', name: 'TV Link' },
  { id: 6, type: 'old_phone', name: 'Old Phone as CCTV + DVR' },
  { id: 7, type: 'own_phone', name: 'Use This Phone Directly as Camera' },
  { id: 8, type: 'upload_clip', name: 'Upload a Video Clip for Analysis' }
];

// Extra storage, price per pack in INR. A pack lasts 30 days and is bought again to renew.
// Stored with Backblaze B2 (cheapest option found). Prices will be reviewed after the real B2 bill is seen.
const STORAGE_PLANS = { 10: 39, 50: 189, 100: 379, 500: 1899 }; // GB -> INR

module.exports = { LANGUAGES, COUNTRY_CODES, AGENTS, CATEGORIES, AI_TOOLS, LIVE_TOOL_NAMES, BETA_TOOL_NAMES, COMING_SOON_NAMES, CAMERA_METHODS, emergencyFor, STORAGE_PLANS };