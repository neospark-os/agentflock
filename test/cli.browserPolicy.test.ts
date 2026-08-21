import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldOpenDesktopBrowser } from '../src/cli/browserPolicy.js';

test('desktop browser opening is opt-in, never the default', () => {
  assert.equal(shouldOpenDesktopBrowser({}), false);
  assert.equal(shouldOpenDesktopBrowser({ open: 'false' }), false);
  assert.equal(shouldOpenDesktopBrowser({ 'no-open': 'true' }), false);
});

test('only --open true enables the desktop browser and --no-open remains a veto', () => {
  assert.equal(shouldOpenDesktopBrowser({ open: 'true' }), true);
  assert.equal(shouldOpenDesktopBrowser({ open: 'true', 'no-open': 'true' }), false);
});
