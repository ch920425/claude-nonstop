import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  NOT_STARTED,
  NO_PER_MODEL_CAP,
  makeBar,
  padPct,
  formatAbsoluteReset,
  formatSpendAmount,
  resolveResetLabel,
  formatWindowRows,
  formatSpendRows,
  formatUsageBody,
  sortAccountsForDisplay,
  formatAccountBlock,
  formatStatusReport,
} from '../../../lib/status-format.js';

const ESC = '\x1b';
const hasAnsi = (s) => s.includes(ESC);

// Summer instant (PDT) and winter instant (PST), both real ISO strings.
const SUMMER_ISO = '2026-07-09T20:29:00Z';
const WINTER_ISO = '2026-01-15T20:29:00Z';

describe('constants', () => {
  it('NOT_STARTED and NO_PER_MODEL_CAP are the expected literals', () => {
    assert.equal(NOT_STARTED, 'not started');
    assert.equal(NO_PER_MODEL_CAP, '(no per-model cap)');
  });
});

describe('makeBar', () => {
  it('color:false yields a plain escape-free bar (green branch, <70)', () => {
    const bar = makeBar(50, { color: false });
    assert.ok(!hasAnsi(bar), 'no ANSI escapes');
    assert.equal(bar.length, 20);
  });

  it('percent 0 color:false -> all-empty plain bar', () => {
    const bar = makeBar(0, { color: false });
    assert.ok(!hasAnsi(bar));
    assert.equal(bar, '░'.repeat(20));
  });

  it('percent 50 color:true -> green branch', () => {
    const bar = makeBar(50, { color: true });
    assert.ok(bar.startsWith('\x1b[32m'));
    assert.ok(bar.endsWith('\x1b[0m'));
  });

  it('percent 70 color:true -> yellow branch (>=70 boundary)', () => {
    assert.ok(makeBar(70, { color: true }).startsWith('\x1b[33m'));
  });

  it('percent 94 color:true -> yellow branch upper edge', () => {
    assert.ok(makeBar(94, { color: true }).startsWith('\x1b[33m'));
  });

  it('percent 95 color:true -> red branch (>=95 boundary)', () => {
    assert.ok(makeBar(95, { color: true }).startsWith('\x1b[31m'));
  });

  it('percent 100 color:true -> red branch, fully filled no empty blocks', () => {
    const bar = makeBar(100, { color: true });
    assert.ok(bar.startsWith('\x1b[31m'));
    assert.ok(!bar.includes('░'));
    assert.ok(bar.includes('█'.repeat(20)));
  });

  it('width override changes filled+empty count', () => {
    const bar = makeBar(50, { width: 10, color: false });
    assert.equal(bar.length, 10);
    assert.equal(bar, '█'.repeat(5) + '░'.repeat(5));
  });

  it('default options (no arg object) still colors', () => {
    assert.ok(hasAnsi(makeBar(10)));
  });
});

describe('padPct', () => {
  it('right-aligns to width 4', () => {
    assert.equal(padPct(0), '  0%');
    assert.equal(padPct(33), ' 33%');
    assert.equal(padPct(100), '100%');
    for (const p of [0, 33, 100]) assert.equal(padPct(p).length, 4);
  });
});

describe('formatAbsoluteReset', () => {
  it('valid summer ISO -> PDT', () => {
    assert.ok(formatAbsoluteReset(SUMMER_ISO).includes('PDT'));
  });

  it('valid winter ISO -> PST (DST branch)', () => {
    assert.ok(formatAbsoluteReset(WINTER_ISO).includes('PST'));
  });

  it('injected timeZone override reflects the zone (proves tz injectable)', () => {
    const eastern = formatAbsoluteReset(SUMMER_ISO, { timeZone: 'America/New_York' });
    assert.ok(eastern.includes('EDT'));
    assert.ok(!eastern.includes('PDT'));
  });

  it('unparseable string -> returned unchanged (isNaN branch)', () => {
    assert.equal(formatAbsoluteReset('not-a-date'), 'not-a-date');
  });

  it('input that makes Intl throw -> catch branch returns input', () => {
    // An invalid IANA zone forces Intl.DateTimeFormat to throw.
    assert.equal(formatAbsoluteReset(SUMMER_ISO, { timeZone: 'Not/AZone' }), SUMMER_ISO);
  });
});

