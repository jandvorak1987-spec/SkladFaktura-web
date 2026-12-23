import assert from 'node:assert/strict';
import test from 'node:test';
import { nextReadWindow, readWindowLabel, readWindowStart } from './readWindow.ts';

test('okno se rozšiřuje 90 -> 365 -> celá historie', () => {
  assert.equal(nextReadWindow(90), 365);
  assert.equal(nextReadWindow(365), null);
  assert.equal(nextReadWindow(null), null);
});

test('hranice okna je půlnoc před N dny', () => {
  const now = new Date(2026, 11, 23, 20, 30, 0);
  const start90 = readWindowStart(90, now);
  assert.equal(start90?.getFullYear(), 2026);
  assert.equal(start90?.getMonth(), 8);
  assert.equal(start90?.getDate(), 24);
  assert.equal(start90?.getHours(), 0);
  assert.equal(readWindowStart(null, now), null);
});

test('popisky okna', () => {
  assert.equal(readWindowLabel(90), 'posledních 90 dní');
  assert.equal(readWindowLabel(365), 'posledních 365 dní');
  assert.equal(readWindowLabel(null), 'celá historie');
});
