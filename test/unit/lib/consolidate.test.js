import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync,
  existsSync, lstatSync, readlinkSync, readdirSync,
} from 'fs';
import { tmpdir, homedir } from 'os';
import { join } from 'path';
import { consolidateAccounts, claudeJsonPath, COMPONENTS } from '../../../lib/consolidate.js';
import { DEFAULT_CLAUDE_DIR } from '../../../lib/config.js';

describe('consolidate', () => {
  let root, srcDir, tgtDir, accounts;

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'cn-consolidate-'));
    srcDir = join(root, 'source');
    tgtDir = join(root, 'target');

    // Source account: skills/, plugins/, CLAUDE.md, .claude.json, settings.json
    mkdirSync(join(srcDir, 'skills', 'demo'), { recursive: true });
    mkdirSync(join(srcDir, 'plugins'), { recursive: true });
    writeFileSync(join(srcDir, 'CLAUDE.md'), '# source instructions\n');
    writeFileSync(join(srcDir, '.claude.json'), JSON.stringify({
      oauthAccount: { emailAddress: 'source@example.com' },
      mcpServers: { exa: { type: 'http', url: 'https://x' }, grep: { type: 'http', url: 'https://g' } },
      projects: { '/some/path': { history: [] } },
    }));
    writeFileSync(join(srcDir, 'settings.json'), JSON.stringify({
      permissions: { defaultMode: 'bypassPermissions', allow: ['Bash(ls:*)'] },
      hooks: { PreToolUse: [] },
      env: { FOO: '1' },
    }));

    // Target account: its own identity + its own MCP server + a target-only setting
    mkdirSync(tgtDir, { recursive: true });
    writeFileSync(join(tgtDir, '.claude.json'), JSON.stringify({
      oauthAccount: { emailAddress: 'target@example.com' },
      mcpServers: { ownServer: { type: 'http', url: 'https://own' } },
      projects: { '/target/path': { history: [1] } },
    }));
    writeFileSync(join(tgtDir, 'settings.json'), JSON.stringify({ statusLine: { type: 'command' } }));

    accounts = [
      { name: 'source', configDir: srcDir },
      { name: 'target', configDir: tgtDir },
    ];
  });

  after(() => { rmSync(root, { recursive: true, force: true }); });

  it('COMPONENTS lists all five components', () => {
    assert.deepEqual(COMPONENTS, ['skills', 'plugins', 'claudeMd', 'mcp', 'settings']);
  });

  it('claudeJsonPath: configDir for profiles, HOME for the default account', () => {
    assert.equal(claudeJsonPath({ configDir: srcDir }), join(srcDir, '.claude.json'));
    assert.equal(claudeJsonPath({ configDir: DEFAULT_CLAUDE_DIR }), join(homedir(), '.claude.json'));
  });

  it('never targets the default account', () => {
    const accts = [
      { name: 'source', configDir: srcDir },
      { name: 'default', configDir: DEFAULT_CLAUDE_DIR },
      { name: 'target', configDir: tgtDir },
    ];
    const res = consolidateAccounts({ from: 'source', accounts: accts, dryRun: true });
    assert.ok(!res.targets.includes('default'), 'default must never be a write target');
    assert.deepEqual(res.targets, ['target']);
  });

  it('dry-run makes no changes', () => {
    const res = consolidateAccounts({ from: 'source', accounts, dryRun: true });
    assert.equal(res.dryRun, true);
    assert.ok(!existsSync(join(tgtDir, 'skills')), 'no symlink created during dry-run');
  });

  it('symlinks skills/plugins/CLAUDE.md to the source', () => {
    consolidateAccounts({ from: 'source', accounts });
    for (const name of ['skills', 'plugins', 'CLAUDE.md']) {
      const lp = join(tgtDir, name);
      assert.ok(lstatSync(lp).isSymbolicLink(), `${name} should be a symlink`);
      assert.equal(readlinkSync(lp), join(srcDir, name));
    }
  });

  it('copies only mcpServers; preserves target identity + history', () => {
    consolidateAccounts({ from: 'source', accounts });
    const tj = JSON.parse(readFileSync(join(tgtDir, '.claude.json'), 'utf8'));
    assert.ok(tj.mcpServers.exa && tj.mcpServers.grep, 'source MCP servers copied in');
    assert.ok(tj.mcpServers.ownServer, 'target-only MCP server preserved');
    assert.equal(tj.oauthAccount.emailAddress, 'target@example.com', 'target identity not leaked');
    assert.deepEqual(tj.projects, { '/target/path': { history: [1] } }, 'source project history not copied');
  });

  it('aborts the settings merge when it would change protected keys (no --allow-protected)', () => {
    // Source carries permissions the target does not have — changing the
    // target's protected keys requires explicit --allow-protected.
    const res = consolidateAccounts({ from: 'source', accounts, components: ['settings'] });
    const rep = res.reports.find((r) => r.account === 'target');
    assert.match(rep.components.settings.action, /ABORTED/, 'protected-key change must abort');
    assert.equal(rep.components.settings.error, true);
    const ts = JSON.parse(readFileSync(join(tgtDir, 'settings.json'), 'utf8'));
    assert.equal(ts.permissions, undefined, 'target settings untouched after abort');
    assert.ok(ts.statusLine, 'target-only statusLine preserved');
  });

  it('merges settings with source winning, target-only keys kept (--allow-protected)', () => {
    consolidateAccounts({ from: 'source', accounts, allowProtected: true });
    const ts = JSON.parse(readFileSync(join(tgtDir, 'settings.json'), 'utf8'));
    assert.equal(ts.permissions.defaultMode, 'bypassPermissions', 'source permissions applied');
    assert.deepEqual(ts.env, { FOO: '1' }, 'source env applied');
    assert.ok(ts.statusLine, 'target-only statusLine preserved');
  });

  it('is idempotent for symlinks (reports already-linked)', () => {
    consolidateAccounts({ from: 'source', accounts });
    const res = consolidateAccounts({ from: 'source', accounts });
    const rep = res.reports.find((r) => r.account === 'target');
    assert.match(rep.components.skills.action, /already linked/);
  });

  it('backs up a real directory instead of destroying it', () => {
    const t2 = join(root, 'target2');
    mkdirSync(join(t2, 'skills'), { recursive: true });
    writeFileSync(join(t2, 'skills', 'keep.txt'), 'precious');
    const accts = [
      { name: 'source', configDir: srcDir },
      { name: 'target2', configDir: t2 },
    ];
    consolidateAccounts({ from: 'source', accounts: accts, components: ['skills'] });
    assert.ok(lstatSync(join(t2, 'skills')).isSymbolicLink(), 'skills is now a symlink');
    const backup = readdirSync(t2).find((f) => f.startsWith('skills.bak-'));
    assert.ok(backup, 'a backup dir was created');
    assert.equal(readFileSync(join(t2, backup, 'keep.txt'), 'utf8'), 'precious', 'backup keeps contents');
  });

  it('only restricts to named target accounts', () => {
    const t3 = join(root, 'target3');
    mkdirSync(t3, { recursive: true });
    const accts = [
      { name: 'source', configDir: srcDir },
      { name: 'target', configDir: tgtDir },
      { name: 'target3', configDir: t3 },
    ];
    const res = consolidateAccounts({ from: 'source', accounts: accts, only: ['target3'], components: ['claudeMd'] });
    assert.deepEqual(res.targets, ['target3']);
    assert.ok(lstatSync(join(t3, 'CLAUDE.md')).isSymbolicLink());
  });

  it('throws on unknown source', () => {
    assert.throws(() => consolidateAccounts({ from: 'nope', accounts }), /not found/);
  });
});
