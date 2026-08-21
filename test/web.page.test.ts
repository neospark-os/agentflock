import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderPage } from '../src/web/page.js';

test('dashboard includes a usable first-run guide and milestone-first cadence explanation', () => {
  const html = renderPage();
  assert.match(html, /How to use AgentFlock/);
  assert.match(html, /npx agentflock doctor/);
  assert.match(html, /npx agentflock run &lt;group&gt;/);
  assert.match(html, /Milestone.*default/);
  assert.match(html, /Round/);
  assert.match(html, /Turn/);
  assert.match(html, /Recover or intervene/);
});

test('desktop-browser opening is described as opt-in on the page', () => {
  const html = renderPage();
  assert.match(html, /Desktop-browser launch is opt-in/);
  assert.match(html, /--open true/);
});
