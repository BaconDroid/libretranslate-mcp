/**
 * Code spans and table rows never reach the engine: measured 2026-12-13, it
 * rewrites fences, collapses tables and word-translates identifiers.
 */

const PROTECTED = /```[\s\S]*?```|`[^`\n]+`|^[ \t]*\|.*\|[ \t]*$/gmu;

export function splitSegments(text) {
  const segments = [];
  let cursor = 0;
  for (const match of text.matchAll(PROTECTED)) {
    const start = match.index;
    if (start > cursor) segments.push({ kind: "text", value: text.slice(cursor, start) });
    segments.push({ kind: "protected", value: match[0] });
    cursor = start + match[0].length;
  }
  if (cursor < text.length) segments.push({ kind: "text", value: text.slice(cursor) });
  return segments;
}

/**
 * A fragment the engine refuses (400 when langdetect cannot name a language) is
 * kept as it is: one bad fragment must not cancel the rest of the translation.
 */
export async function translateSegments(text, minChars, translate) {
  const segments = splitSegments(text);
  if (segments.every((segment) => segment.kind !== "text")) return text;

  const parts = [];
  for (const segment of segments) {
    if (segment.kind !== "text" || segment.value.trim().length < minChars) {
      parts.push(segment.value);
      continue;
    }
    try {
      parts.push(await translate(segment.value));
    } catch {
      parts.push(segment.value);
    }
  }
  return parts.join("");
}
