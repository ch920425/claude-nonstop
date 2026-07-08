#!/usr/bin/env node
// scripts/verify-status.js
// Deterministic self-test for the `claude-nonstop status` render layer.
//
// Renders lib/status-format.js against fixed fixtures (no network, no live
// clock) and asserts the status-table invariants from .ultracode-status-spec.md
// so a regression in ordering, reset labels, or row shape fails loudly in CI.
//
// Run: npm run status:verify   (exit 0 = all invariants hold, 1 = violation)
//
// This complements the unit tests: it exercises the whole report string the way
// the CLI prints it and pins the human-visible contract, not just per-function
// behavior.

import assert from 'node:assert/strict';
import {
  formatStatusReport,
  NOT_STARTED,
  NO_PER_MODEL_CAP,
} from '../lib/status-format.js';

// color:false keeps the output escape-free so string assertions are byte-stable.
const OPTS = { color: false };

// Fixtures deliberately cover every branch the invariants care about:
//  - out-of-order priorities + a no-priority account (ordering)
//  - resets_at present, resets_at null (NOT_STARTED), Fable present, Fable absent
//  - a spend-metered account (the one allowed exception)
//  - an error account (must not masquerade as a window account)
const FIXTURE = {
  accounts: [
    {
      name: 'zeta',
      priority: 2,
      usage: {
        sessionPercent: 0, sessionResetsAt: null,
        weeklyPercent: 10, weeklyResetsAt: '2026-07-09T20:29:00Z',
        fablePercent: null,
      },
    },
    {
      name: 'alpha',
      priority: 1,
      usage: {
        sessionPercent: 50, sessionResetsAt: '2026-07-09T20:29:00Z',
        weeklyPercent: 20, weeklyResetsAt: '2026-07-10T20:29:00Z',
        fablePercent: 30, fableResetsAt: null,
      },
    },
    {
      name: 'mid',
      priority: 1, // tie with alpha -> broken by name (alpha before mid)
      usage: {
        sessionPercent: 95, sessionResetsAt: '2026-07-09T20:29:00Z',
        weeklyPercent: 42, weeklyResetsAt: '2026-07-11T20:29:00Z',
        fablePercent: 60, fableResetsAt: '2026-07-12T20:29:00Z',
      },
    },
    {
      name: 'noprio',
      priority: null, // no priority -> sorts last
      usage: {
        sessionPercent: 5, sessionResetsAt: null,
        weeklyPercent: 5, weeklyResetsAt: null,
        fablePercent: 5, fableResetsAt: null,
      },
    },
    {
      name: 'ent',
      priority: 3,
      usage: {
        meterType: 'spend',
        spendUsedMinor: 64913, spendLimitMinor: 100000,
        spendCurrency: 'USD', spendExponent: 2,
        spendPercent: 65, spendResetsAt: '2026-08-01T00:00:00Z',
      },
    },
    {
      name: 'err',
      priority: 4,
      usage: { error: 'HTTP 401' },
    },
  ],
  bestName: 'alpha',
  profileMap: { alpha: ' (a@x.com)' },
  unauthenticated: [{ name: 'broke', configDir: '/tmp/broke' }],
};

const WINDOW_LABELS = ['5-hour:', '7-day:', 'Fable:'];

// A window account block must have exactly these three meter rows, in order.
function windowRowsOf(blockLines) {
  return blockLines.filter((l) => WINDOW_LABELS.some((lbl) => l.trimStart().startsWith(lbl)));
}

