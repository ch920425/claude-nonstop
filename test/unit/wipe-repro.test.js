/**
 * Forensics wipe-reproduction scenarios.
 *
 * These tests reproduce, against sandbox HOME directories (never the real
 * HOME), the historical failure modes where claude-nonstop destroyed settings
 * files, and pin the redesigned behavior:
 *
 *  (a) "home-b": a canonical-style settings.json with trailing garbage used to
 *      be treated as empty and wholesale-rewritten to
 *      {skipDangerousModePermissionPrompt:true}, wiping permissions /
 *      enabledPlugins / ~/.agents hooks. Now: hard error, zero writes.
 *  (b) "home-a": a profile settings.json symlinked to the shared canonical
 *      file used to be replaced (link destroyed / canonical clobbered). Now:
 *      refused by default ("symlinked to canonical; skipped"), and with
 *      --write-canonical the write lands at the realpath so the link survives.
 *  (c) "home-c": consolidate used a shallow top-level spread that clobbered
 *      nested keys, and treated corrupt targets as empty. Now: deep merge that
 *      preserves foreign keys, and corrupt targets abort.
 *
 * The CLI is exercised as a subprocess with HOME overridden into a sandbox
 * directory — exactly like the forensics sandbox. Set CN_TEST_SANDBOX_ROOT to
 * relocate the sandboxes (defaults to os.tmpdir()).
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { consolidateAccounts } from '../../lib/consolidate.js';
import { loadStrict } from '../../lib/settings-io.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, '..', '..');
const BIN = join(PROJECT_ROOT, 'bin', 'claude-nonstop.js');
const SANDBOX_ROOT = process.env.CN_TEST_SANDBOX_ROOT || tmpdir();

/** Canonical-style settings with sentinel protected keys. */
const canonicalSettings = () => ({
  permissions: {
    defaultMode: 'bypassPermissions',
    allow: ['Bash(ls:*)', 'Bash(gh:*)', 'mcp__korotovsky_slack'],
  },
  enabledPlugins: { 'omo@omo-marketplace': true },
  hooks: {
    PreToolUse: [
      { matcher: 'Bash', hooks: [{ type: 'command', command: 'bash ~/.agents/hooks/linear-scope-guard.sh' }] },
      { matcher: '', hooks: [] }, // empty placeholder — must survive
    ],
    UserPromptSubmit: [
      { matcher: '', hooks: [{ type: 'command', command: 'bash /Users/someone/.agents/hooks/skill-pass-enforce.sh' }] },
    ],
    Stop: [
      // Foreign hook that merely shares the hook-notify.cjs basename.
      { matcher: '', hooks: [{ type: 'command', command: 'node /some/other/tool/hook-notify.cjs done' }] },
    ],
  },
  env: { FOO: 'bar' },
  statusLine: { type: 'command', command: 'echo hi' },
  model: 'opus',
});