describe('formatSpendAmount', () => {
  it('(64913,USD,2) -> $649.13', () => {
    assert.equal(formatSpendAmount(64913, 'USD', 2), '$649.13');
  });

  it('(5000,JPY,0) -> 0-decimal yen (exponent branch)', () => {
    const out = formatSpendAmount(5000, 'JPY', 0);
    assert.ok(out.includes('5,000') || out.includes('5000'));
    assert.ok(!out.includes('.'));
  });

  it('non-number amount -> em dash (early-return branch)', () => {
    assert.equal(formatSpendAmount(null), '—');
  });

  it('non-number exponent -> defaults to 2 (typeof exponent branch)', () => {
    assert.equal(formatSpendAmount(64913, 'USD', 'nope'), '$649.13');
  });

  it('invalid currency code -> catch branch, plain number + code', () => {
    // 'US' is not a valid 3-letter ISO 4217 code, so Intl.NumberFormat throws.
    const out = formatSpendAmount(64913, 'US', 2);
    assert.equal(out, '649.13 US');
  });

  it("empty currency defaults to USD (currency || 'USD' branch)", () => {
    assert.equal(formatSpendAmount(100, '', 2), '$1.00');
  });
});

describe('resolveResetLabel', () => {
  it('valid ISO -> delegates to formatAbsoluteReset', () => {
    assert.ok(resolveResetLabel(SUMMER_ISO).includes('PDT'));
  });

  it('null -> NOT_STARTED', () => {
    assert.equal(resolveResetLabel(null), NOT_STARTED);
  });

  it('undefined -> NOT_STARTED', () => {
    assert.equal(resolveResetLabel(undefined), NOT_STARTED);
  });

  it("'' empty string -> NOT_STARTED (empty-string branch)", () => {
    assert.equal(resolveResetLabel(''), NOT_STARTED);
  });

  it('unparseable non-null string -> raw string (not coerced)', () => {
    assert.equal(resolveResetLabel('garbage'), 'garbage');
  });
});

describe('formatWindowRows', () => {
  const full = {
    sessionPercent: 10, sessionResetsAt: SUMMER_ISO,
    weeklyPercent: 20, weeklyResetsAt: SUMMER_ISO,
    fablePercent: 30, fableResetsAt: SUMMER_ISO,
  };

  it('all resets present -> 3 rows in order 5-hour/7-day/Fable', () => {
    const rows = formatWindowRows(full, { color: false });
    assert.equal(rows.length, 3);
    assert.ok(rows[0].startsWith('5-hour:'));
    assert.ok(rows[1].startsWith('7-day:'));
    assert.ok(rows[2].startsWith('Fable:'));
    for (const r of rows) assert.ok(r.includes('(resets ') && r.includes('PDT'));
  });

  it('sessionResetsAt null -> 5-hour "(resets not started)"', () => {
    const rows = formatWindowRows({ ...full, sessionResetsAt: null }, { color: false });
    assert.ok(rows[0].includes(`(resets ${NOT_STARTED})`));
  });

  it('weeklyResetsAt null -> 7-day "(resets not started)"', () => {
    const rows = formatWindowRows({ ...full, weeklyResetsAt: null }, { color: false });
    assert.ok(rows[1].includes(`(resets ${NOT_STARTED})`));
  });

  it('fablePercent present but fableResetsAt null -> "(resets not started)" NOT no-cap', () => {
    const rows = formatWindowRows({ ...full, fableResetsAt: null }, { color: false });
    assert.ok(rows[2].includes(`(resets ${NOT_STARTED})`));
    assert.ok(!rows[2].includes(NO_PER_MODEL_CAP));
  });

  it('fablePercent present with reset -> "(resets <datetime>)"', () => {
    const rows = formatWindowRows(full, { color: false });
    assert.ok(rows[2].includes('(resets ') && rows[2].includes('PDT'));
  });

  it('fablePercent null (absent) -> Fable ends with no-cap, has spacer, no resets, 3 rows', () => {
    const rows = formatWindowRows({ ...full, fablePercent: null }, { color: false });
    assert.equal(rows.length, 3);
    assert.ok(rows[2].endsWith(NO_PER_MODEL_CAP));
    assert.ok(rows[2].includes('—'));
    assert.ok(!rows[2].includes('resets'));
  });

  it('color:false -> no ANSI escapes in any row', () => {
    const rows = formatWindowRows(full, { color: false });
    for (const r of rows) assert.ok(!hasAnsi(r));
  });

  it('default opts (color on) -> ANSI present', () => {
    const rows = formatWindowRows(full);
    assert.ok(rows.some(hasAnsi));
  });
});

