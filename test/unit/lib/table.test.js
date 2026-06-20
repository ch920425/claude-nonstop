import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { displayWidth, wrapCell, padCell, makeTable } from '../../../lib/table.js';

describe('table.displayWidth', () => {
  it('counts ASCII as 1 each', () => {
    assert.equal(displayWidth('hello'), 5);
  });
  it('ignores ANSI color codes', () => {
    assert.equal(displayWidth('\x1b[32mhi\x1b[0m'), 2);
  });
  it('counts emoji as width 2', () => {
    assert.equal(displayWidth('🟢'), 2);
    assert.equal(displayWidth('🟢 3%'), 5); // 2 + space + "3%"
  });
});

describe('table.wrapCell', () => {
  it('wraps on spaces to the width', () => {
    assert.deepEqual(wrapCell('spend 65% ($649.13 / $1,000.00)', 13),
      ['spend 65%', '($649.13 /', '$1,000.00)']);
  });
  it('honors existing newlines', () => {
    assert.deepEqual(wrapCell('default\n← best', 16), ['default', '← best']);
  });
  it('hard-breaks a token longer than the width', () => {
    const lines = wrapCell('abcdefghij', 4);
    assert.deepEqual(lines, ['abcd', 'efgh', 'ij']);
  });
  it('returns a single empty line for empty input', () => {
    assert.deepEqual(wrapCell('', 10), ['']);
  });
});

describe('table.padCell', () => {
  it('left-pads, right-pads, centers to the visible width', () => {
    assert.equal(padCell('hi', 6, 'left'), 'hi    ');
    assert.equal(padCell('hi', 6, 'right'), '    hi');
    assert.equal(padCell('hi', 6, 'center'), '  hi  ');
  });
  it('accounts for emoji width when padding', () => {
    // "🟢" is width 2, so to fill width 5 it needs 3 trailing spaces.
    assert.equal(padCell('🟢', 5, 'left'), '🟢   ');
  });
  it('does not truncate content wider than the column', () => {
    assert.equal(padCell('toolong', 3), 'toolong');
  });
});

describe('table.makeTable', () => {
  const columns = [
    { header: 'A', width: 4, align: 'left' },
    { header: 'B', width: 6, align: 'left' },
  ];

  it('renders a bordered grid with all rows', () => {
    const out = makeTable(columns, [['x', 'y'], ['zz', 'ww']]);
    const lines = out.split('\n');
    assert.ok(lines[0].startsWith('┌') && lines[0].endsWith('┐'));
    assert.ok(lines.at(-1).startsWith('└') && lines.at(-1).endsWith('┘'));
    assert.ok(out.includes('│ x    │ y      │'));
    assert.ok(out.includes('├'), 'has a separator between header and rows');
  });

  it('every rendered line has identical visible width', () => {
    const out = makeTable(columns, [['multi word cell', 'b'], ['c', 'd']]);
    const widths = new Set(out.split('\n').map((l) => displayWidth(l)));
    assert.equal(widths.size, 1, 'all lines align to the same width');
  });

  it('grows row height to fit wrapped/multi-line cells', () => {
    const out = makeTable(columns, [['aaaa bbbb', 'x']]);
    // "aaaa bbbb" wraps to 2 lines in a width-4 column
    assert.ok(out.includes('│ aaaa │'));
    assert.ok(out.includes('│ bbbb │'));
  });
});
