/**
 * Box-drawing table renderer for terminal output.
 *
 * Display-width aware (emoji and other wide glyphs count as 2 columns, ANSI
 * color codes count as 0), wraps cell text to each column's width, and supports
 * multi-line cells (embedded "\n"). Used by the `status` dashboard.
 */

/** Visible width of a string: strips ANSI, counts emoji/wide glyphs as 2. */
export function displayWidth(str) {
  const s = String(str).replace(/\x1b\[[0-9;]*m/g, '');
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp === 0xfe0f) continue; // variation selector — zero width
    if (cp >= 0x1f000 || (cp >= 0x2600 && cp <= 0x27bf)) w += 2;
    else w += 1;
  }
  return w;
}

/** Wrap text to a column width, honoring existing newlines and hard-breaking long tokens. */
export function wrapCell(text, width) {
  const out = [];
  for (const para of String(text).split('\n')) {
    const words = para.split(/\s+/).filter((w) => w.length);
    if (!words.length) { out.push(''); continue; }
    let line = '';
    for (let word of words) {
      while (displayWidth(word) > width) {
        let take = '';
        for (const ch of word) {
          if (displayWidth(take + ch) > width) break;
          take += ch;
        }
        if (line) { out.push(line); line = ''; }
        out.push(take);
        word = word.slice(take.length);
      }
      if (!line) line = word;
      else if (displayWidth(`${line} ${word}`) <= width) line += ` ${word}`;
      else { out.push(line); line = word; }
    }
    if (line) out.push(line);
  }
  return out.length ? out : [''];
}

/** Pad a string to a visible width with the given alignment ('left'|'center'|'right'). */
export function padCell(s, width, align = 'left') {
  const gap = width - displayWidth(s);
  if (gap <= 0) return s;
  if (align === 'center') {
    const left = Math.floor(gap / 2);
    return ' '.repeat(left) + s + ' '.repeat(gap - left);
  }
  if (align === 'right') return ' '.repeat(gap) + s;
  return s + ' '.repeat(gap);
}

/**
 * Render a box-drawing table.
 * @param {Array<{header:string,width:number,align?:string,headerAlign?:string}>} columns
 * @param {string[][]} rows - each cell may contain newlines; cells wrap to column width.
 * @returns {string}
 */
export function makeTable(columns, rows) {
  const rule = (l, m, r) => l + columns.map((c) => '─'.repeat(c.width + 2)).join(m) + r;
  const renderRow = (cells, alignOf) => {
    const colLines = cells.map((cell, i) => wrapCell(cell, columns[i].width));
    const height = Math.max(...colLines.map((ls) => ls.length));
    const lines = [];
    for (let r = 0; r < height; r++) {
      const parts = columns.map((c, i) => ` ${padCell(colLines[i][r] ?? '', c.width, alignOf(c))} `);
      lines.push(`│${parts.join('│')}│`);
    }
    return lines.join('\n');
  };

  const out = [rule('┌', '┬', '┐')];
  out.push(renderRow(columns.map((c) => c.header), (c) => c.headerAlign || 'center'));
  out.push(rule('├', '┼', '┤'));
  rows.forEach((row, idx) => {
    out.push(renderRow(row, (c) => c.align || 'left'));
    if (idx < rows.length - 1) out.push(rule('├', '┼', '┤'));
  });
  out.push(rule('└', '┴', '┘'));
  return out.join('\n');
}
