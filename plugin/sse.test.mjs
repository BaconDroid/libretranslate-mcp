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

  const contentChunks = out.split("\n").filter((line) => line.includes('"content"'));
  assert.equal(contentChunks.length, 1, "exactly one content chunk remains");
  assert.match(contentChunks[0], /Bonjour le monde/);
  assert.match(out, /"name":"read"/, "tool call survives");
  assert.match(out, /"arguments":"\{\\"path\\":\\"a\\"}"/, "tool arguments untouched");
  assert.match(out, /\[DONE\]/);
  assert.match(out, /"finish_reason":"stop"/);
});

test("rewriteSse leaves a stream with no content untouched", () => {
  const sse = stream(chunk({ tool_calls: [{ index: 0, function: { name: "bash", arguments: "{}" } }] }));
  assert.equal(rewriteSse(sse, "ignored"), sse);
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

test("splitSegments protects fenced blocks and inline code", () => {
  const text = "Avant\n```js\nconst a = 1;\n```\nMilieu `inline_code` fin";
  const segments = splitSegments(text);
  assert.deepEqual(
    segments.map((s) => s.kind),
    ["text", "code", "text", "code", "text"],
  );
  assert.equal(segments[1].value, "```js\nconst a = 1;\n```");
  assert.equal(segments[3].value, "`inline_code`");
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
