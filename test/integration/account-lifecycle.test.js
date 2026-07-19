import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, '..', '..');
const CONFIG_URL = pathToFileURL(join(PROJECT_ROOT, 'lib', 'config.js')).href;
const SANDBOX_ROOT = process.env.CN_TEST_SANDBOX_ROOT || tmpdir();

/**
 * Integration test: account lifecycle using the real lib/config.js functions.
 *
 * Hermetic by construction: lib/config.js resolves CONFIG_DIR from homedir()
 * at module load, so every operation runs in a SUBPROCESS whose HOME points
 * at a mkdtemp sandbox (os.homedir() honors $HOME on POSIX). Nothing here
 * ever reads or writes the real ~/.claude-nonstop registry — a crash
 * mid-test strands files only in the disposable sandbox.
 */

let sandboxHome;

/**
 * Run `expression` inside a sandboxed-HOME subprocess with lib/config.js
 * bound as `cfg`. Returns { ok, value } on success or { ok: false, error }
 * with the thrown message on failure.
 */
function configOp(expression) {
  const script = `
    const cfg = await import(${JSON.stringify(CONFIG_URL)});
    try {
      const value = (${expression});
      process.stdout.write('__RESULT__' + JSON.stringify({ ok: true, value: value === undefined ? null : value }));
    } catch (err) {
      process.stdout.write('__RESULT__' + JSON.stringify({ ok: false, error: String(err && err.message || err) }));
    }
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, HOME: sandboxHome, USERPROFILE: sandboxHome },
    encoding: 'utf-8',
    timeout: 30000,
  });
  assert.equal(res.status, 0, `config subprocess crashed: ${res.stderr}`);
  const marker = res.stdout.lastIndexOf('__RESULT__');
  assert.notEqual(marker, -1, `no result marker in subprocess output: ${res.stdout} ${res.stderr}`);
  return JSON.parse(res.stdout.slice(marker + '__RESULT__'.length));
}

function addAccount(name) {
  return configOp(`cfg.addAccount(${JSON.stringify(name)})`);
}

function removeAccount(name) {
  return configOp(`cfg.removeAccount(${JSON.stringify(name)})`);
}

function loadConfig() {
  const res = configOp('cfg.loadConfig()');
  assert.ok(res.ok, `loadConfig failed: ${res.error}`);
  return res.value;
}

describe('account lifecycle (real config.js, sandboxed HOME)', () => {
  const createdAccounts = [];

  before(() => {
    sandboxHome = mkdtempSync(join(SANDBOX_ROOT, 'cn-lifecycle-'));
  });

  after(() => {
    rmSync(sandboxHome, { recursive: true, force: true });
  });

  function addTestAccount(name) {
    const res = addAccount(name);
    assert.ok(res.ok, `addAccount(${name}) failed: ${res.error}`);
    createdAccounts.push(name);
    return res.value; // configDir inside the sandbox
  }

  afterEach(() => {
    // Clean up all accounts created during the test (sandbox-only)
    while (createdAccounts.length > 0) {
      removeAccount(createdAccounts.pop()); // ignore already-removed
    }
  });

  it('add → list → remove lifecycle', () => {
    const name1 = `test-lc1-${Date.now()}`;
    const name2 = `test-lc2-${Date.now()}`;

    const dir1 = addTestAccount(name1);
    const dir2 = addTestAccount(name2);

    assert.ok(dir1.startsWith(sandboxHome), 'Profile dir must live inside the sandbox');
    assert.ok(existsSync(dir1), 'First profile directory should exist');
    assert.ok(existsSync(dir2), 'Second profile directory should exist');

    // Both appear in config
    const config = loadConfig();
    assert.ok(config.accounts.some(a => a.name === name1));
    assert.ok(config.accounts.some(a => a.name === name2));

    // Remove one
    const removed = removeAccount(name2);
    assert.ok(removed.ok, `removeAccount failed: ${removed.error}`);
    createdAccounts.pop(); // Already removed, don't double-remove in afterEach

    const after_ = loadConfig();
    assert.ok(after_.accounts.some(a => a.name === name1), 'First should still exist');
    assert.ok(!after_.accounts.some(a => a.name === name2), 'Second should be removed');
  });

  it('rejects duplicate account names', () => {
    const name = `test-dup-${Date.now()}`;
    addTestAccount(name);
    const dup = addAccount(name);
    assert.equal(dup.ok, false);
    assert.match(dup.error, /already exists/);
  });

  it('rejects removing nonexistent account', () => {
    const res = removeAccount(`ghost-${Date.now()}`);
    assert.equal(res.ok, false);
    assert.match(res.error, /not found/);
  });

  it('prevents removing the default account', () => {
    // Materialize a sandbox ~/.claude so ensureDefaultAccount registers it —
    // deterministic here, unlike the old machine-dependent early return.
    mkdirSync(join(sandboxHome, '.claude'), { recursive: true });
    const ensured = configOp('(cfg.ensureDefaultAccount(), cfg.loadConfig())');
    assert.ok(ensured.ok, `ensureDefaultAccount failed: ${ensured.error}`);
    const defaultAcct = ensured.value.accounts.find(a => a.name === 'default');
    assert.ok(defaultAcct, 'default account should be auto-registered in the sandbox');

    const res = removeAccount(defaultAcct.name);
    assert.equal(res.ok, false);
    assert.match(res.error, /Cannot remove/);
  });

  it('config survives add → remove → add cycle', () => {
    const name = `test-cycle-${Date.now()}`;

    addTestAccount(name);
    removeAccount(name);
    createdAccounts.pop(); // already removed above — keep afterEach from double-removing

    // Should succeed since it was removed
    addTestAccount(name);
    const config = loadConfig();
    assert.ok(config.accounts.some(a => a.name === name));
  });

  it('validates account names through addAccount', () => {
    const bad = addAccount('../bad');
    assert.equal(bad.ok, false);
    assert.match(bad.error, /letters, numbers/);

    const empty = addAccount('');
    assert.equal(empty.ok, false);
    assert.match(empty.error, /required/);

    const spaces = addAccount('has spaces');
    assert.equal(spaces.ok, false);
    assert.match(spaces.error, /letters, numbers/);
  });
});
