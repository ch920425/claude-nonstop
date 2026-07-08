// lib/status-format.js
// PURE render layer for `claude-nonstop status`. No network, no console, no
// Date.now(), no process.env, no host-TZ reads. Every function is deterministic
// given its arguments. ESM only (per CLAUDE.md lib/ is ESM). NEVER import this
// from remote/*.cjs.
//
// This module owns ALL formatting for the status command (labels, bars, padding,
// datetime rendering, row assembly, account block assembly, ordering, and the
// full report string). bin/ only fetches data and console.log()s the returned
// string. This is the single source of truth for status output.

// Active meter row (5-hour / 7-day / present-Fable) whose resets_at is null:
// the window exists but has no reset instant because it has not opened (0% / no
// active window). Honest, deterministic, static string.
export const NOT_STARTED = 'not started';

// The Fable row when the account reports NO per-model weekly cap at all
// (fablePercent == null). Categorically different from NOT_STARTED: "no meter
// exists" vs "meter exists, clock not ticking". This replaces the entire
// "(resets ...)" clause, not just the value.
export const NO_PER_MODEL_CAP = '(no per-model cap)';

const DEFAULT_TZ = 'America/Los_Angeles';

// Filled/empty block bar with ANSI color. `color=false` yields a plain,
// escape-free bar so string-equality tests are byte-stable and every color
// threshold branch is coverable. Thresholds unchanged: >=95 red, >=70 yellow,
// else green.
export function makeBar(percent, { width = 20, color = true } = {}) {
  const filled = Math.round((percent / 100) * width);
  const empty = width - filled;
  const bar = '█'.repeat(filled) + '░'.repeat(empty);
  if (!color) return bar;
  if (percent >= 95) return `\x1b[31m${bar}\x1b[0m`; // red
  if (percent >= 70) return `\x1b[33m${bar}\x1b[0m`; // yellow
  return `\x1b[32m${bar}\x1b[0m`; // green
}

// Right-align a percentage to width 4: "  0%", " 33%", "100%".
export function padPct(percent) {
  return `${percent}%`.padStart(4);
}

// Absolute reset datetime in a real IANA zone (DST-aware abbreviation).
// Invalid/unparseable input OR any throw -> returns the input unchanged
// (preserves current fallback: do NOT coerce garbage to a fake label).
export function formatAbsoluteReset(isoString, { timeZone = DEFAULT_TZ } = {}) {
  try {
    const date = new Date(isoString);
    if (isNaN(date.getTime())) return isoString;
    return new Intl.DateTimeFormat('en-US', {
      timeZone,
      month: 'short', day: 'numeric',
      hour: 'numeric', minute: '2-digit',
      timeZoneName: 'short',
    }).format(date);
  } catch {
    return isoString;
  }
}

// Format a minor-unit amount as currency using the payload's own exponent.
// Non-number -> '—' (the one legitimate surviving em dash, a "no amount" marker
// in the SPEND-AMOUNT column — NOT a reset label). Unknown currency -> plain
// number + code.
export function formatSpendAmount(amountMinor, currency = 'USD', exponent = 2) {
  if (typeof amountMinor !== 'number') return '—';
  const exp = typeof exponent === 'number' ? exponent : 2;
  const major = amountMinor / Math.pow(10, exp);
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: currency || 'USD',
      minimumFractionDigits: exp,
      maximumFractionDigits: exp,
    }).format(major);
  } catch {
    // We only reach here when `currency` is a non-empty but invalid ISO 4217
    // code (an empty/falsy currency defaults to USD above and never throws), so
    // it is always a printable code here.
    return `${major.toFixed(exp)} ${currency}`;
  }
}

// REPLACES resetOrDash. The heart of the label decision for ACTIVE rows only.
//   valid ISO            -> formatAbsoluteReset(resetsAt)
//   null / '' / undefined -> NOT_STARTED
//   unparseable string    -> raw string (via formatAbsoluteReset fallback)
// NOTE: the Fable-absent case is decided by the CALLER (fablePercent == null)
// BEFORE this is ever called, and emits NO_PER_MODEL_CAP instead. This function
// must NEVER see the Fable-absent case — routing it here would lie "not started".
export function resolveResetLabel(resetsAt, { timeZone = DEFAULT_TZ } = {}) {
  if (resetsAt == null || resetsAt === '') return NOT_STARTED;
  return formatAbsoluteReset(resetsAt, { timeZone });
}

