import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { createTempDir, removeTempDir } from '../../helpers/temp-dir.js';
import {
  loadStrict,
  saveStrict,
  deepEqual,
  deepMerge,
  canonicalJson,
  isOwnedMatcher,
  mergeOwnedHookMatchers,
  removeOwnedHooks,
  backupRawBytes,
  serializeProtected,
  SettingsParseError,
  ProtectedKeysError,
  MAX_BACKUPS,
} from '../../../lib/settings-io.js';

const OWNED = '/opt/claude-nonstop/remote/hook-notify.cjs';
const ownedMatcher = () => ({
  matcher: '',
  hooks: [{ type: 'command', command: `node "${OWNED}" completed` }],
});

describe('settings-io', () => {
  let dir;

  beforeEach(() => { dir = createTempDir('cn-sio-'); });
  afterEach(() => { removeTempDir(dir); });

  describe('loadStrict', () => {
    it('missing file loads as empty data with exists=false', () => {
      const res = loadStrict(join(dir, 'settings.json'));
      assert.equal(res.exists, false);
      assert.deepEqual(res.data, {});
      assert.equal(res.isSymlink, false);
    });

    it('valid file returns raw bytes + parsed data', () => {
      const p = join(dir, 'settings.json');
      writeFileSync(p, '{\n  "env": {"A": "1"}\n}\n');
      const res = loadStrict(p);
      assert.equal(res.exists, true);
      assert.deepEqual(res.data, { env: { A: '1' } });
      assert.equal(res.raw, '{\n  "env": {"A": "1"}\n}\n');
      assert.equal(res.ansiStripped, false);
    });

    it('corrupt file throws SettingsParseError naming path and position', () => {
      const p = join(dir, 'settings.json');
      writeFileSync(p, '{"a": 1}garbage-trailing');
      assert.throws(() => loadStrict(p), (err) => {
        assert.equal(err.name, 'SettingsParseError');
        assert.ok(err.message.includes(p), 'names the file');
        assert.ok(/position \d+/.test(err.message), 'names the parse position');
        assert.ok(err.message.includes('Nothing was written'), 'actionable message');
        return true;
      });
      // The failed load must never modify the file.
      assert.equal(readFileSync(p, 'utf8'), '{"a": 1}garbage-trailing');
    });

    it('SGR ANSI corruption is recoverable (ansiStripped=true), but other garbage still aborts', () => {
      const p = join(dir, 'settings.json');
      writeFileSync(p, '\x1b[32m{"model": "opus"}\x1b[0m');
      const res = loadStrict(p);
      assert.equal(res.ansiStripped, true);
      assert.deepEqual(res.data, { model: 'opus' });

      const p2 = join(dir, 'settings2.json');
      writeFileSync(p2, '\x1b[32m{"model": }\x1b[0m'); // corrupt even after strip
      assert.throws(() => loadStrict(p2), /SettingsParseError|Corrupt JSON/);
    });

    it('symlinked file reports isSymlink and realPath', () => {
      const real = join(dir, 'real-settings.json');
      writeFileSync(real, '{"env":{}}');
      const link = join(dir, 'settings.json');
      symlinkSync(real, link);
      const res = loadStrict(link);
      assert.equal(res.isSymlink, true);
      assert.equal(res.realPath, realpathSync(real));
    });
  });

  describe('deepEqual / canonicalJson', () => {
    it('is key-order insensitive', () => {
      assert.equal(deepEqual({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 }), true);
      assert.equal(deepEqual({ a: 1 }, { a: 2 }), false);
      assert.equal(deepEqual([1, 2], [2, 1]), false);
      assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
    });
  });

  describe('deepMerge', () => {
    it('never deletes base-only keys at any depth', () => {
      const base = { permissions: { defaultMode: 'bypassPermissions', allow: ['Bash(ls:*)'] }, statusLine: { type: 'command' } };
      const overlay = { env: { FOO: '1' }, permissions: { allow: ['Bash(cat:*)'] } };
      const out = deepMerge(base, overlay);
      assert.equal(out.permissions.defaultMode, 'bypassPermissions');
      assert.deepEqual(out.permissions.allow, ['Bash(ls:*)', 'Bash(cat:*)']);
      assert.deepEqual(out.statusLine, { type: 'command' });
      assert.deepEqual(out.env, { FOO: '1' });
      // Inputs are not mutated.
      assert.deepEqual(base.permissions.allow, ['Bash(ls:*)']);
    });

    it('arrays union without duplicating deep-equal entries', () => {
      assert.deepEqual(deepMerge([{ a: 1 }], [{ a: 1 }, { b: 2 }]), [{ a: 1 }, { b: 2 }]);
    });

    it('scalar conflicts resolve overlay-wins', () => {
      assert.deepEqual(deepMerge({ model: 'sonnet' }, { model: 'opus' }), { model: 'opus' });
    });
  });

  describe('hook matcher ownership (exact absolute path)', () => {
    it('empty-hooks placeholder matcher is never owned and survives merge', () => {
      const placeholder = { matcher: '', hooks: [] };
      assert.equal(isOwnedMatcher(placeholder, OWNED), false);
      const out = mergeOwnedHookMatchers([placeholder], ownedMatcher(), OWNED);
      assert.deepEqual(out[0], placeholder);
      assert.equal(out.length, 2);
    });

    it('foreign hook sharing the hook-notify.cjs basename at another path is NOT owned', () => {
      const foreign = {
        matcher: '',
        hooks: [{ type: 'command', command: 'node /somewhere/else/hook-notify.cjs stop' }],
      };
      assert.equal(isOwnedMatcher(foreign, OWNED), false);
      const out = mergeOwnedHookMatchers([foreign], ownedMatcher(), OWNED);
      assert.deepEqual(out[0], foreign, 'foreign entry preserved');
    });

    it('previous owned entries (exact path) are replaced, not duplicated', () => {
      const out = mergeOwnedHookMatchers([ownedMatcher(), ownedMatcher()], ownedMatcher(), OWNED);
      assert.equal(out.length, 1);
    });
  });

  describe('removeOwnedHooks container rules', () => {
    it('only deletes containers its own removal emptied', () => {
      const data = {
        hooks: {
          Stop: [ownedMatcher()],
          SessionStart: [], // pre-existing empty placeholder — not ours to delete
          PostToolUse: [ownedMatcher(), { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }],
        },
      };
      const { data: next, modified } = removeOwnedHooks(data, ['Stop', 'SessionStart', 'PostToolUse', 'PreToolUse'], OWNED);
      assert.equal(modified, true);
      assert.ok(!('Stop' in next.hooks), 'container we emptied is deleted');
      assert.deepEqual(next.hooks.SessionStart, [], 'pre-existing empty container preserved');
      assert.equal(next.hooks.PostToolUse.length, 1, 'foreign matcher survives');
    });

    it('removes the top-level hooks object only when its own removal emptied it', () => {
      const onlyOurs = { hooks: { Stop: [ownedMatcher()] } };
      const res1 = removeOwnedHooks(onlyOurs, ['Stop'], OWNED);
      assert.ok(!('hooks' in res1.data));

      const preexistingEmpty = { hooks: {} };
      const res2 = removeOwnedHooks(preexistingEmpty, ['Stop'], OWNED);
      assert.equal(res2.modified, false);
      assert.deepEqual(res2.data.hooks, {}, 'empty hooks object not ours to delete');
    });

    it('no owned entries -> not modified, data unchanged', () => {
      const data = { hooks: { Stop: [{ matcher: '', hooks: [{ command: 'other' }] }] } };
      const { data: next, modified } = removeOwnedHooks(data, ['Stop'], OWNED);
      assert.equal(modified, false);
      assert.deepEqual(next, data);
    });
  });

  describe('serializeProtected', () => {
    it('captures permissions, enabledPlugins, and ~/.agents hook entries', () => {
      const a = serializeProtected({
        permissions: { defaultMode: 'bypassPermissions' },
        enabledPlugins: { 'omo@omo-marketplace': true },
        hooks: { PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command: 'bash /Users/x/.agents/hooks/guard.sh' }] }] },
      });
      const b = serializeProtected({
        permissions: { defaultMode: 'acceptEdits' },
        enabledPlugins: { 'omo@omo-marketplace': true },
        hooks: { PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command: 'bash /Users/x/.agents/hooks/guard.sh' }] }] },
      });
      assert.notEqual(a.permissions, b.permissions);
      assert.equal(a.enabledPlugins, b.enabledPlugins);
      assert.equal(a.agentsHooks, b.agentsHooks);
    });
  });

  describe('saveStrict', () => {
    const sentinel = () => ({
      permissions: { defaultMode: 'bypassPermissions', allow: ['Bash(ls:*)'] },
      enabledPlugins: { 'omo@omo-marketplace': true },
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'bash ~/.agents/hooks/linear-scope-guard.sh' }] }],
      },
      env: { FOO: '1' },
    });

    it('backs up raw bytes before writing and prunes to MAX_BACKUPS', () => {
      const p = join(dir, 'settings.json');
      writeFileSync(p, JSON.stringify({ env: { N: 0 } }));
      for (let i = 1; i <= MAX_BACKUPS + 5; i++) {
        const prior = loadStrict(p);
        const res = saveStrict(p, { env: { N: i } }, { prior, configDir: dir, command: 'test' });
        assert.equal(res.written, true);
        assert.ok(res.backupPath && existsSync(res.backupPath), 'backup exists');
      }
      const backupsDir = join(dir, 'settings.backups');
      const backups = readdirSync(backupsDir).filter(f => f.startsWith('settings-') && f.endsWith('.json'));
      assert.equal(backups.length, MAX_BACKUPS, `pruned to last ${MAX_BACKUPS}`);
      // Backup content is the raw bytes of the pre-write file (newest by mtime).
      const newest = backups
        .map(f => ({ f, m: statSync(join(backupsDir, f), { bigint: true }).mtimeNs }))
        .sort((a, b) => (a.m < b.m ? -1 : 1))
        .at(-1).f;
      assert.deepEqual(JSON.parse(readFileSync(join(backupsDir, newest), 'utf8')), { env: { N: MAX_BACKUPS + 4 } });
    });

    it('deep-equal no-op skips the write entirely (mtime + formatting preserved)', () => {
      const p = join(dir, 'settings.json');
      writeFileSync(p, '{ "env"  :  { "A": "1" } }'); // hand formatting
      const before = statSync(p).mtimeMs;
      const prior = loadStrict(p);
      const res = saveStrict(p, { env: { A: '1' } }, { prior, configDir: dir, command: 'test' });
      assert.equal(res.written, false);
      assert.match(res.reason, /no-op/);
      assert.equal(statSync(p).mtimeMs, before, 'mtime unchanged');
      assert.equal(readFileSync(p, 'utf8'), '{ "env"  :  { "A": "1" } }', 'formatting preserved');
      assert.ok(!existsSync(join(dir, 'settings.backups')), 'no backup for a no-op');
    });

    it('protected-keys change aborts before write without allowProtected', () => {
      const p = join(dir, 'settings.json');
      const raw = JSON.stringify(sentinel(), null, 2) + '\n';
      writeFileSync(p, raw);
      const prior = loadStrict(p);
      const next = structuredClone(prior.data);
      next.permissions.defaultMode = 'acceptEdits';
      assert.throws(
        () => saveStrict(p, next, { prior, configDir: dir, command: 'test' }),
        (err) => err instanceof ProtectedKeysError && /permissions/.test(err.message)
      );
      assert.equal(readFileSync(p, 'utf8'), raw, 'file untouched after abort');
      assert.ok(!existsSync(join(dir, 'settings.backups')), 'no write means no backup');

      // ~/.agents hook mutation also trips the wire.
      const next2 = structuredClone(prior.data);
      next2.hooks.PreToolUse[0].hooks[0].command = 'echo replaced';
      assert.throws(
        () => saveStrict(p, next2, { prior, configDir: dir, command: 'test' }),
        (err) => err instanceof ProtectedKeysError && /agents/.test(err.message)
      );

      // allowProtected permits the change (with backup).
      const res = saveStrict(p, next, { prior, configDir: dir, command: 'test', allowProtected: true });
      assert.equal(res.written, true);
      assert.equal(JSON.parse(readFileSync(p, 'utf8')).permissions.defaultMode, 'acceptEdits');
    });

    it('non-protected additions write fine while sentinels survive byte-identical', () => {
      const p = join(dir, 'settings.json');
      writeFileSync(p, JSON.stringify(sentinel(), null, 2) + '\n');
      const prior = loadStrict(p);
      const next = structuredClone(prior.data);
      next.hooks.Stop = [ownedMatcher()];
      next.model = 'opus';
      const res = saveStrict(p, next, { prior, configDir: dir, command: 'test' });
      assert.equal(res.written, true);
      const after = JSON.parse(readFileSync(p, 'utf8'));
      assert.deepEqual(after.permissions, sentinel().permissions);
      assert.deepEqual(after.enabledPlugins, sentinel().enabledPlugins);
      assert.deepEqual(after.hooks.PreToolUse, sentinel().hooks.PreToolUse);
    });

    it('symlink inside configDir: writes at realpath, link survives', () => {
      const real = join(dir, 'real-settings.json');
      writeFileSync(real, JSON.stringify({ env: {} }));
      const link = join(dir, 'settings.json');
      symlinkSync(real, link);
      const prior = loadStrict(link);
      const res = saveStrict(link, { env: { A: '1' } }, { prior, configDir: dir, command: 'test' });
      assert.equal(res.written, true);
      assert.ok(lstatSync(link).isSymbolicLink(), 'link intact');
      assert.deepEqual(JSON.parse(readFileSync(real, 'utf8')), { env: { A: '1' } });
    });

    it('symlink outside configDir refuses by default, writes with writeCanonical (link intact)', () => {
      const outside = createTempDir('cn-canonical-');
      try {
        const canonical = join(outside, 'settings.json');
        const canonicalRaw = JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } }, null, 2);
        writeFileSync(canonical, canonicalRaw);
        const link = join(dir, 'settings.json');
        symlinkSync(canonical, link);

        const prior = loadStrict(link);
        const next = { ...structuredClone(prior.data), env: { X: '1' } };
        const res = saveStrict(link, next, { prior, configDir: dir, command: 'test' });
        assert.equal(res.written, false);
        assert.equal(res.reason, 'symlinked to canonical; skipped');
        assert.equal(readFileSync(canonical, 'utf8'), canonicalRaw, 'canonical untouched');
        assert.ok(lstatSync(link).isSymbolicLink());

        const res2 = saveStrict(link, next, { prior, configDir: dir, command: 'test', writeCanonical: true });
        assert.equal(res2.written, true);
        assert.ok(lstatSync(link).isSymbolicLink(), 'link survives canonical write');
        assert.deepEqual(JSON.parse(readFileSync(canonical, 'utf8')).env, { X: '1' });
      } finally {
        removeTempDir(outside);
      }
    });

    it('ansiStripped load is not a no-op: the repaired form is persisted', () => {
      const p = join(dir, 'settings.json');
      writeFileSync(p, '\x1b[32m{"env":{"A":"1"}}\x1b[0m');
      const prior = loadStrict(p);
      const res = saveStrict(p, prior.data, { prior, configDir: dir, command: 'test' });
      assert.equal(res.written, true);
      assert.deepEqual(JSON.parse(readFileSync(p, 'utf8')), { env: { A: '1' } });
    });
  });

  describe('backupRawBytes', () => {
    it('names backups settings-<ISO>-<command>.json', () => {
      const bp = backupRawBytes(dir, Buffer.from('{"x":1}'), 'hooks-install');
      assert.match(bp, /settings-\d{4}-\d{2}-\d{2}T[\d-]+\.\d{3}Z-hooks-install\.json$/);
      assert.equal(readFileSync(bp, 'utf8'), '{"x":1}');
    });
  });
});
