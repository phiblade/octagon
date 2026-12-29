export class SafeDiagnosticError extends Error {}

function safeToken(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const token = String(value);
  return /^[A-Za-z0-9_.:-]{1,128}$/.test(token) ? token : undefined;
}

/** Extract only transport metadata, never a provider message or response body. */
export function externalErrorMetadata(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const value = error as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof value.status === 'number' && Number.isSafeInteger(value.status))
    parts.push(`HTTP ${value.status}`);
  const code = safeToken(value.code);
  if (code) parts.push(`code ${code}`);
  const request = safeToken(value.requestID ?? value.request_id);
  if (request) parts.push(`request ${request}`);
  const name = safeToken(
    (error as { constructor?: { name?: unknown } }).constructor?.name,
  );
  if (!parts.length && name && name !== 'Error') parts.push(name);
  return parts.length ? ` (${parts.join(', ')})` : '';
}

export function externalFailure(
  action: string,
  error: unknown,
): SafeDiagnosticError {
  return new SafeDiagnosticError(`${action}${externalErrorMetadata(error)}`);
}

/**
 * Preserve actionable errors produced by Octagon and the local OS without
 * allowing control characters to forge additional log lines.
 */
export function localFailure(
  action: string,
  error: unknown,
): SafeDiagnosticError {
  const raw = error instanceof Error ? error.message : '';
  const detail =
    Array.from(raw, (character) => {
      const code = character.codePointAt(0)!;
      return code <= 0x1f || code === 0x7f ? ' ' : character;
    })
      .join('')
      .trim()
      .slice(0, 512) || 'unknown local failure';
  return new SafeDiagnosticError(`${action}: ${detail}`);
}
