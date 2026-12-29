import { common, createLowlight } from 'lowlight';
import { wrapRuns, lineWidth, type Line } from './rich-text.js';
import { syntaxColors, type Color } from './theme.js';
import { fit } from './text.js';

const highlighter = createLowlight(common);

// Use the highlighter's text nodes directly. Never emit HTML or ANSI from a message.
function highlight(text: string, language: string): Line {
  if (language && highlighter.registered(language)) {
    try {
      const root = highlighter.highlight(language, text);
      const runs: Line = [];

      function visit(nodes: typeof root.children, color: Color) {
        for (const node of nodes) {
          if (node.type === 'text') runs.push({ text: node.value, color });
          else if (node.type === 'element') {
            const names = node.properties.className;
            const scope = Array.isArray(names)
              ? String(names[0]).replace(/^hljs-/, '')
              : '';
            visit(node.children, syntaxColors[scope] ?? color);
          }
        }
      }

      visit(root.children, 'text');
      return runs;
    } catch {
      // A grammar failure should leave the original code readable.
    }
  }
  return [{ text, color: 'text' }];
}

export function codeLines(text: string, info: string, columns: number) {
  const language = info.trim().split(/\s+/)[0].toLowerCase();
  const lines = wrapRuns(highlight(text, language), columns - 2);
  if (language)
    lines.unshift([
      { text: fit(language, columns - 2), color: 'secondary', italic: true },
    ]);
  return lines.map((line): Line => [
    { text: '│ ', color: 'secondary', bg: 'codeBackground' },
    ...line.map((part) => ({ ...part, bg: 'codeBackground' as const })),
    {
      text: ' '.repeat(Math.max(0, columns - 2 - lineWidth(line))),
      bg: 'codeBackground',
    },
  ]);
}
