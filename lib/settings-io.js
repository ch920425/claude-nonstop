/**
 * Strict, non-destructive settings.json I/O.
 *
 * Every claude-nonstop code path that writes a Claude Code settings file
 * (hooks install/remove, consolidate, setup) goes through this module. The
 * design goals, in order:
 *
 *   1. Parse failure NEVER becomes "treat as empty". A corrupt settings.json
 *      aborts that account/target with an actionable error naming the file and
 *      parse position. (A wholesale rewrite from an empty object is exactly
 *      how a canonical settings file gets wiped.)
 *   2. A raw-bytes backup of the previous file is taken before ANY write, to
 *      <configDir>/settings.backups/settings-<ISO>-<command>.json, pruned to
 *      the most recent 20.
 *   3. Merges are deep and never delete keys this tool does not own. Hook
 *      matcher ownership is exact-absolute-script-path identity, never a
 *      basename substring.
 *   4. Writes are symlink-aware: a symlinked settings.json is written via
 *      temp+rename at the realpath target so the link survives. If the link
 *      resolves outside the profile's own configDir (i.e. the shared canonical
 *      file), the write is refused unless explicitly allowed.
 *   5. Protected keys (permissions, enabledPlugins, and any hook entry whose
 *      command references ~/.agents/) must be byte-identical pre/post merge
 *      unless explicitly allowed; a violation aborts before write.
 *   6. A merge that changes nothing (deep-equal) skips the write entirely,
 *      preserving symlinks, mtimes, and hand formatting.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { dirname, join, sep } from 'path';

/** How many raw-bytes backups to keep per configDir. */
export const MAX_BACKUPS = 20;

/** Thrown when a settings/config file exists but cannot be parsed as JSON. */
export class SettingsParseError extends Error {
  constructor(path, cause) {
    const position = /position (\d+)/.exec(cause?.message || '')?.[1] ?? null;
    super(
      `Corrupt JSON in ${path}` +
        (position !== null ? ` (parse failed at position ${position})` : '') +
        `: ${cause?.message || 'unknown parse error'}. ` +
        'Nothing was written — fix or restore the file, then re-run.'
    );
    this.name = 'SettingsParseError';
    this.path = path;
    this.position = position !== null ? Number(position) : null;
    this.cause = cause;
  }
}

/** Thrown when a merge would alter protected keys without --allow-protected. */
export class ProtectedKeysError extends Error {
  constructor(path, changed) {
    super(
      `Refusing to write ${path}: the merge would change protected settings ` +
        `(${changed.join(', ')}). Nothing was written. ` +
        'Re-run with --allow-protected if this change is intentional.'
    );
    this.name = 'ProtectedKeysError';
    this.path = path;
    this.changed = changed;
  }
}

/**
 * Strictly load a settings-style JSON file.
 *
 * Returns { path, exists, raw, rawBytes, data, isSymlink, realPath,
 * ansiStripped }. A missing file yields { exists:false, data:{} } (creating a
 * brand-new file is legitimate). A file that exists but does not parse throws
 * SettingsParseError — callers must abort that account/target, never fall
 * back to an empty object.
 *
 * One recovery is attempted before failing: stripping SGR ANSI color escapes
 * (a known corruption mode where terminal output bled into the file). If the
 * stripped text parses, the load succeeds with ansiStripped=true so a
 * follow-up write can persist the repaired form; if it still fails, the parse
 * error aborts as usual.
 */
export function loadStrict(path) {
  let st = null;
  try {
    st = lstatSync(path);
  } catch {
    return {
      path,
      exists: false,
      raw: null,
      rawBytes: null,
      data: {},
      isSymlink: false,
      realPath: path,
      ansiStripped: false,
    };
  }

  const isSymlink = st.isSymbolicLink();
  let realPath = null;
  try {
    realPath = realpathSync(path);
  } catch {
    realPath = null; // broken symlink
  }

  let rawBytes = null;
  try {
    rawBytes = readFileSync(path);
  } catch {
    // Broken symlink or unreadable: nothing to parse, nothing to preserve.
    return {
      path,
      exists: false,
      raw: null,
      rawBytes: null,
      data: {},
      isSymlink,
      realPath,
      ansiStripped: false,
    };
  }

  const raw = rawBytes.toString('utf8');
  let data;
  let ansiStripped = false;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    // eslint-disable-next-line no-control-regex
    const stripped = raw.replace(/\x1b\[[0-9;]*m/g, '');
    if (stripped !== raw) {
      try {
        data = JSON.parse(stripped);
        ansiStripped = true;
      } catch {
        throw new SettingsParseError(path, err);
      }
    } else {
      throw new SettingsParseError(path, err);
    }
  }

  return { path, exists: true, raw, rawBytes, data, isSymlink, realPath, ansiStripped };
}