// The three window rows [5-hour, 7-day, Fable], in that fixed order.
// 5-hour / 7-day / present-Fable use resolveResetLabel (null -> NOT_STARTED).
// Absent-Fable (fablePercent == null) is its OWN branch: empty bar + padded '—'
// spacer + NO_PER_MODEL_CAP. The '—' here is a column spacer (keeps bar/pct
// columns aligned), NOT a reset value — do not "clean it up" into NOT_STARTED.
export function formatWindowRows(usage, opts = {}) {
  const { color = true, timeZone = DEFAULT_TZ } = opts;
  const bar = (p) => makeBar(p, { color });
  const rows = [
    `5-hour:  ${bar(usage.sessionPercent)} ${padPct(usage.sessionPercent)} (resets ${resolveResetLabel(usage.sessionResetsAt, { timeZone })})`,
    `7-day:   ${bar(usage.weeklyPercent)} ${padPct(usage.weeklyPercent)} (resets ${resolveResetLabel(usage.weeklyResetsAt, { timeZone })})`,
  ];
  if (usage.fablePercent != null) {
    rows.push(`Fable:   ${bar(usage.fablePercent)} ${padPct(usage.fablePercent)} (resets ${resolveResetLabel(usage.fableResetsAt, { timeZone })})`);
  } else {
    // intentional em-dash spacer, NOT a reset label; keeps columns aligned
    rows.push(`Fable:   ${bar(0)} ${'—'.padStart(4)} ${NO_PER_MODEL_CAP}`);
  }
  return rows;
}

// Spend row(s): the ONE allowed exception. Unlimited -> single line.
// Limited -> spend bar line + optional "Resets: <abs> (computed)" line.
export function formatSpendRows(usage, opts = {}) {
  const { color = true, timeZone = DEFAULT_TZ } = opts;
  const { spendUsedMinor, spendLimitMinor, spendCurrency, spendExponent, spendPercent, spendResetsAt } = usage;
  const used = formatSpendAmount(spendUsedMinor, spendCurrency, spendExponent);
  if (spendLimitMinor == null) {
    return [`spend:   unlimited (${used} used)`];
  }
  const limit = formatSpendAmount(spendLimitMinor, spendCurrency, spendExponent);
  const rows = [`spend:   ${makeBar(spendPercent, { color })} ${spendPercent}%  (${used} / ${limit})`];
  if (spendResetsAt) {
    rows.push(`Resets:  ${formatAbsoluteReset(spendResetsAt, { timeZone })} (computed)`);
  }
  return rows;
}

// Dispatcher: error -> single "Usage: error (...)" line; spend meter ->
// formatSpendRows; else window rows. Returns string[] of un-indented body lines.
export function formatUsageBody(usage, opts = {}) {
  if (usage.error) return [`Usage: error (${usage.error})`];
  if (usage.meterType === 'spend') return formatSpendRows(usage, opts);
  return formatWindowRows(usage, opts);
}

// Deterministic display order: priority ascending (1 = highest), accounts with
// no priority last, ties broken by name.localeCompare. Pure; returns a new array.
export function sortAccountsForDisplay(accounts) {
  return [...accounts].sort((a, b) => {
    const pa = a.priority ?? Number.POSITIVE_INFINITY;
    const pb = b.priority ?? Number.POSITIVE_INFINITY;
    if (pa !== pb) return pa - pb;
    return a.name.localeCompare(b.name);
  });
}

// One account block: header line ("  <name><userInfo><priority><marker>") plus
// indented ("    ") body lines, joined by '\n'. userInfo is passed in
// PRE-FORMATTED (bin owns formatUserInfo, which depends on profile shape) so
// this module has zero coupling to the profile API.
export function formatAccountBlock({ name, userInfo = '', priority = null, usage, isBest = false }, opts = {}) {
  const marker = isBest ? ' <-- best' : '';
  const priLabel = priority != null ? ` (priority: ${priority})` : '';
  const header = `  ${name}${userInfo}${priLabel}${marker}`;
  const body = formatUsageBody(usage, opts).map((line) => `    ${line}`);
  return [header, ...body].join('\n');
}

// Full report as ONE newline-joined string. bin does: console.log(formatStatusReport(...)).
// Reproduces the current cmdStatus output structure: a trailing blank line after
// each account block; a "Not authenticated:" section listing
// "    <name> (<configDir>)" then a trailing blank line.
//   accounts: array of { name, priority, usage } (already usage-checked)
//   bestName: name of the best account (or undefined)
//   profileMap: { [name]: preFormattedUserInfoString }  (bin builds this via formatUserInfo)
//   unauthenticated: array of { name, configDir }
export function formatStatusReport({ accounts = [], bestName, profileMap = {}, unauthenticated = [] }, opts = {}) {
  const out = [];
  for (const account of sortAccountsForDisplay(accounts)) {
    out.push(formatAccountBlock({
      name: account.name,
      userInfo: profileMap[account.name] || '',
      priority: account.priority ?? null,
      usage: account.usage,
      isBest: account.name === bestName,
    }, opts));
    out.push(''); // trailing blank line after each block (matches current output)
  }
  if (unauthenticated.length > 0) {
    out.push('  Not authenticated:');
    for (const account of unauthenticated) {
      out.push(`    ${account.name} (${account.configDir})`);
    }
    out.push('');
  }
  return out.join('\n');
}
