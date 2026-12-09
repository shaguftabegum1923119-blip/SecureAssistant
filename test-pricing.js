'use strict';
// Camera plan price rule (owner's decision 5 Dec 2026): adding a camera never lowers the total.
// Checks core.js getPrice / planTotal against the SAME table the app tests use
// (../test/fixtures/plan_prices.json; a copy of the values is below if the app folder is not next to this one).
// Run: npm run test:pricing   (fake packages, no network, no keys)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const fakes = require('./test-support/fakes');
fakes.install();
const core = require('./core');

const fixture = path.join(__dirname, '..', 'test', 'fixtures', 'plan_prices.json');
const TABLE = fs.existsSync(fixture)
  ? JSON.parse(fs.readFileSync(fixture, 'utf8')).monthly
  : { 1: 99, 2: 198, 3: 255, 4: 340, 5: 420, 6: 420, 7: 490, 8: 560, 9: 600, 10: 600, 11: 660, 12: 720, 13: 780, 14: 840, 15: 900, 16: 960, 17: 1020, 18: 1080, 19: 1140, 20: 1200 };

test('monthly totals match the shared price table (same as the app)', () => {
  for (const [n, total] of Object.entries(TABLE)) {
    assert.equal(core.getPrice(Number(n), 'monthly').monthly, total, `${n} cameras`);
    assert.equal(core.getPrice(Number(n), 'monthly').payable, total);
  }
});

test('adding a camera never lowers the total (1 to 1000)', () => {
  for (let n = 1; n < 1000; n++) {
    assert.ok(core.planTotal(n + 1) >= core.planTotal(n), `${n + 1} cameras cost less than ${n}`);
  }
  assert.equal(core.planTotal(5), 420);
  assert.equal(core.planTotal(9), 600);
});

test('yearly = 11 months; per-camera price = total / cameras; tier rate kept', () => {
  const p = core.getPrice(9, 'yearly');
  assert.equal(p.yearly, 600 * 11);
  assert.equal(p.payable, 6600);
  assert.equal(p.days, 365);
  assert.equal(p.perCamera, 66.67);
  assert.equal(p.tierRate, 70);
  assert.equal(core.getPrice(5).perCamera, 84);
  assert.equal(core.getPrice(1).perCamera, 99);
});

test('bad counts are clamped to 1..1000 (no negative or huge orders)', () => {
  assert.equal(core.getPrice(0).count, 1);
  assert.equal(core.getPrice(-5).count, 1);
  assert.equal(core.getPrice('abc').count, 1);
  assert.equal(core.getPrice(5000).count, 1000);
  assert.equal(core.getPrice(5000).monthly, 60000);
});

test('the rule can be switched off in one place (revert switch exists)', () => {
  assert.equal(core.PRICE_NEVER_DROPS, true);
  const src = fs.readFileSync(path.join(__dirname, 'core.js'), 'utf8');
  assert.match(src, /const PRICE_NEVER_DROPS = true;/);
});
