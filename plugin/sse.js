
const DATA_PREFIX = "data:";

function parseChunk(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith(DATA_PREFIX)) return null;
  const payload = trimmed.slice(DATA_PREFIX.length).trim();
  if (payload.length === 0 || payload === "[DONE]") return null;
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
}

function deltaOf(chunk) {
  const choice = chunk?.choices?.[0];
  const delta = choice?.delta;
  return delta && typeof delta === "object" ? delta : null;
}

function textDeltaOf(chunk) {
  const openai = deltaOf(chunk);
  if (openai && typeof openai["content"] === "string") {
    return { shape: "openai", text: openai["content"] };
  }
  if (chunk?.type === "content_block_delta" && chunk.delta?.type === "text_delta") {
    if (typeof chunk.delta.text === "string") return { shape: "anthropic", text: chunk.delta.text };
  }
  return null;
}

export function contentOf(chunk) {
  return textDeltaOf(chunk)?.text ?? null;
}

function withText(chunk, text) {
  const found = textDeltaOf(chunk);
  if (!found) return chunk;
  if (found.shape === "openai") {
    const choice = chunk.choices[0];
    return { ...chunk, choices: [{ ...choice, delta: { ...choice.delta, content: text } }] };
  }
  return { ...chunk, delta: { ...chunk.delta, text } };
}

export function collectContent(sseText) {
  let text = "";
  let chunks = 0;
  for (const line of sseText.split(/(?<=\n)/)) {
    const chunk = parseChunk(line);
    if (!chunk) continue;
    const content = contentOf(chunk);
    if (content === null) continue;
    text += content;
    chunks += 1;
  }
  return { text, chunks };
}

/**
 * The translation lands in the first content chunk and later content chunks are
 * dropped; every other line keeps its original position and bytes.
 */
export function rewriteSse(sseText, translated) {
  const lines = sseText.split(/(?<=\n)/);
  const out = [];
  let inserted = false;
  for (const line of lines) {
    const chunk = parseChunk(line);
    const content = chunk ? contentOf(chunk) : null;
    if (content === null) {
      out.push(line);
      continue;
    }
    if (inserted) {
      out.push(`${DATA_PREFIX} ${JSON.stringify(withText(chunk, ""))}\n`);
      continue;
    }
    out.push(`${DATA_PREFIX} ${JSON.stringify(withText(chunk, translated))}\n`);
    inserted = true;
  }
  return out.join("");
}

export function responseWith(original, bodyText) {
  const headers = new Headers(original.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(bodyText, { status: original.status, statusText: original.statusText, headers });
}
