// Old parts retain their original layout for reconciliation and history.
const currentFrame = 1;

const maxLength = 2000;
const terminator = '\u2060';
const gutter = '│ ';
const lineBreak = /\r\n|[\r\n\v\f\u0085\u2028\u2029]/gu;

export interface Boundaries {
  starts_at: number;
  ends_at: number;
  terminated: number;
  frame: number;
}

function header(sender: string, frame: number) {
  return frame === 0 ? '@' + sender + ': ' : '**`@' + sender + '`**\n' + gutter;
}

function quote(text: string) {
  return text.replace(lineBreak, '$&' + gutter);
}

export function renderPart(
  sender: string,
  text: string,
  part: Boundaries,
): string {
  const raw = text.slice(part.starts_at, part.ends_at);
  return (
    header(sender, part.frame) +
    (part.frame ? quote(raw) : raw) +
    (part.terminated ? terminator : '')
  );
}

export function decodePart(sender: string, text: string, part: Boundaries) {
  const prefix = header(sender, part.frame);
  if (!text.startsWith(prefix)) return undefined;
  const end =
    part.terminated && text.endsWith(terminator)
      ? -terminator.length
      : undefined;
  const body = text.slice(prefix.length, end);
  return part.frame
    ? body.replace(/(\r\n|[\r\n\v\f\u0085\u2028\u2029])│ /gu, '$1')
    : body;
}

/** Keep UTF-16 pairs and CRLF together. Count the attribution and line markers on the wire. */
export function* splitParts(
  sender: string,
  text: string,
  start = 0,
): Generator<Boundaries> {
  const capacity =
    maxLength - header(sender, currentFrame).length - terminator.length;
  if (capacity < 4) throw new Error('Room publication sender is invalid');
  let end = start;
  let used = 0;
  const part = () => ({
    starts_at: start,
    ends_at: end,
    frame: currentFrame,
    terminated: Number(/\s$/u.test(text.slice(start, end))),
  });
  for (const [unit] of text.slice(start).matchAll(/\r\n|./gsu)) {
    const size = quote(unit).length;
    if (used + size > capacity) {
      yield part();
      start = end;
      used = 0;
    }
    used += size;
    end += unit.length;
  }
  if (end > start) yield part();
}
