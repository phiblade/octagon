import { Tokenizer, type Tokens } from 'marked';
import { lineWidth, wrapRuns, type Line } from './rich-text.js';
import { width } from './text.js';

// Keep sparse tables and repeated field names within a chat message's size
// budget. If layout would expand too far the caller shows the source instead.
const maxTableRows = 16_000;

// GFM accepts trailing prose as table rows and silently drops excess cells.
// Return those lines to the block lexer so none of a chat message disappears.
export class ChatTokenizer extends Tokenizer {
  override table(source: string) {
    const end = source.indexOf('\n');
    if (end > 0) {
      const columns = source.slice(0, end).split('|').length;
      if (columns > 8 && columns * source.split('\n').length > maxTableRows)
        throw new RangeError('Table too large to expand');
    }
    const table = super.table(source);
    if (!table) return;
    const lines = table.raw.split('\n');
    const spill = table.rows.findIndex((_, index) => {
      const line = lines[index + 2].trim();
      if (!line.includes('|') && table.header.length > 1) return true;
      const cells = line.replace(/^\||\|$/g, '').split(/(?<!\\)\|/);
      return cells.length > table.header.length;
    });
    if (spill >= 0) {
      table.rows.length = spill;
      table.raw = lines.slice(0, spill + 2).join('\n');
    }
    return table;
  }
}

function measure(cell: Line) {
  const text = cell.map((run) => run.text).join('');
  return Math.max(1, ...text.split('\n').map(width));
}

// Give short fields their natural width, then split the remaining space
// between the longer columns. Avoid squeezing prose into tiny fragments.
function columnWidths(natural: number[], columns: number) {
  let available = columns - 3 * (natural.length - 1);
  const sizes = [...natural];
  const order = sizes.map((_, i) => i).sort((a, b) => sizes[a] - sizes[b]);
  for (const [n, i] of order.entries()) {
    const share = Math.floor(available / (order.length - n));
    if (share < Math.min(9, sizes[i])) return;
    sizes[i] = Math.min(sizes[i], share);
    available -= sizes[i];
  }
  return sizes;
}

function records([header, ...rows]: Line[][], columns: number) {
  const result: Line[] = [];
  const keyWidth = Math.min(
    Math.floor(columns / 3),
    Math.max(...header.map(measure)),
  );
  const keys = header.map((cell, i) =>
    wrapRuns(
      cell.length ? cell : [{ text: 'Column ' + (i + 1), color: 'muted' }],
      keyWidth,
    ),
  );
  if (keys.reduce((n, key) => n + key.length, 0) * rows.length > maxTableRows)
    throw new RangeError('Table labels too large to repeat');
  for (const [index, cells] of rows.entries()) {
    if (index) result.push([{ text: '─'.repeat(columns), color: 'muted' }]);
    cells.forEach((cell, i) => {
      const values = wrapRuns(cell, columns - keyWidth - 3);
      for (let j = 0; j < Math.max(keys[i].length, values.length); j++) {
        const key = keys[i][j] ?? [];
        result.push([
          ...key,
          {
            text: ' '.repeat(keyWidth - lineWidth(key)) + ' │ ',
            color: 'muted',
          },
          ...(values[j] ?? []),
        ]);
      }
    });
  }
  if (!rows.length) return header.flatMap((cell) => wrapRuns(cell, columns));
  return result;
}

export function tableLines(
  rows: Line[][],
  align: Tokens.Table['align'],
  columns: number,
) {
  const natural = align.map((_, i) =>
    Math.max(...rows.map((row) => measure(row[i]))),
  );
  const sizes = columnWidths(natural, columns);
  if (!sizes) return records(rows, columns);
  const result: Line[] = [];
  for (const [index, row] of rows.entries()) {
    const cells = row.map((cell, i) => wrapRuns(cell, sizes[i]));
    const height = Math.max(...cells.map((cell) => cell.length));
    for (let j = 0; j < height; j++) {
      const line: Line = [];
      cells.forEach((cell, i) => {
        const content = cell[j] ?? [];
        const gap = sizes[i] - lineWidth(content);
        const before =
          align[i] === 'right'
            ? gap
            : align[i] === 'center'
              ? Math.floor(gap / 2)
              : 0;
        if (i) line.push({ text: ' │ ', color: 'muted' });
        if (before) line.push({ text: ' '.repeat(before) });
        line.push(...content);
        if (gap > before) line.push({ text: ' '.repeat(gap - before) });
      });
      result.push(line);
    }
    if (index === 0)
      result.push([
        { text: sizes.map((n) => '─'.repeat(n)).join('─┼─'), color: 'muted' },
      ]);
  }
  return result;
}
