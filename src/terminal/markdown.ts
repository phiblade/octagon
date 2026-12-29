import { decodeHTMLStrict } from 'entities';
import { Lexer, type MarkedToken, type Token, type Tokens } from 'marked';
import { codeLines } from './code.js';
import { clean } from './input.js';
import { webLink } from './links.js';
import { wrapRuns, type Line } from './rich-text.js';
import { markdownStyles, type Style } from './theme.js';
import { ChatTokenizer, tableLines } from './table.js';
import { width } from './text.js';

// The tokenizer produces only built-in token types.
function lex(source: string) {
  return Lexer.lex(source, {
    gfm: true,
    breaks: true,
    tokenizer: new ChatTokenizer(),
  }) as MarkedToken[];
}

// Parse only the transcript. Keep links in source order even when wrapping
// or rearranging a table for a narrow terminal.
export function renderMarkdown(raw: string, columns: number) {
  const source = clean(raw);
  const urls: string[] = [];

  function inline(tokens: Token[], style: Style): Line {
    const runs: Line = [];
    for (const [i, token] of (tokens as MarkedToken[]).entries()) {
      switch (token.type) {
        case 'strong':
        case 'em':
        case 'del':
          runs.push(
            ...inline(token.tokens, {
              ...style,
              ...markdownStyles[token.type],
            }),
          );
          break;
        case 'codespan':
          runs.push({
            ...style,
            text: clean(token.text),
            ...markdownStyles.code,
          });
          break;
        case 'link': {
          const url = webLink(token, tokens[i - 1]?.raw);
          if (!url) {
            runs.push({ ...style, text: token.raw });
            break;
          }
          const label = token.autolink
            ? [{ ...style, text: token.text }]
            : inline(token.tokens, style);
          urls.push(url);
          for (const run of label)
            runs.push({ ...run, ...markdownStyles.link, url });
          break;
        }
        case 'image':
          runs.push({
            ...style,
            color: 'secondary',
            text: '[Image · ' + clean(token.text || 'no description') + ']',
          });
          break;
        case 'br':
          runs.push({ text: '\n' });
          break;
        case 'html':
          runs.push({
            ...style,
            text: /^<br\s*\/?>$/i.test(token.raw) ? '\n' : token.raw,
          });
          break;
        case 'text':
          // Decode once, then strip any controls introduced by entities.
          runs.push({ ...style, text: clean(decodeHTMLStrict(token.raw)) });
          break;
        case 'escape':
          runs.push({ ...style, text: token.text });
          break;
        case 'checkbox':
          break; // Task state is rendered by the list marker.
        default:
          runs.push({ ...style, text: token.raw });
      }
    }
    return runs;
  }

  function table(token: Tokens.Table, size: number, style: Style) {
    const cells = [token.header, ...token.rows].map((row) =>
      row.map((cell) =>
        inline(
          cell.tokens,
          cell.header ? { ...style, ...markdownStyles.header } : style,
        ),
      ),
    );
    return tableLines(cells, token.align, size);
  }

  function blocks(tokens: Token[], size: number, style: Style): Line[] {
    const lines: Line[] = [];
    for (const token of tokens as MarkedToken[]) {
      if (size < 12) {
        lines.push(
          ...wrapRuns([{ text: token.raw.trimEnd(), ...style }], size),
        );
        continue;
      }
      switch (token.type) {
        case 'heading':
          lines.push(
            ...wrapRuns(
              inline(token.tokens, {
                ...style,
                ...markdownStyles.headings[token.depth - 1],
              }),
              size,
            ),
          );
          break;
        case 'paragraph':
        case 'text':
          lines.push(...wrapRuns(inline(token.tokens ?? [token], style), size));
          break;
        case 'space': {
          const breaks = token.raw.split('\n').length - 1;
          for (let n = 1; n < breaks; n++) lines.push([]);
          break;
        }
        case 'hr':
          lines.push([{ text: '─'.repeat(size), color: 'muted' }]);
          break;
        case 'blockquote':
          for (const line of blocks(token.tokens, size - 2, { color: 'quote' }))
            lines.push([{ text: '│ ', color: 'accent' }, ...line]);
          break;
        case 'list':
          for (const [index, item] of token.items.entries()) {
            if (index && token.loose) lines.push([]);
            const marker = item.task
              ? item.checked
                ? '☑ '
                : '☐ '
              : token.ordered
                ? Number(token.start) + index + '. '
                : '• ';
            const indent = width(marker);
            const body = blocks(item.tokens, size - indent, style);
            if (!body.length) body.push([]);
            body.forEach((line, i) =>
              lines.push([
                {
                  text: i ? ' '.repeat(indent) : marker,
                  color: item.checked ? 'accent' : 'info',
                },
                ...line,
              ]),
            );
          }
          break;
        case 'code': {
          const info = clean(token.lang ?? '').trim();
          // Agents sometimes put an entire Markdown table in a Markdown fence.
          if (/^(md|markdown)$/i.test(info)) {
            const inner = lex(token.text.trim());
            if (inner.length === 1 && inner[0].type === 'table') {
              lines.push(...table(inner[0], size, style));
              break;
            }
          }
          lines.push(...codeLines(clean(token.text), info, size));
          break;
        }
        case 'table':
          lines.push(...table(token, size, style));
          break;
        case 'def':
        case 'checkbox':
          break;
        default:
          lines.push(
            ...wrapRuns([{ ...style, text: token.raw.trimEnd() }], size),
          );
      }
    }
    return lines;
  }

  const plain = () => ({
    rows: wrapRuns([{ text: source }], columns),
    urls: [] as string[],
  });
  try {
    const rows = blocks(lex(source), columns, {});
    return rows.length ? { rows, urls } : plain();
  } catch {
    // Deeply nested input or a parser failure must not break chat.
    return plain();
  }
}
