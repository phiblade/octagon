// Old parts retain their original layout for reconciliation and history.
const legacyGutterFrame = 1;
const currentFrame = 2;

const maxLength = 2000;
const terminator = '\u2060';

export interface Boundaries {
  starts_at: number;
  ends_at: number;
  terminated: number;
  frame: number;
}

function header(sender: string, frame: number) {
  if (frame === 0) return '@' + sender + ': ';
  return (
    '**`@' + sender + '`**\n' + (frame === legacyGutterFrame ? '│ ' : '>>> ')
  );
}

export function renderPart(
  sender: string,
  text: string,
  part: Boundaries,
): string {
  const raw = text.slice(part.starts_at, part.ends_at);
  return (
    header(sender, part.frame) +
    (part.frame === legacyGutterFrame
      ? raw.replace(/\r\n|[\r\n\v\f\u0085\u2028\u2029]/gu, '$&│ ')
      : raw) +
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
  return part.frame === legacyGutterFrame
    ? body.replace(/(\r\n|[\r\n\v\f\u0085\u2028\u2029])│ /gu, '$1')
    : body;
}

/** Keep UTF-16 pairs and CRLF together. Each Discord post gets one multiline quote. */
export function* splitParts(
  sender: string,
  text: string,
  start = 0,
): Generator<Boundaries> {
  const capacity = maxLength - header(sender, currentFrame).length;
  if (capacity < 2 + terminator.length)
    throw new Error('Channel publication sender is invalid');
  let end = start;
  let terminated = 0;
  const part = () => ({
    starts_at: start,
    ends_at: end,
    frame: currentFrame,
    terminated,
  });
  for (const [unit] of text.slice(start).matchAll(/\r\n|./gsu)) {
    const needsTerminator = /\s/u.test(unit);
    const size = unit.length + (needsTerminator ? terminator.length : 0);
    if (end - start + size > capacity) {
      yield part();
      start = end;
    }
    end += unit.length;
    terminated = Number(needsTerminator);
  }
  if (end > start) yield part();
}
