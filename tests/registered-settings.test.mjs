import test from 'node:test';
import assert from 'node:assert/strict';
import { defaults, validateSettings } from '../src/settings.mjs';

test('checkRegisteredPrices defaults off and survives unrelated updates', () => {
  assert.equal(defaults.checkRegisteredPrices, false);
  assert.equal(validateSettings({ sourceKey: 'goldbox' }, { sourceKey: 'returns' }).checkRegisteredPrices, false);
  assert.equal(validateSettings({}, { ...defaults }).checkRegisteredPrices, false);
});
test('checkRegisteredPrices only turns on for literal true', () => {
  assert.equal(validateSettings({ checkRegisteredPrices: true }).checkRegisteredPrices, true);
  for (const v of ['true', 1, null, undefined]) assert.equal(validateSettings({ checkRegisteredPrices: v }).checkRegisteredPrices, false);
  assert.equal(validateSettings({ pauseMs: 3000 }, { ...defaults, checkRegisteredPrices: true }).checkRegisteredPrices, true);
});
