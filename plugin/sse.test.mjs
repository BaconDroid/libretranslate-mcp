import assert from "node:assert/strict";
import test from "node:test";

import { collectContent, rewriteSse, responseWith } from "./sse.js";
import { splitSegments, translateSegments } from "./segments.js";

const chunk = (delta, extra = {}) =>
  `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta, ...extra }] })}\n\n`;

const stream = (...parts) => parts.join("") + "data: [DONE]\n\n";

test("collectContent concatenates only text deltas", () => {
  const sse = stream(chunk({ role: "assistant" }), chunk({ content: "Bon" }), chunk({ content: "jour" }));
  assert.equal(collectContent(sse).text, "Bonjour");
  assert.equal(collectContent(sse).chunks, 2);
});

test("collectContent ignores tool-call deltas", () => {
  const sse = stream(
    chunk({ content: "Je lance" }),
    chunk({ tool_calls: [{ index: 0, function: { name: "bash", arguments: "{}" } }] }),
  );
  assert.equal(collectContent(sse).text, "Je lance");
});

test("rewriteSse replaces the text once and keeps every tool-call chunk", () => {
  const sse = stream(
    chunk({ role: "assistant" }),
    chunk({ content: "Hello" }),
    chunk({ content: " world" }),
    chunk({ tool_calls: [{ index: 0, function: { name: "read", arguments: '{"path":"a"}' } }] }),
    chunk({}, { finish_reason: "stop" }),
  );
  const out = rewriteSse(sse, "Bonjour le monde");

  const withText = out
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice(5)))
    .filter((chunk) => (chunk.choices[0].delta.content ?? "") !== "");
  assert.equal(withText.length, 1, "exactly one chunk carries text");
  assert.equal(withText[0].choices[0].delta.content, "Bonjour le monde");
  assert.match(out, /"name":"read"/, "tool call survives");
  assert.match(out, /"arguments":"\{\\"path\\":\\"a\\"}"/, "tool arguments untouched");
  assert.match(out, /\[DONE\]/);
  assert.match(out, /"finish_reason":"stop"/);
});

test("rewriteSse leaves a stream with no content untouched", () => {
  const sse = stream(chunk({ tool_calls: [{ index: 0, function: { name: "bash", arguments: "{}" } }] }));
  assert.equal(rewriteSse(sse, "ignored"), sse);
});

test("collectContent reads Anthropic text deltas and ignores thinking deltas", () => {
  const sse =
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm"}}\n\n' +
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Bon"}}\n\n' +
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"jour"}}\n\n';
  assert.equal(collectContent(sse).text, "Bonjour");
});

test("rewriteSse replaces Anthropic text once and keeps thinking, tools and stop_reason", () => {
  const sse =
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"secret"}}\n\n' +
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hello"}}\n\n' +
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":" world"}}\n\n' +
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n';
  const out = rewriteSse(sse, "Bonjour le monde");

  assert.match(out, /"thinking":"secret"/, "thinking is untouched");
  assert.match(out, /"stop_reason":"end_turn"/, "stop_reason survives");
  const texts = out
    .split("\n")
    .filter((l) => l.startsWith("data: {"))
    .map((l) => JSON.parse(l.slice(6)))
    .filter((c) => c.type === "content_block_delta" && c.delta.type === "text_delta")
    .map((c) => c.delta.text);
  assert.equal(texts.filter((t) => t !== "").length, 1, "exactly one chunk carries the text");
  assert.equal(texts.filter((t) => t !== "")[0], "Bonjour le monde");
});

test("responseWith drops the stale length and encoding headers", () => {
  const original = new Response("x", {
    status: 200,
    headers: { "content-type": "text/event-stream", "content-length": "1", "content-encoding": "gzip", "x-keep": "1" },
  });
  const rebuilt = responseWith(original, "{}");
  assert.equal(rebuilt.headers.get("content-length"), null);
  assert.equal(rebuilt.headers.get("content-encoding"), null);
  assert.equal(rebuilt.headers.get("x-keep"), "1");
  assert.equal(rebuilt.status, 200);
});

test("splitSegments protects fenced blocks, inline code and table rows", () => {
  const text = "Avant\n```js\nconst a = 1;\n```\nMilieu `inline_code` fin\n| a | b |\n| - | - |";
  const segments = splitSegments(text);
  assert.deepEqual(
    segments.map((s) => s.kind),
    ["text", "protected", "text", "protected", "text", "protected"],
  );
  assert.equal(segments[1].value, "```js\nconst a = 1;\n```\n");
  assert.equal(segments[3].value, "`inline_code`");
  assert.equal(segments[5].value, "| a | b |\n| - | - |");
});

