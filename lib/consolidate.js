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
  readFileSync,
  writeFileSync,
  renameSync,
  lstatSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'fs';
import { homedir } from 'os';
import { join, normalize } from 'path';
import { loadConfig, validateAccountName, DEFAULT_CLAUDE_DIR } from './config.js';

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

function readJson(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return null;
  }
}

/** Atomic write (temp + rename), 0o600 because these files may hold secrets. */
function atomicWriteJson(path, obj) {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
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

function applyMcp(source, target, dryRun) {
  const srcJson = readJson(claudeJsonPath(source)) || {};
  const servers = srcJson.mcpServers || {};
  const names = Object.keys(servers);
  if (names.length === 0) {
    return { action: 'skip (no mcpServers in source)' };
  }

  if (dryRun) {
    return { action: `would copy ${names.length} server(s): ${names.join(', ')}` };
  }

  const targetPath = claudeJsonPath(target);
  const targetJson = readJson(targetPath) || {};
  // Source wins per server; any server unique to the target is preserved.
  targetJson.mcpServers = { ...(targetJson.mcpServers || {}), ...servers };
  atomicWriteJson(targetPath, targetJson);
  return { action: `copied ${names.length} server(s): ${names.join(', ')}` };
}

function applySettings(source, target, dryRun) {
  const srcPath = join(source.configDir, 'settings.json');
  const src = readJson(srcPath);
  if (!src) return { action: 'skip (no source settings.json)' };

  const keys = Object.keys(src);
  if (dryRun) {
    return { action: `would merge settings keys: ${keys.join(', ')}` };
  }

  const targetPath = join(target.configDir, 'settings.json');
  const tgt = readJson(targetPath) || {};
  // Source wins at the top level; target-only keys are preserved.
  atomicWriteJson(targetPath, { ...tgt, ...src });
  return { action: `merged settings keys: ${keys.join(', ')}` };
}

/**
 * Consolidate the source account's config into the target account profiles.
 *
 * @param {object} [opts]
 * @param {string} [opts.from='default'] - Source account name.
 * @param {string[]|null} [opts.only=null] - Restrict to these target accounts.
 * @param {string[]} [opts.components=COMPONENTS] - Components to apply.
 * @param {boolean} [opts.dryRun=false] - Report actions without changing disk.
 * @param {Array<{name:string,configDir:string}>} [opts.accounts] - Account list
 *   (defaults to the on-disk registry; injectable for testing).
 * @returns {{source: string, dryRun: boolean, targets: string[], reports: object[]}}
 */
export function consolidateAccounts({
  from = 'default',
  only = null,
  components = COMPONENTS,
  dryRun = false,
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
    if (components.includes('mcp')) comp.mcp = applyMcp(source, target, dryRun);
    if (components.includes('settings')) comp.settings = applySettings(source, target, dryRun);

    reports.push({ account: target.name, components: comp });
  }

  return { source: source.name, dryRun, targets: targets.map((t) => t.name), reports };
}