function run() {
  const report = formatStatusReport(FIXTURE, OPTS);
  const lines = report.split('\n');

  // --- Invariant 1: deterministic ordering (priority asc, tie by name, null last) ---
  const headerNames = lines
    .filter((l) => /^ {2}\S/.test(l) && !l.startsWith('  Not authenticated:'))
    .map((l) => l.trim().split(/[\s(]/)[0]);
  assert.deepEqual(
    headerNames,
    ['alpha', 'mid', 'zeta', 'ent', 'err', 'noprio'],
    `ordering violated: got ${JSON.stringify(headerNames)}`
  );

  // Split the report into per-account blocks keyed by header name.
  const blocks = {};
  let current = null;
  for (const line of lines) {
    if (/^ {2}\S/.test(line) && !line.startsWith('  Not authenticated:')) {
      current = line.trim().split(/[\s(]/)[0];
      blocks[current] = [line];
    } else if (line.startsWith('  Not authenticated:')) {
      current = null;
    } else if (current) {
      blocks[current].push(line);
    }
  }

  // --- Invariant 2: every window account has all 3 rows in the fixed order ---
  for (const name of ['alpha', 'mid', 'zeta', 'noprio']) {
    const rows = windowRowsOf(blocks[name]);
    const labels = rows.map((r) => r.trim().split(/\s+/)[0]);
    assert.deepEqual(
      labels,
      WINDOW_LABELS,
      `${name}: expected 3 window rows in order, got ${JSON.stringify(labels)}`
    );
  }

  // --- Invariant 3: no ACTIVE window row shows a bare em-dash reset ---
  // "(resets —)" is the exact regression this guards. An active row must resolve
  // to either an absolute datetime or the honest NOT_STARTED label. The only
  // legitimate em dash is the Fable-absent SPACER, which uses NO_PER_MODEL_CAP
  // (no "(resets ...)" clause at all).
  for (const name of ['alpha', 'mid', 'zeta', 'noprio']) {
    for (const row of windowRowsOf(blocks[name])) {
      assert.ok(
        !/\(resets\s+—\)/.test(row),
        `${name}: bare-dash active reset row: "${row.trim()}"`
      );
      if (/\(resets /.test(row)) {
        // An active reset clause must contain a real value: NOT_STARTED or a
        // datetime (which always contains a digit). Never empty, never a dash.
        const value = row.match(/\(resets (.+)\)/)[1];
        assert.ok(
          value === NOT_STARTED || /\d/.test(value),
          `${name}: non-deterministic reset value: "${value}"`
        );
      }
    }
  }

  // --- Invariant 4: Fable-absent uses the distinct (no per-model cap) label ---
  const zetaFable = windowRowsOf(blocks['zeta']).find((r) => r.trim().startsWith('Fable:'));
  assert.ok(
    zetaFable.includes(NO_PER_MODEL_CAP),
    `zeta Fable row should use "${NO_PER_MODEL_CAP}", got "${zetaFable.trim()}"`
  );
  assert.ok(
    !zetaFable.includes('(resets'),
    'Fable-absent row must not render a "(resets ...)" clause'
  );

  // --- Invariant 5: spend account is the ONE exception (no window rows) ---
  assert.equal(windowRowsOf(blocks['ent']).length, 0, 'spend account must not render window rows');
  assert.ok(
    blocks['ent'].some((l) => l.includes('spend:')),
    'spend account must render a spend row'
  );

  // --- Invariant 6: error account renders a single error line, not fake meters ---
  assert.equal(windowRowsOf(blocks['err']).length, 0, 'error account must not render window rows');
  assert.ok(
    blocks['err'].some((l) => l.includes('Usage: error (HTTP 401)')),
    'error account must render its error line'
  );

  // --- Invariant 7: exactly one "<-- best" marker, on the best account ---
  const bestMarkers = lines.filter((l) => l.includes('<-- best'));
  assert.equal(bestMarkers.length, 1, 'exactly one best marker expected');
  assert.ok(bestMarkers[0].trim().startsWith('alpha'), 'best marker must be on alpha');

  // --- Invariant 8: byte-for-byte determinism across repeated renders ---
  assert.equal(formatStatusReport(FIXTURE, OPTS), report, 'render must be deterministic');
}

try {
  run();
  console.log('status:verify OK — all status-table invariants hold');
} catch (err) {
  console.error('status:verify FAILED');
  console.error(err.message);
  process.exit(1);
}