function runCli(home, args) {
  const res = spawnSync(process.execPath, [BIN, ...args], {
    env: { ...process.env, HOME: home },
    encoding: 'utf8',
    timeout: 30000,
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function listTmpStrays(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.tmp'));
}

describe('wipe reproduction — settings safety redesign', () => {
  let home;

  beforeEach(() => {
    home = mkdtempSync(join(SANDBOX_ROOT, 'cn-wipe-'));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('(a) home-b: corrupt canonical-style settings -> hooks install hard-errors, zero writes', () => {
    const claudeDir = join(home, '.claude');
    mkdirSync(claudeDir, { recursive: true });
    const settingsPath = join(claudeDir, 'settings.json');
    const corrupt = JSON.stringify(canonicalSettings(), null, 2) + '\n}garbage{{{';
    writeFileSync(settingsPath, corrupt);
    const mtimeBefore = statSync(settingsPath).mtimeMs;

    const res = runCli(home, ['hooks', 'install']);

    assert.equal(res.status, 1, `install must fail (stdout: ${res.stdout} stderr: ${res.stderr})`);
    assert.ok(res.stderr.includes(settingsPath), 'error names the settings file');
    assert.match(res.stderr, /position \d+/, 'error names the parse position');
    assert.match(res.stderr, /[Nn]othing was written/, 'actionable message');

    // File bytes unchanged — the wipe (treat-as-empty + wholesale rewrite
    // to {skipDangerousModePermissionPrompt:true}) must be dead.
    assert.equal(readFileSync(settingsPath, 'utf8'), corrupt, 'file bytes unchanged');
    assert.equal(statSync(settingsPath).mtimeMs, mtimeBefore, 'mtime unchanged');
    assert.ok(!res.stdout.includes('skipDangerousModePermissionPrompt'));
    assert.ok(!readFileSync(settingsPath, 'utf8').includes('skipDangerousModePermissionPrompt'));

    // No write occurred at all: no backup dir, no temp strays.
    assert.ok(!existsSync(join(claudeDir, 'settings.backups')), 'no backup — no write happened');
    assert.deepEqual(listTmpStrays(claudeDir), [], 'no .tmp strays');
  });

  it('(a2) valid canonical-style settings: install preserves every foreign key, is idempotent', () => {
    const claudeDir = join(home, '.claude');
    mkdirSync(claudeDir, { recursive: true });
    const settingsPath = join(claudeDir, 'settings.json');
    writeFileSync(settingsPath, JSON.stringify(canonicalSettings(), null, 2) + '\n');

    const res = runCli(home, ['hooks', 'install']);
    assert.equal(res.status, 0, `install should succeed: ${res.stderr}`);

    const after = JSON.parse(readFileSync(settingsPath, 'utf8'));
    const sentinel = canonicalSettings();
    assert.deepEqual(after.permissions, sentinel.permissions, 'permissions byte-identical');
    assert.deepEqual(after.enabledPlugins, sentinel.enabledPlugins, 'enabledPlugins preserved');
    assert.deepEqual(after.env, sentinel.env);
    assert.deepEqual(after.statusLine, sentinel.statusLine);
    assert.equal(after.model, sentinel.model);
    // ~/.agents hooks + empty placeholder + foreign basename-twin all survive.
    assert.deepEqual(after.hooks.PreToolUse[0], sentinel.hooks.PreToolUse[0], '~/.agents guard hook preserved');
    assert.ok(
      after.hooks.PreToolUse.some((m) => Array.isArray(m.hooks) && m.hooks.length === 0),
      'empty-hooks placeholder matcher survives'
    );
    assert.deepEqual(after.hooks.UserPromptSubmit, sentinel.hooks.UserPromptSubmit);
    assert.ok(
      after.hooks.Stop.some((m) => m.hooks?.[0]?.command?.includes('/some/other/tool/hook-notify.cjs')),
      'foreign hook with hook-notify.cjs substring at another path NOT deleted'
    );
    // Our hooks were added.
    assert.ok(
      after.hooks.Stop.some((m) => m.hooks?.[0]?.command?.includes(join(PROJECT_ROOT, 'remote', 'hook-notify.cjs'))),
      'nonstop Stop hook installed'
    );
    assert.ok(after.hooks.SessionStart && after.hooks.PostToolUse, 'other hook types installed');

    // Backup was taken before the write.
    const backups = readdirSync(join(claudeDir, 'settings.backups'));
    assert.equal(backups.length, 1);
    assert.match(backups[0], /^settings-.+-hooks-install\.json$/);

    // Second run is a deep-equal no-op: no new write, no new backup.
    const mtime1 = statSync(settingsPath).mtimeMs;
    const res2 = runCli(home, ['hooks', 'install']);
    assert.equal(res2.status, 0);
    assert.match(res2.stdout, /no-op/);
    assert.equal(statSync(settingsPath).mtimeMs, mtime1, 'idempotent rerun leaves mtime unchanged');
    assert.equal(readdirSync(join(claudeDir, 'settings.backups')).length, 1, 'no backup for a no-op');
  });

  it('(b) home-a: symlinked profile settings survive install; canonical untouched without --write-canonical', () => {
    // No <home>/.claude — the only account is a profile whose settings.json is
    // symlinked to a shared canonical file elsewhere.
    const nonstopDir = join(home, '.claude-nonstop');
    const profileDir = join(nonstopDir, 'profiles', 'work');
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(
      join(nonstopDir, 'config.json'),
      JSON.stringify({ accounts: [{ name: 'work', configDir: profileDir, priority: 1 }] }, null, 2) + '\n'
    );

    const canonicalDir = join(home, 'shared');
    mkdirSync(canonicalDir, { recursive: true });
    const canonicalPath = join(canonicalDir, 'settings.json');
    const canonicalRaw = JSON.stringify(canonicalSettings(), null, 2) + '\n';
    writeFileSync(canonicalPath, canonicalRaw);

    const linkPath = join(profileDir, 'settings.json');
    symlinkSync(canonicalPath, linkPath);

    // Default: refused, link intact, canonical byte-identical.
    const res = runCli(home, ['hooks', 'install']);
    assert.equal(res.status, 0, `skip is not a failure: ${res.stderr}`);
    assert.match(res.stdout, /symlinked to canonical; skipped/);
    assert.ok(lstatSync(linkPath).isSymbolicLink(), 'profile settings is STILL a symlink');
    assert.equal(readFileSync(canonicalPath, 'utf8'), canonicalRaw, 'canonical target untouched');
    assert.ok(!existsSync(join(profileDir, 'settings.backups')), 'no write -> no backup');

    // --write-canonical: writes at the realpath target, link survives,
    // protected keys survive, backup taken in the profile configDir.
    const res2 = runCli(home, ['hooks', 'install', '--write-canonical']);
    assert.equal(res2.status, 0, res2.stderr);
    assert.ok(lstatSync(linkPath).isSymbolicLink(), 'link survives the canonical write');
    const after = JSON.parse(readFileSync(canonicalPath, 'utf8'));
    assert.deepEqual(after.permissions, canonicalSettings().permissions, 'permissions preserved');
    assert.deepEqual(after.enabledPlugins, canonicalSettings().enabledPlugins);
    assert.ok(after.hooks.SessionStart, 'nonstop hooks installed through the link');
    assert.equal(readdirSync(join(profileDir, 'settings.backups')).length, 1, 'backup in profile configDir');
  });

  it('(c) home-c: consolidate deep-merges (preserves defaultMode/allow/hooks) and aborts on corrupt targets', () => {
    const srcDir = join(home, 'src-profile');
    const tgtDir = join(home, 'tgt-profile');
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(tgtDir, { recursive: true });

    // Source and target share identical protected keys; source adds env.
    const shared = canonicalSettings();
    writeFileSync(join(srcDir, 'settings.json'), JSON.stringify({ ...shared, env: { FOO: 'bar', EXTRA: '1' } }, null, 2));
    writeFileSync(join(tgtDir, 'settings.json'), JSON.stringify(shared, null, 2));

    const accounts = [
      { name: 'src', configDir: srcDir },
      { name: 'tgt', configDir: tgtDir },
    ];
    const res = consolidateAccounts({ from: 'src', accounts, components: ['settings'] });
    const rep = res.reports.find((r) => r.account === 'tgt');
    assert.match(rep.components.settings.action, /merged settings keys/);

    const after = JSON.parse(readFileSync(join(tgtDir, 'settings.json'), 'utf8'));
    assert.equal(after.permissions.defaultMode, 'bypassPermissions', 'defaultMode preserved');
    assert.deepEqual(after.permissions.allow, shared.permissions.allow, 'allow entries preserved');
    assert.deepEqual(after.hooks.PreToolUse, shared.hooks.PreToolUse, 'hooks preserved');
    assert.deepEqual(after.env, { FOO: 'bar', EXTRA: '1' }, 'source env merged in');
    assert.deepEqual(after.statusLine, shared.statusLine, 'target-only formatting keys kept');

    // Corrupt target: abort, never treat-as-empty.
    const corruptDir = join(home, 'corrupt-profile');
    mkdirSync(corruptDir, { recursive: true });
    const corruptRaw = '{"permissions": {"defaultMode": "bypassPermissions"}!!corrupt';
    writeFileSync(join(corruptDir, 'settings.json'), corruptRaw);
    const res2 = consolidateAccounts({
      from: 'src',
      accounts: [...accounts, { name: 'corrupt', configDir: corruptDir }],
      only: ['corrupt'],
      components: ['settings'],
    });
    const rep2 = res2.reports.find((r) => r.account === 'corrupt');
    assert.match(rep2.components.settings.action, /ABORTED/);
    assert.equal(rep2.components.settings.error, true);
    assert.equal(readFileSync(join(corruptDir, 'settings.json'), 'utf8'), corruptRaw, 'corrupt target byte-unchanged');
    assert.ok(!existsSync(join(corruptDir, 'settings.backups')), 'no write -> no backup');
  });

  it('(c2) consolidate applyMcp: corrupt target .claude.json aborts instead of treat-as-empty', () => {
    const srcDir = join(home, 'src-profile');
    const tgtDir = join(home, 'tgt-profile');
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(tgtDir, { recursive: true });
    writeFileSync(join(srcDir, '.claude.json'), JSON.stringify({ mcpServers: { exa: { type: 'http', url: 'https://x' } } }));
    const corruptRaw = '{"oauthAccount": {"emailAddress": "t@example.com"}, "mcpServers": {broken';
    writeFileSync(join(tgtDir, '.claude.json'), corruptRaw);

    const res = consolidateAccounts({
      from: 'src',
      accounts: [
        { name: 'src', configDir: srcDir },
        { name: 'tgt', configDir: tgtDir },
      ],
      components: ['mcp'],
    });
    const rep = res.reports.find((r) => r.account === 'tgt');
    assert.match(rep.components.mcp.action, /ABORTED/);
    assert.equal(readFileSync(join(tgtDir, '.claude.json'), 'utf8'), corruptRaw, 'corrupt .claude.json byte-unchanged');
  });

  it('(h) corrupt config.json: CLI aborts at startup, registry never rewritten', () => {
    const nonstopDir = join(home, '.claude-nonstop');
    mkdirSync(join(nonstopDir, 'profiles'), { recursive: true });
    const configPath = join(nonstopDir, 'config.json');
    const corrupt = '{"accounts": [{"name": "default"!!!corrupt';
    writeFileSync(configPath, corrupt);
    // A .claude dir exists — the old code would have "recovered" to
    // {accounts: []} and then rewritten the registry with only default.
    mkdirSync(join(home, '.claude'), { recursive: true });

    const res = runCli(home, ['list']);
    assert.equal(res.status, 1, `must abort at startup: ${res.stdout}`);
    assert.ok(res.stderr.includes(configPath), 'error names the registry path');
    assert.equal(readFileSync(configPath, 'utf8'), corrupt, 'registry byte-unchanged (never rewritten)');
  });

  it('(i) uninstall parse-failure skip: corrupt settings throw on load and stay byte-unchanged', () => {
    // Container-deletion rules are pinned at the library level in
    // settings-io.test.js (removeOwnedHooks). Here we pin the parse-failure
    // skip contract the uninstall path relies on: loadStrict throws
    // SettingsParseError and the file is never rewritten.
    const p = join(home, 'settings.json');
    const corrupt = '{"hooks": {"Stop": [';
    writeFileSync(p, corrupt);
    assert.throws(() => loadStrict(p), (err) => err.name === 'SettingsParseError');
    assert.equal(readFileSync(p, 'utf8'), corrupt, 'unparseable file byte-unchanged');
  });
});
