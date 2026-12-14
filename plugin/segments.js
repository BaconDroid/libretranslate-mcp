/**
 * Code spans never reach the engine: measured 2026-12-13, it rewrites fences,
 * collapses tables and word-translates identifiers.
 */

const CODE_SPAN = /```[\s\S]*?```|`[^`\n]+`/gu;

export function splitSegments(text) {
  const segments = [];
  let cursor = 0;
  for (const match of text.matchAll(CODE_SPAN)) {
    const start = match.index;
    if (start > cursor) segments.push({ kind: "text", value: text.slice(cursor, start) });
    segments.push({ kind: "code", value: match[0] });
    cursor = start + match[0].length;
  }
  if (cursor < text.length) segments.push({ kind: "text", value: text.slice(cursor) });
  return segments;
}

export async function translateSegments(text, minChars, translate) {
  const segments = splitSegments(text);
  if (segments.every((segment) => segment.kind === "code")) return text;

  const parts = [];
  for (const segment of segments) {
    if (segment.kind === "code" || !segment.value.trim() || segment.value.trim().length < minChars) {
      parts.push(segment.value);
      continue;
    }
    parts.push(await translate(segment.value));
  }
  return parts.join("");
}