describe('formatSpendRows', () => {
  const limited = {
    spendUsedMinor: 64913, spendLimitMinor: 100000,
    spendCurrency: 'USD', spendExponent: 2, spendPercent: 65,
    spendResetsAt: SUMMER_ISO,
  };

  it('unlimited (limit null) -> single line, no Resets', () => {
    const rows = formatSpendRows({ ...limited, spendLimitMinor: null }, { color: false });
    assert.equal(rows.length, 1);
    assert.ok(rows[0].startsWith('spend:   unlimited ('));
    assert.ok(rows[0].includes('used)'));
  });

  it('limited with spendResetsAt -> 2 lines, second is Resets (computed)', () => {
    const rows = formatSpendRows(limited, { color: false });
    assert.equal(rows.length, 2);
    assert.ok(rows[0].includes('($649.13 / $1,000.00)'));
    assert.ok(rows[1].startsWith('Resets:  ') && rows[1].endsWith('(computed)'));
  });

  it('limited without spendResetsAt -> 1 line (no Resets branch)', () => {
    const rows = formatSpendRows({ ...limited, spendResetsAt: null }, { color: false });
    assert.equal(rows.length, 1);
  });

  it('color:false -> no ANSI escapes', () => {
    const rows = formatSpendRows(limited, { color: false });
    for (const r of rows) assert.ok(!hasAnsi(r));
  });

  it('default opts (color on) -> ANSI present in bar', () => {
    const rows = formatSpendRows(limited);
    assert.ok(hasAnsi(rows[0]));
  });
});

describe('formatUsageBody', () => {
  it('error set -> single Usage: error line', () => {
    const rows = formatUsageBody({ error: 'HTTP 401' });
    assert.deepEqual(rows, ['Usage: error (HTTP 401)']);
  });

  it("meterType 'spend' -> routes to formatSpendRows", () => {
    const rows = formatUsageBody({
      meterType: 'spend', spendUsedMinor: 100, spendLimitMinor: null,
      spendCurrency: 'USD', spendExponent: 2,
    }, { color: false });
    assert.ok(rows[0].startsWith('spend:   unlimited'));
  });

  it('window meter (default) -> routes to formatWindowRows', () => {
    const rows = formatUsageBody({
      sessionPercent: 0, sessionResetsAt: null,
      weeklyPercent: 0, weeklyResetsAt: null,
      fablePercent: null,
    }, { color: false });
    assert.equal(rows.length, 3);
    assert.ok(rows[0].startsWith('5-hour:'));
  });
});

describe('sortAccountsForDisplay', () => {
  it('mixed priorities -> ascending', () => {
    const out = sortAccountsForDisplay([
      { name: 'b', priority: 2 },
      { name: 'a', priority: 1 },
    ]);
    assert.deepEqual(out.map((a) => a.name), ['a', 'b']);
  });

  it('null/undefined priority sorted last (POSITIVE_INFINITY branch, both operands)', () => {
    // Two unprioritized accounts force the comparator to evaluate the
    // `?? POSITIVE_INFINITY` fallback on BOTH a.priority and b.priority, and a
    // prioritized account in the middle exercises the mixed comparison too.
    const out = sortAccountsForDisplay([
      { name: 'zeta' },
      { name: 'alpha' },
      { name: 'p1', priority: 1 },
    ]);
    assert.deepEqual(out.map((a) => a.name), ['p1', 'alpha', 'zeta']);
  });

  it('equal priority -> tie broken by name.localeCompare', () => {
    const out = sortAccountsForDisplay([
      { name: 'zed', priority: 1 },
      { name: 'alpha', priority: 1 },
    ]);
    assert.deepEqual(out.map((a) => a.name), ['alpha', 'zed']);
  });

  it('does not mutate input array', () => {
    const input = [{ name: 'b', priority: 2 }, { name: 'a', priority: 1 }];
    const copy = [...input];
    sortAccountsForDisplay(input);
    assert.deepEqual(input, copy);
  });
});