/** Structural deep equality (key-order insensitive). */
export function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a === 'object') {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

/** JSON.stringify with recursively sorted object keys (stable serialization). */
export function canonicalJson(value) {
  if (value === undefined) return 'undefined';
  return JSON.stringify(sortValue(value));
}

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = sortValue(value[k]);
    return out;
  }
  return value;
}

/**
 * Deep merge `overlay` into `base` without ever deleting a key that only the
 * base has. Objects recurse per key; arrays merge by union (base entries kept
 * in order, overlay entries appended when not already deep-equal present);
 * scalars and mismatched types resolve overlay-wins.
 */
export function deepMerge(base, overlay) {
  if (overlay === undefined) return structuredClone(base);
  if (base === undefined) return structuredClone(overlay);
  if (Array.isArray(base) && Array.isArray(overlay)) {
    const out = structuredClone(base);
    for (const entry of overlay) {
      if (!out.some((e) => deepEqual(e, entry))) out.push(structuredClone(entry));
    }
    return out;
  }
  if (
    base !== null &&
    overlay !== null &&
    typeof base === 'object' &&
    typeof overlay === 'object' &&
    !Array.isArray(base) &&
    !Array.isArray(overlay)
  ) {
    const out = {};
    for (const k of Object.keys(base)) out[k] = structuredClone(base[k]);
    for (const k of Object.keys(overlay)) {
      out[k] = Object.hasOwn(base, k) ? deepMerge(base[k], overlay[k]) : structuredClone(overlay[k]);
    }
    return out;
  }
  return structuredClone(overlay);
}

/**
 * True when a hooks matcher is owned by this tool: it has at least one hook
 * entry AND every entry's command references the exact absolute script path.
 * An empty-hooks placeholder ({matcher:'',hooks:[]}) is never owned, and a
 * foreign hook that merely shares the basename (".../other/hook-notify.cjs")
 * never matches — identity is the full absolute path.
 */
export function isOwnedMatcher(matcher, ownedScriptPath) {
  return (
    Array.isArray(matcher?.hooks) &&
    matcher.hooks.length > 0 &&
    matcher.hooks.every(
      (h) => typeof h?.command === 'string' && h.command.includes(ownedScriptPath)
    )
  );
}

/**
 * Merge an owned hook matcher into an existing matcher array: remove previous
 * entries owned by `ownedScriptPath` (exact-path identity), keep everything
 * else untouched, append the new matcher. Returns a new array.
 */
export function mergeOwnedHookMatchers(existing, newMatcher, ownedScriptPath) {
  const kept = (Array.isArray(existing) ? existing : []).filter(
    (m) => !isOwnedMatcher(m, ownedScriptPath)
  );
  kept.push(newMatcher);
  return kept;
}

/**
 * Remove owned matchers from a hooks object in place-safe fashion (operates
 * on a clone). Only deletes a hookType container when this removal emptied
 * it, and only deletes the top-level hooks object when this removal emptied
 * it. Returns { data, modified }.
 */
export function removeOwnedHooks(data, hookTypes, ownedScriptPath) {
  const next = structuredClone(data);
  let modified = false;
  if (!next.hooks || typeof next.hooks !== 'object') return { data: next, modified };

  for (const hookType of hookTypes) {
    const matchers = next.hooks[hookType];
    if (!Array.isArray(matchers)) continue;
    const filtered = matchers.filter((m) => !isOwnedMatcher(m, ownedScriptPath));
    if (filtered.length !== matchers.length) {
      modified = true;
      if (filtered.length === 0) {
        // Our removal emptied this container — safe to drop it.
        delete next.hooks[hookType];
      } else {
        next.hooks[hookType] = filtered;
      }
    }
    // A container that was already empty before we touched it is NOT ours to
    // delete (someone's placeholder) — leave it exactly as found.
  }

  if (modified && Object.keys(next.hooks).length === 0) {
    delete next.hooks;
  }
  return { data: next, modified };
}

const AGENTS_HOOK_MARKERS = ['/.agents/', '~/.agents/'];

/**
 * Stable serialization of the protected subset of a settings object:
 * permissions, enabledPlugins, and every hook entry whose command references
 * ~/.agents/. Used as a pre/post tripwire around merges.
 */
export function serializeProtected(data) {
  const agentsHooks = [];
  const hooks = data?.hooks;
  if (hooks && typeof hooks === 'object') {
    for (const type of Object.keys(hooks)) {
      const matchers = hooks[type];
      if (!Array.isArray(matchers)) continue;
      for (const m of matchers) {
        for (const h of Array.isArray(m?.hooks) ? m.hooks : []) {
          if (
            typeof h?.command === 'string' &&
            AGENTS_HOOK_MARKERS.some((marker) => h.command.includes(marker))
          ) {
            agentsHooks.push(canonicalJson(h));
          }
        }
      }
    }
  }
  agentsHooks.sort();
  return {
    permissions: canonicalJson(data?.permissions),
    enabledPlugins: canonicalJson(data?.enabledPlugins),
    agentsHooks: JSON.stringify(agentsHooks),
  };
}

