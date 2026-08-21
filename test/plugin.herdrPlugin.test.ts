import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  PLUGIN_ID,
  controlPaneArgs,
  parseHerdrContext,
  workspaceCwdFromContext,
} from '../src/plugin/herdrPlugin.js';

test('workspace context resolves the workspace root before a focused subdirectory', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentflock-plugin-context-'));
  const nested = join(root, 'packages', 'app');
  mkdirSync(nested, { recursive: true });
  try {
    const context = parseHerdrContext(JSON.stringify({
      workspace_id: 'ws_123',
      workspace_cwd: root,
      focused_pane_cwd: nested,
    }));
    assert.equal(workspaceCwdFromContext(context), root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('workspace context falls back to the worktree checkout path', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentflock-plugin-worktree-'));
  try {
    assert.equal(workspaceCwdFromContext({ worktree: { checkout_path: root } }), root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('context parsing and path validation fail closed', () => {
  assert.throws(() => parseHerdrContext(undefined), /missing/);
  assert.throws(() => parseHerdrContext('{'), /valid JSON/);
  assert.throws(() => workspaceCwdFromContext({ workspace_cwd: 'relative/path' }), /absolute path/);
  assert.throws(() => workspaceCwdFromContext({ workspace_cwd: '/path/that/does/not/exist' }), /existing directory/);
});

test('control pane invocation is an argv array bound to the active workspace', () => {
  const cwd = '/tmp/example';
  assert.deepEqual(controlPaneArgs({ workspace_id: 'ws_123' }, cwd), [
    'plugin', 'pane', 'open',
    '--plugin', PLUGIN_ID,
    '--entrypoint', 'control',
    '--placement', 'tab',
    '--cwd', cwd,
    '--workspace', 'ws_123',
    '--focus',
  ]);
});
