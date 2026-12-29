import { width, wrap } from './text.js';

import type { Style } from './theme.js';

export interface Run extends Style {
  text: string;
  url?: string;
}

export type Line = Run[];

export function lineWidth(line: Line) {
  return line.reduce((sum, run) => sum + width(run.text), 0);
}

// Wrap one continuous string so style boundaries don't become word breaks.
// Offsets are UTF-16 positions. Column measurements are terminal cells.
export function wrapRuns(runs: Line, columns: number): Line[] {
  let text = '';
  const ranges = runs.map((run) => {
    const start = text.length;
    text += run.text;
    return { start, end: text.length, run };
  });
  let first = 0;
  return wrap(text, columns).map(({ text, offset }) => {
    const row: Line = [];
    while (first < ranges.length && ranges[first].end <= offset) first++;
    for (let i = first; i < ranges.length; i++) {
      const { start, end, run } = ranges[i];
      if (start >= offset + text.length) break;
      const part = text.slice(Math.max(0, start - offset), end - offset);
      if (part) row.push({ ...run, text: part });
    }
    return row;
  });
}
