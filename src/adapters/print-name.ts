import { createHash } from 'node:crypto';

// Studio limits the project name to 100. Leave space for the operation tag and
// ".gcode" even when the original filename contains multibyte characters.
export function printName(filename: string) {
  const safe = filename
    .normalize('NFC')
    .replace(/[^\p{L}\p{N} ._()-]/gu, '_')
    .replace(/^[. ]+|[. ]+$/g, '');
  const extension = safe.match(/\.(?:stl|stp|step)$/i)?.[0] ?? '';
  let stem = '';
  for (const char of safe.slice(0, safe.length - extension.length)) {
    if (Buffer.byteLength(stem + char + extension) > 80) break;
    stem += char;
  }
  return (stem.trimEnd() || 'model') + extension;
}

export function studioJobName(filename: string, operationId: string) {
  // Two prints of the same file must never accept each other's cloud report.
  const tag = createHash('sha256').update(operationId).digest('base64url').slice(0, 12);
  return `${printName(filename)}-${tag}`;
}
