import stringWidth from 'string-width';
import { clean } from './input.js';
import type { ChatSnapshot } from '../chat-types.js';

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export const width = (s: string) =>
  /^[ -~]*$/.test(s) ? s.length : stringWidth(s);

export function previous(s: string, i: number) {
  return segmenter.segment(s).containing(i - 1)?.index ?? 0;
}

export function next(s: string, i: number) {
  return i + (segmenter.segment(s).containing(i)?.segment.length ?? 0);
}

export function fit(input: string, cells: number) {
  const text = clean(input).replaceAll('\n', ' ');
  if (cells <= 0) return '';
  if (width(text) <= cells) return text;
  let used = 0;
  for (const { index, segment } of segmenter.segment(text)) {
    used += width(segment);
    if (used >= cells) return text.slice(0, index) + '…';
  }
  return text;
}

export function wrap(s: string, columns: number) {
  const rows: { text: string; offset: number }[] = [];
  let offset = 0;
  for (const line of s.split('\n')) {
    let start = 0;
    let used = 0;
    let space = 0;
    for (const { segment, index } of segmenter.segment(line)) {
      const w = width(segment);
      if (used + w > columns && index > start) {
        const end = space > start ? space : index;
        rows.push({ text: line.slice(start, end), offset: start + offset });
        start = end;
        used = width(line.slice(start, index));
        // A wide grapheme may still overflow the remaining word after a space.
        if (used + w > columns && index > start) {
          rows.push({ text: line.slice(start, index), offset: start + offset });
          start = index;
          used = 0;
        }
      }
      used += w;
      if (segment === ' ') space = index + 1;
    }
    rows.push({ text: line.slice(start), offset: offset + start });
    offset += line.length + 1;
  }
  return rows;
}

export function members(snapshot: ChatSnapshot, address: string) {
  const channel = snapshot.channels.find(
    (channel) => '#' + channel.id === address,
  );
  return snapshot.contacts.filter(
    (c) => c.writable && channel?.members.includes(c.id),
  );
}

/** Only intentional, unquoted @addresses in native channels become structured mentions. */
export function targets(snapshot: ChatSnapshot, address: string, body: string) {
  const names = new Set<string>();
  const eligible = members(snapshot, address);
  let wake = address.startsWith('@');
  if (
    snapshot.channels.find((channel) => '#' + channel.id === address)?.mentions
  ) {
    const text = body
      .replace(/^`{3}[^]*?(?:^`{3}|(?![^]))/gm, ' ')
      .replace(/^\s*>.*$/gm, ' ')
      .replace(/`[^`\n]*`|https?:\/\/\S+/gi, ' ');
    for (const [, name] of text.matchAll(
      /(?:^|[\s([{])@([a-z][a-z0-9_]*)(?![\w-])/gi,
    )) {
      const alias = name.toLowerCase();
      const group = alias === 'everyone' || alias === 'here';
      const matches = eligible.filter((c) =>
        group
          ? c.kind === 'agent' && (alias === 'everyone' || c.active)
          : c.id === alias,
      );
      if (!matches.length)
        throw new Error(
          alias === 'here'
            ? 'No agent here is known to be running.'
            : 'Cannot address @' +
                alias +
                ' here. Escape with \\@ for literal text.',
        );
      for (const c of matches) names.add('@' + c.id);
      if (alias !== 'here') wake = true;
    }
  }
  return { mentions: [...names], wake };
}