test("translateSegments never sends a code span to the translator", async () => {
  const seen = [];
  const text = "Bonjour\n```sh\ndocker restart x\n```\nAu revoir";
  const out = await translateSegments(text, 3, async (segment) => {
    seen.push(segment);
    return segment.toUpperCase();
  });
  assert.equal(seen.length, 2, "only the two prose segments are translated");
  assert.equal(seen.some((s) => s.includes("docker restart")), false);
  assert.match(out, /docker restart x/);
  assert.match(out, /BONJOUR/);
});

test("translateSegments returns code-only text unchanged", async () => {
  const text = "```js\nlet x = 1\n```";
  let called = false;
  const out = await translateSegments(text, 3, async () => {
    called = true;
    return "x";
  });
  assert.equal(out, text);
  assert.equal(called, false);
});

test("an indented block after a blank line is protected", () => {
  const text = "Voici ma config :\n\n    server:\n      port: 8787\n      key: value\n\net voila.";
  const segments = splitSegments(text);
  const block = segments.find((s) => s.kind === "protected" && s.value.includes("port: 8787"));
  assert.ok(block, "the indented YAML is protected");
  assert.match(block.value, /^ {4}server:/);
});

test("a shallow indentation is not treated as code", () => {
  const text = "Voici ma config :\n\n  juste deux espaces\n\net voila.";
  const segments = splitSegments(text);
  assert.equal(segments.some((s) => s.kind === "protected"), false);
});

test("translateSegments never sends an indented block to the translator", async () => {
  const seen = [];
  const text = "Ma config :\n\n    key: value\n    other: thing\n\nVoila.";
  const out = await translateSegments(text, 3, async (segment) => {
    seen.push(segment);
    return segment.toUpperCase();
  });
  assert.equal(seen.some((s) => s.includes("key: value")), false);
  assert.match(out, /key: value/, "the block is byte-identical");
  assert.match(out, /MA CONFIG/);
});

test("a fence containing an inner fence stays one protected block", () => {
  const text = 'Intro prose here.\n```js\nconst s = "```";\nlet longIdentifierName = compute();\n```\nOutro prose.';
  const segments = splitSegments(text);
  const blocks = segments.filter((s) => s.kind === "protected");
  assert.equal(blocks.length, 1);
  assert.match(blocks[0].value, /let longIdentifierName = compute\(\);/);
  assert.equal(segments[segments.length - 1].kind, "text", "trailing prose is still prose");
});

test("an unclosed fence protects to the end of the text", () => {
  const segments = splitSegments("Voici\n```js\nconst aVeryLongIdentifierName = compute();\n");
  assert.equal(segments[0].kind, "text");
  assert.equal(segments[1].kind, "protected");
  assert.match(segments[1].value, /aVeryLongIdentifierName/);
});

test("a tab-indented block is protected like a space-indented one", () => {
  const segments = splitSegments("Config :\n\n\tkey: value\n\tother: thing\n\nFin.");
  const block = segments.find((s) => s.kind === "protected");
  assert.ok(block, "tab indentation counts as four columns");
  assert.match(block.value, /\tkey: value/);
});

test("a GFM table without outer pipes is protected", () => {
  const segments = splitSegments("Intro\n\na | b\n- | -\nc | d\n\nOutro");
  const block = segments.find((s) => s.kind === "protected");
  assert.ok(block, "delimiter row found without outer pipes");
  assert.equal(block.value, "a | b\n- | -\nc | d\n");
});

test("finish_reason on a later content chunk survives the rewrite", () => {
  const sse =
    'data: {"choices":[{"index":0,"delta":{"content":"Hello"}}]}\n\n' +
    'data: {"choices":[{"index":0,"delta":{"content":" world"},"finish_reason":"stop"}]}\n\n' +
    "data: [DONE]\n\n";
  const out = rewriteSse(sse, "Bonjour le monde");
  assert.match(out, /"finish_reason":"stop"/, "the stop reason is preserved");
  assert.match(out, /Bonjour le monde/);
  assert.equal((out.match(/"finish_reason":"stop"/g) ?? []).length, 1);
});

test("translateSegments keeps one failing fragment instead of cancelling the rest", async () => {
  const text = "First prose fragment here. `keep` Second prose fragment here.";
  let seen = 0;
  const out = await translateSegments(text, 3, async () => {
    seen += 1;
    if (seen === 1) throw new Error("HTTP 400 unable to detect");
    return "DEUXIEME";
  });
  assert.match(out, /First prose fragment here\./, "the failed fragment is kept verbatim");
  assert.match(out, /DEUXIEME/, "the next fragment is still translated");
});
