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
  : { 1: 99, 2: 198, 3: 255, 4: 340, 5: 425, 6: 420, 7: 490, 8: 560, 9: 630, 10: 600, 11: 660, 12: 720, 13: 780, 14: 840, 15: 900, 16: 960, 17: 1020, 18: 1080, 19: 1140, 20: 1200 };

test('monthly totals match the shared price table (same as the app)', () => {
  for (const [n, total] of Object.entries(TABLE)) {
    assert.equal(core.getPrice(Number(n), 'monthly').monthly, total, `${n} cameras`);
    assert.equal(core.getPrice(Number(n), 'monthly').payable, total);
  }
});

test('the total is cameras x the tier rate; it can go down at a tier (owner decision 17 Dec 2026)', () => {
  for (let n = 1; n <= 1000; n++) assert.equal(core.planTotal(n), n * core.calcRate(n), `${n} cameras`);
  assert.equal(core.planTotal(5), 425);
  assert.equal(core.planTotal(6), 420);
  assert.ok(core.planTotal(6) < core.planTotal(5), 'intentional: 6 cameras cost less than 5');
  assert.equal(core.planTotal(9), 630);
  assert.equal(core.planTotal(10), 600);
  assert.equal(core.getPrice(5, 'monthly').payable, 425);
  assert.equal(core.getPrice(6, 'monthly').payable, 420);
  assert.equal(core.getPrice(5, 'yearly').payable, 425 * 11);
  assert.equal(core.getPrice(6, 'yearly').payable, 420 * 11);
});

test('yearly = 11 months; per-camera price = total / cameras; tier rate kept', () => {
  const p = core.getPrice(9, 'yearly');
  assert.equal(p.yearly, 630 * 11);
  assert.equal(p.payable, 6930);
  assert.equal(p.days, 365);
  assert.equal(p.perCamera, 70);
  assert.equal(p.tierRate, 70);
  assert.equal(core.getPrice(5).perCamera, 85);
  assert.equal(core.getPrice(1).perCamera, 99);
});

test('bad counts are clamped to 1..1000 (no negative or huge orders)', () => {
  assert.equal(core.getPrice(0).count, 1);
  assert.equal(core.getPrice(-5).count, 1);
  assert.equal(core.getPrice('abc').count, 1);
  assert.equal(core.getPrice(5000).count, 1000);
  assert.equal(core.getPrice(5000).monthly, 60000);
});

test('the old never-lowers rule is OFF (owner decision 17 Dec 2026); the revert switch still exists in one place', () => {
  assert.equal(core.PRICE_NEVER_DROPS, false);
  const src = fs.readFileSync(path.join(__dirname, 'core.js'), 'utf8');
  assert.match(src, /const PRICE_NEVER_DROPS = false;/);
});