function protectedDiff(before, after) {
  const a = serializeProtected(before);
  const b = serializeProtected(after);
  const changed = [];
  if (a.permissions !== b.permissions) changed.push('permissions');
  if (a.enabledPlugins !== b.enabledPlugins) changed.push('enabledPlugins');
  if (a.agentsHooks !== b.agentsHooks) changed.push('hooks entries referencing ~/.agents/');
  return changed;
}

/**
 * Write a raw-bytes backup of the previous file contents into
 * <configDir>/settings.backups/settings-<ISO>-<command>.json and prune the
 * directory to the newest MAX_BACKUPS entries. Returns the backup path.
 */
export function backupRawBytes(configDir, rawBytes, command) {
  const backupsDir = join(configDir, 'settings.backups');
  mkdirSync(backupsDir, { recursive: true });
  const iso = new Date().toISOString().replace(/[:]/g, '-');
  let backupPath = join(backupsDir, `settings-${iso}-${command}.json`);
  let n = 1;
  while (existsSync(backupPath)) {
    backupPath = join(backupsDir, `settings-${iso}-${command}-${n++}.json`);
  }
  writeFileSync(backupPath, rawBytes, { mode: 0o600 });

  // Prune to the most recent MAX_BACKUPS. Order by nanosecond mtime (not by
  // name) so rapid same-millisecond backups sort correctly.
  const entries = readdirSync(backupsDir)
    .filter((f) => f.startsWith('settings-') && f.endsWith('.json'))
    .map((f) => {
      const p = join(backupsDir, f);
      return { path: p, mtimeNs: statSync(p, { bigint: true }).mtimeNs };
    })
    .sort((a, b) => (a.mtimeNs < b.mtimeNs ? -1 : a.mtimeNs > b.mtimeNs ? 1 : 0));
  for (const stale of entries.slice(0, Math.max(0, entries.length - MAX_BACKUPS))) {
    rmSync(stale.path, { force: true });
  }
  return backupPath;
}

/**
 * Strict, guarded write of a settings-style JSON file.
 *
 * @param {string} path - The settings path as addressed (possibly a symlink).
 * @param {object} next - The full desired settings object.
 * @param {object} opts
 * @param {object} opts.prior - REQUIRED: the loadStrict() result for `path`.
 * @param {string} opts.configDir - The profile's own config directory (backup
 *   location + symlink containment boundary).
 * @param {string} opts.command - Short command tag for the backup filename.
 * @param {boolean} [opts.writeCanonical=false] - Allow writing through a
 *   symlink whose target lives outside configDir (the shared canonical file).
 * @param {boolean} [opts.allowProtected=false] - Allow changes to protected
 *   keys (permissions, enabledPlugins, ~/.agents hooks).
 * @returns {{written: boolean, reason?: string, backupPath?: string, target?: string}}
 * @throws {ProtectedKeysError} when protected keys would change without
 *   allowProtected. Never writes anything in that case.
 */
export function saveStrict(path, next, opts) {
  const { prior, configDir, command, writeCanonical = false, allowProtected = false } = opts;
  if (!prior || prior.path !== path) {
    throw new Error(`saveStrict requires the loadStrict() result for ${path}`);
  }

  // Deep-equal no-op: skip the write entirely (preserves symlink, mtime, and
  // hand formatting). An ANSI-stripped load is intentionally NOT a no-op so
  // the repaired form gets persisted.
  if (prior.exists && !prior.ansiStripped && deepEqual(prior.data, next)) {
    return { written: false, reason: 'no-op (already up to date)' };
  }

  // Protected-keys tripwire — abort before any write.
  const changed = protectedDiff(prior.data, next);
  if (changed.length > 0 && !allowProtected) {
    throw new ProtectedKeysError(path, changed);
  }

  // Symlink-aware target resolution.
  let writeTarget = path;
  if (prior.isSymlink) {
    if (!prior.realPath) {
      return { written: false, reason: 'broken symlink; skipped' };
    }
    writeTarget = prior.realPath;
    let realConfigDir;
    try {
      realConfigDir = realpathSync(configDir);
    } catch {
      realConfigDir = configDir;
    }
    const inside =
      writeTarget === realConfigDir || writeTarget.startsWith(realConfigDir + sep);
    if (!inside && !writeCanonical) {
      return { written: false, reason: 'symlinked to canonical; skipped' };
    }
  }

  // Mandatory raw-bytes backup before any write.
  let backupPath;
  if (prior.exists && prior.rawBytes) {
    backupPath = backupRawBytes(configDir, prior.rawBytes, command);
  }

  const dir = dirname(writeTarget);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.settings.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, writeTarget);
  return { written: true, backupPath, target: writeTarget };
}
