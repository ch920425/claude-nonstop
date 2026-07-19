/**
 * Consolidate a source account's config into other account profiles so every
 * account behaves identically.
 *
 * The source (default: the "default" ~/.claude account) is the single source of
 * truth. For each target account profile we:
 *   - symlink `skills/`   -> source's skills dir   (shared, auto-propagates)
 *   - symlink `plugins/`  -> source's plugins dir  (shared, auto-propagates)
 *   - symlink `CLAUDE.md` -> source's CLAUDE.md     (shared global instructions)
 *   - copy the `mcpServers` block from source's .claude.json into the target's
 *   - merge source's settings.json (permissions, hooks, env) into the target's
 *
 * Identity isolation: only the `mcpServers` key is read out of the source's
 * .claude.json — never the whole file — so OAuth identity, project history, and
 * per-service MCP auth state stay separate per account. The rest of each
 * target's config is left untouched; config unique to *other* accounts is never
 * pulled in (the source is the only thing read).
 */

import {
  existsSync,
  mkdirSync,
  renameSync,
  lstatSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'fs';
import { homedir } from 'os';
import { join, normalize } from 'path';
import { loadConfig, validateAccountName, DEFAULT_CLAUDE_DIR } from './config.js';
import {
  loadStrict,
  saveStrict,
  deepMerge,
  SettingsParseError,
  ProtectedKeysError,
} from './settings-io.js';

/** All consolidatable components, in apply order. */
export const COMPONENTS = ['skills', 'plugins', 'claudeMd', 'mcp', 'settings'];

/**
 * Resolve the `.claude.json` path for an account.
 *
 * The default account runs without `CLAUDE_CONFIG_DIR`, so Claude Code reads
 * `~/.claude.json` (in $HOME). Profile accounts run with
 * `CLAUDE_CONFIG_DIR=<configDir>`, so their config file is
 * `<configDir>/.claude.json`.
 */
export function claudeJsonPath(account) {
  if (normalize(account.configDir) === DEFAULT_CLAUDE_DIR) {
    return join(homedir(), '.claude.json');
  }
  return join(account.configDir, '.claude.json');
}

/**
 * Point `linkPath` at `targetPath` (a literal absolute path) via a symlink.
 * Returns a human-readable action string.
 *
 * - Already a symlink resolving to the same target: no-op.
 * - A symlink elsewhere: replaced.
 * - A real file/dir: moved aside to `<linkPath>.bak-<ts>` then replaced (never
 *   destroyed).
 */
function linkInto(linkPath, targetPath, { dryRun }) {
  let existing = null;
  try {
    existing = lstatSync(linkPath);
  } catch {
    /* missing — fall through to create */
  }

  const sameTarget = () => {
    try {
      return realpathSync(linkPath) === realpathSync(targetPath);
    } catch {
      return false;
    }
  };

  if (existing && existing.isSymbolicLink()) {
    if (sameTarget()) return 'ok (already linked)';
    if (dryRun) return 'would relink';
    rmSync(linkPath, { force: true });
    symlinkSync(targetPath, linkPath);
    return 'relinked';
  }

  if (existing) {
    const backup = `${linkPath}.bak-${Date.now()}`;
    if (dryRun) return `would back up existing -> ${backup}, then link`;
    renameSync(linkPath, backup);
    symlinkSync(targetPath, linkPath);
    return `backed up existing -> ${backup}, linked`;
  }

  if (dryRun) return 'would link';
  symlinkSync(targetPath, linkPath);
  return 'linked';
}

function applyLinkComponent(source, target, dirName, dryRun) {
  const srcPath = join(source.configDir, dirName);
  if (!existsSync(srcPath)) return { action: `skip (source has no ${dirName})` };
  const linkPath = join(target.configDir, dirName);
  return { action: linkInto(linkPath, srcPath, { dryRun }) };
}

function applyMcp(source, target, dryRun, { writeCanonical = false, allowProtected = false } = {}) {
  let srcLoaded;
  try {
    srcLoaded = loadStrict(claudeJsonPath(source));
  } catch (err) {
    if (err instanceof SettingsParseError) {
      return { action: `ABORTED: ${err.message}`, error: true };
    }
    throw err;
  }
  const servers = srcLoaded.data.mcpServers || {};
  const names = Object.keys(servers);
  if (names.length === 0) {
    return { action: 'skip (no mcpServers in source)' };
  }

  if (dryRun) {
    return { action: `would copy ${names.length} server(s): ${names.join(', ')}` };
  }

  const targetPath = claudeJsonPath(target);
  let tgtLoaded;
  try {
    // Strict: a corrupt target .claude.json ABORTS this target — it is never
    // treated as empty and rewritten from scratch.
    tgtLoaded = loadStrict(targetPath);
  } catch (err) {
    if (err instanceof SettingsParseError) {
      return { action: `ABORTED: ${err.message}`, error: true };
    }
    throw err;
  }

  const next = structuredClone(tgtLoaded.data);
  // Source wins per server; any server unique to the target is preserved.
  // (Whole-server replacement, not per-field merge — a server config is one
  // unit of truth.)
  next.mcpServers = { ...(next.mcpServers || {}) };
  for (const name of names) next.mcpServers[name] = structuredClone(servers[name]);

  try {
    const res = saveStrict(targetPath, next, {
      prior: tgtLoaded,
      configDir: target.configDir,
      command: 'consolidate-mcp',
      writeCanonical,
      allowProtected,
    });
    if (!res.written) return { action: `skip (${res.reason})` };
    return { action: `copied ${names.length} server(s): ${names.join(', ')}` };
  } catch (err) {
    if (err instanceof ProtectedKeysError) {
      return { action: `ABORTED: ${err.message}`, error: true };
    }
    throw err;
  }
}

function applySettings(source, target, dryRun, { writeCanonical = false, allowProtected = false } = {}) {
  const srcPath = join(source.configDir, 'settings.json');
  let srcLoaded;
  try {
    srcLoaded = loadStrict(srcPath);
  } catch (err) {
    if (err instanceof SettingsParseError) {
      return { action: `ABORTED: ${err.message}`, error: true };
    }
    throw err;
  }
  if (!srcLoaded.exists) return { action: 'skip (no source settings.json)' };
  const src = srcLoaded.data;

  const keys = Object.keys(src);
  if (dryRun) {
    return { action: `would merge settings keys: ${keys.join(', ')}` };
  }

  const targetPath = join(target.configDir, 'settings.json');
  let tgtLoaded;
  try {
    // Strict: a corrupt target settings.json ABORTS this target — never
    // treated as empty (that path is how a settings file gets wiped).
    tgtLoaded = loadStrict(targetPath);
  } catch (err) {
    if (err instanceof SettingsParseError) {
      return { action: `ABORTED: ${err.message}`, error: true };
    }
    throw err;
  }

  // Deep merge: source wins on scalar conflicts, target-only keys are kept at
  // every depth, arrays union. Protected keys (permissions, enabledPlugins,
  // ~/.agents hooks) may not change without allowProtected — saveStrict
  // enforces the tripwire and aborts before write.
  const merged = deepMerge(tgtLoaded.data, src);

  try {
    const res = saveStrict(targetPath, merged, {
      prior: tgtLoaded,
      configDir: target.configDir,
      command: 'consolidate',
      writeCanonical,
      allowProtected,
    });
    if (!res.written) return { action: `skip (${res.reason})` };
    return { action: `merged settings keys: ${keys.join(', ')}` };
  } catch (err) {
    if (err instanceof ProtectedKeysError) {
      return { action: `ABORTED: ${err.message}`, error: true };
    }
    throw err;
  }
}

/**
 * Consolidate the source account's config into the target account profiles.
 *
 * @param {object} [opts]
 * @param {string} [opts.from='default'] - Source account name.
 * @param {string[]|null} [opts.only=null] - Restrict to these target accounts.
 * @param {string[]} [opts.components=COMPONENTS] - Components to apply.
 * @param {boolean} [opts.dryRun=false] - Report actions without changing disk.
 * @param {boolean} [opts.writeCanonical=false] - Allow writes through a
 *   settings symlink that resolves outside the target's own configDir.
 * @param {boolean} [opts.allowProtected=false] - Allow the merge to change
 *   protected keys (permissions, enabledPlugins, ~/.agents hooks).
 * @param {Array<{name:string,configDir:string}>} [opts.accounts] - Account list
 *   (defaults to the on-disk registry; injectable for testing).
 * @returns {{source: string, dryRun: boolean, targets: string[], reports: object[]}}
 */
export function consolidateAccounts({
  from = 'default',
  only = null,
  components = COMPONENTS,
  dryRun = false,
  writeCanonical = false,
  allowProtected = false,
  accounts,
} = {}) {
  validateAccountName(from);
  const allAccounts = accounts || loadConfig().accounts;
  const source = allAccounts.find((a) => a.name === from);
  if (!source) throw new Error(`Source account "${from}" not found`);

  // Targets: every other account, but never the canonical default (we never
  // clobber the user's primary ~/.claude config as a write target).
  let targets = allAccounts.filter(
    (a) => a.name !== from && normalize(a.configDir) !== DEFAULT_CLAUDE_DIR
  );

  if (only && only.length) {
    for (const n of only) {
      validateAccountName(n);
      if (!allAccounts.some((a) => a.name === n)) {
        throw new Error(`Account "${n}" not found`);
      }
    }
    const set = new Set(only);
    targets = targets.filter((a) => set.has(a.name));
  }

  const reports = [];
  for (const target of targets) {
    validateAccountName(target.name);
    if (!existsSync(target.configDir)) mkdirSync(target.configDir, { recursive: true });

    const comp = {};
    if (components.includes('skills')) comp.skills = applyLinkComponent(source, target, 'skills', dryRun);
    if (components.includes('plugins')) comp.plugins = applyLinkComponent(source, target, 'plugins', dryRun);
    if (components.includes('claudeMd')) comp.claudeMd = applyLinkComponent(source, target, 'CLAUDE.md', dryRun);
    if (components.includes('mcp')) comp.mcp = applyMcp(source, target, dryRun, { writeCanonical, allowProtected });
    if (components.includes('settings')) comp.settings = applySettings(source, target, dryRun, { writeCanonical, allowProtected });

    reports.push({ account: target.name, components: comp });
  }

  return { source: source.name, dryRun, targets: targets.map((t) => t.name), reports };
}
