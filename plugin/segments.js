/**
 * Code spans, table rows and markdown indented code blocks never reach the
 * engine: measured 2026-12-13/14, it rewrites fences, collapses tables and
 * reflows indented YAML into a single line.
 */

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/u;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/mu;
const TABLE_DELIM = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*$/mu;
const INLINE_CODE = /`[^`\n]+`/gu;

function lineSpans(text) {
  const spans = [];
  let offset = 0;
  for (const line of text.split(/(?<=\n)/)) {
    spans.push({ start: offset, end: offset + line.length, line });
    offset += line.length;
  }
  return spans;
}

/** A leading tab is four columns, per CommonMark's tab expansion. */
function indentOf(line) {
  let columns = 0;
  for (const char of line) {
    if (char === " ") columns += 1;
    else if (char === "\t") columns += 4 - (columns % 4);
    else break;
  }
  return columns;
}

/** A fence opens on a line of backticks or tildes and closes on a longer-or-equal run of the same character. */
function fenceRanges(spans) {
  const ranges = [];
  for (let i = 0; i < spans.length; i += 1) {
    const open = FENCE_OPEN.exec(spans[i].line);
    if (!open) continue;
    const char = open[1][0];
    const size = open[1].length;
    let end = spans.length - 1;
    for (let j = i + 1; j < spans.length; j += 1) {
      const close = FENCE_CLOSE.exec(spans[j].line);
      if (close && close[1][0] === char && close[1].length >= size) {
        end = j;
        break;
      }
    }
    ranges.push([spans[i].start, spans[end].end]);
    i = end;
  }
  return ranges;
}

/** A table is found by its delimiter row, then widened over the contiguous lines that carry a pipe. */
function tableRanges(spans, inside) {
  const ranges = [];
  let i = 0;
  while (i < spans.length) {
    if (inside(i) || !TABLE_DELIM.test(spans[i].line)) {
      i += 1;
      continue;
    }
    let start = i;
    let end = i;
    while (start > 0 && !inside(start - 1) && spans[start - 1].line.includes("|")) start -= 1;
    while (end + 1 < spans.length && !inside(end + 1) && spans[end + 1].line.includes("|")) end += 1;
    ranges.push([spans[start].start, spans[end].end]);
    i = end + 1;
  }
  return ranges;
}

function indentedRanges(spans, inside) {
  const ranges = [];
  let runStart = null;
  let blankBefore = true;
  for (let i = 0; i < spans.length; i += 1) {
    const line = spans[i].line;
    const blank = line.trim().length === 0;
    const indented = !inside(i) && !blank && indentOf(line) >= 4;
    if (indented && blankBefore) {
      if (runStart === null) runStart = i;
    } else if (!indented && runStart !== null) {
      ranges.push([spans[runStart].start, spans[i - 1].end]);
      runStart = null;
    }
    if (!blank) blankBefore = false;
    else if (runStart === null) blankBefore = true;
  }
  if (runStart !== null) ranges.push([spans[runStart].start, spans[spans.length - 1].end]);
  return ranges;
}

function merge(ranges) {
  const sorted = ranges.filter(([start, end]) => end > start).sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

function covered(ranges, position) {
  return ranges.some(([start, end]) => position >= start && position < end);
}

export function splitSegments(text) {
  const spans = lineSpans(text);
  const fences = fenceRanges(spans);
  const insideFence = (index) => covered(fences, spans[index].start);

  const blocks = merge([...fences, ...tableRanges(spans, insideFence), ...indentedRanges(spans, insideFence)]);

  const inline = [];
  for (const match of text.matchAll(INLINE_CODE)) {
    if (covered(blocks, match.index)) continue;
    inline.push([match.index, match.index + match[0].length]);
  }

  const segments = [];
  let cursor = 0;
  for (const [start, end] of merge([...blocks, ...inline])) {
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
