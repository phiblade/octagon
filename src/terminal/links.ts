import { decodeHTMLStrict } from 'entities';
import type { Tokens } from 'marked';
import { clean } from './input.js';

export function webLink(token: Tokens.Link, previous?: string) {
  // An escaped Markdown link can still produce a bare URL inside ](...).
  if (token.autolink && previous?.endsWith('](')) return;
  const url = token.autolink ? token.href : decodeHTMLStrict(token.href);
  if (
    !token.text.trim() ||
    clean(url) !== url ||
    !/^https?:\/\/(?!\/)[^\\\s<>"`]+$/i.test(url)
  )
    return;
  const parsed = URL.parse(url);
  if (parsed && !parsed.username && !parsed.password) return url;
}