describe('formatAccountBlock', () => {
  const usage = {
    sessionPercent: 0, sessionResetsAt: null,
    weeklyPercent: 0, weeklyResetsAt: null,
    fablePercent: null,
  };

  it('isBest true -> header contains best marker', () => {
    const block = formatAccountBlock({ name: 'x', usage, isBest: true }, { color: false });
    assert.ok(block.split('\n')[0].includes(' <-- best'));
  });

  it('isBest false -> no best marker', () => {
    const block = formatAccountBlock({ name: 'x', usage, isBest: false }, { color: false });
    assert.ok(!block.includes(' <-- best'));
  });

  it('priority != null -> header contains (priority: N)', () => {
    const block = formatAccountBlock({ name: 'x', usage, priority: 3 }, { color: false });
    assert.ok(block.split('\n')[0].includes('(priority: 3)'));
  });

  it('priority null -> no priority label', () => {
    const block = formatAccountBlock({ name: 'x', usage, priority: null }, { color: false });
    assert.ok(!block.includes('(priority:'));
  });

  it('userInfo default "" -> header has no identity segment; body 4-space indented', () => {
    const block = formatAccountBlock({ name: 'x', usage }, { color: false });
    const lines = block.split('\n');
    assert.equal(lines[0], '  x');
    for (const l of lines.slice(1)) assert.ok(l.startsWith('    '));
  });

  it('userInfo provided -> included in header', () => {
    const block = formatAccountBlock({ name: 'x', userInfo: ' (me)', usage }, { color: false });
    assert.ok(block.split('\n')[0].includes(' (me)'));
  });
});

describe('formatStatusReport', () => {
  const usage = {
    sessionPercent: 0, sessionResetsAt: null,
    weeklyPercent: 0, weeklyResetsAt: null,
    fablePercent: null,
  };

  it('multiple accounts -> sorted, each block followed by blank line', () => {
    const report = formatStatusReport({
      accounts: [
        { name: 'b', priority: 2, usage },
        { name: 'a', priority: 1, usage },
      ],
    }, { color: false });
    const lines = report.split('\n');
    assert.equal(lines[0], '  a (priority: 1)');
    // block a = header + 3 body lines, then blank
    assert.equal(lines[4], '');
    assert.equal(lines[5], '  b (priority: 2)');
  });

  it('unauthenticated non-empty -> Not authenticated section + trailing blank', () => {
    const report = formatStatusReport({
      accounts: [],
      unauthenticated: [{ name: 'u', configDir: '/tmp/u' }],
    });
    const lines = report.split('\n');
    assert.equal(lines[0], '  Not authenticated:');
    assert.equal(lines[1], '    u (/tmp/u)');
    assert.equal(lines[2], '');
  });

  it('unauthenticated empty -> no Not authenticated section', () => {
    const report = formatStatusReport({
      accounts: [{ name: 'a', priority: 1, usage }],
    }, { color: false });
    assert.ok(!report.includes('Not authenticated'));
  });

  it('both empty -> returns empty string (bin can skip printing)', () => {
    assert.equal(formatStatusReport({ accounts: [], unauthenticated: [] }), '');
  });

  it('bestName matches one account -> only that block has best marker', () => {
    const report = formatStatusReport({
      accounts: [
        { name: 'a', priority: 1, usage },
        { name: 'b', priority: 2, usage },
      ],
      bestName: 'b',
    }, { color: false });
    const blocks = report.split('\n\n');
    const aBlock = blocks.find((b) => b.startsWith('  a'));
    const bBlock = blocks.find((b) => b.startsWith('  b'));
    assert.ok(!aBlock.includes(' <-- best'));
    assert.ok(bBlock.includes(' <-- best'));
  });

  it('profileMap supplies pre-formatted userInfo', () => {
    const report = formatStatusReport({
      accounts: [{ name: 'a', priority: 1, usage }],
      profileMap: { a: ' (me@x.com)' },
    }, { color: false });
    assert.ok(report.split('\n')[0].includes(' (me@x.com)'));
  });

  it('account with no priority field -> block omits priority label (?? null branch)', () => {
    const report = formatStatusReport({
      accounts: [{ name: 'a', usage }],
    }, { color: false });
    assert.ok(!report.includes('(priority:'));
  });

  it('default opts (no opts arg) -> still produces colored output', () => {
    const report = formatStatusReport({
      accounts: [{ name: 'a', priority: 1, usage }],
    });
    assert.ok(hasAnsi(report));
  });
});
