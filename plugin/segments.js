/**
 * Code spans, table rows and markdown indented code blocks never reach the
 * engine: measured 2026-12-13/14, it rewrites fences, collapses tables and
 * reflows indented YAML into a single line.
 */

const INLINE_OR_FENCE = /```[\s\S]*?```|`[^`\n]+`/gu;
const TABLE_ROW = /^[ \t]*\|.*\|[ \t]*$/gmu;
const INDENTED_LINE = /^[ \t]{4,}\S/u;

/** Byte ranges of a run of 4-space-indented lines only when a blank line precedes it. */
function indentedBlocks(text) {
  const ranges = [];
  const lines = text.split(/(?<=\n)/);
  let offset = 0;
  let runStart = null;
  let blankBefore = true;

  const close = (end) => {
    if (runStart !== null) ranges.push([runStart, end]);
    runStart = null;
  };

  for (const line of lines) {
    const isIndented = INDENTED_LINE.test(line);
    if (isIndented && blankBefore) {
      if (runStart === null) runStart = offset;
    } else if (!isIndented) {
      close(offset);
    }
    const trimmed = line.trim();
    if (trimmed.length > 0) blankBefore = false;
    else if (runStart === null) blankBefore = true;
    offset += line.length;
  }
  close(offset);
  return ranges;
}

function matchRanges(text, pattern) {
  const ranges = [];
  for (const match of text.matchAll(pattern)) {
    ranges.push([match.index, match.index + match[0].length]);
  }
  return ranges;
}

function protectedRanges(text) {
  const all = [...matchRanges(text, INLINE_OR_FENCE), ...matchRanges(text, TABLE_ROW), ...indentedBlocks(text)];
  all.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [start, end] of all) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

export function splitSegments(text) {
  const segments = [];
  let cursor = 0;
  for (const [start, end] of protectedRanges(text)) {
    if (start > cursor) segments.push({ kind: "text", value: text.slice(cursor, start) });
    segments.push({ kind: "protected", value: text.slice(start, end) });
    cursor = end;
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
