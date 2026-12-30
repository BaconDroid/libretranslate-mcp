import assert from "node:assert/strict";
import test from "node:test";

import plugin from "./server.js";

const chunk = (delta, extra = {}) =>
  `data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta, ...extra }] })}\n\n`;

const sseBody = (...parts) => parts.join("") + "data: [DONE]\n\n";

function makeCtx(options, { fetchImpl, parentID } = {}) {
  const hooks = {};
  return {
    options,
    fetch: fetchImpl,
    hooks,
    session: {
      hook: async (name, callback) => {
        hooks[name] = callback;
        return { dispose() {} };
      },
      get: async () => (parentID ? { id: "x", parentID } : { id: "x" }),
    },
  };
}

function sseResponse(body) {
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const routed = (handlers) => async (url, init) => {
  const body = init?.body ? JSON.parse(init.body) : {};
  const handler = handlers[url.endsWith("/detect") ? "detect" : "translate"];
  if (!handler) throw new Error(`unexpected call to ${url}`);
  return handler(body);
};

const jsonResponse = (payload) => new Response(JSON.stringify(payload), { status: 200 });

test("response leg is off unless responseEnabled", async () => {
  const ctx = makeCtx({ enabled: true }, { fetchImpl: routed({}) });
  await plugin.setup(ctx);
  assert.deepEqual(Object.keys(ctx.hooks), ["prompt"]);
});

test("both legs can be enabled independently", async () => {
  const onlyResponse = makeCtx({ responseEnabled: true }, { fetchImpl: routed({}) });
  await plugin.setup(onlyResponse);
  assert.deepEqual(Object.keys(onlyResponse.hooks), ["http.response"]);

  const both = makeCtx({ enabled: true, responseEnabled: true }, { fetchImpl: routed({}) });
  await plugin.setup(both);
  assert.deepEqual(Object.keys(both.hooks).sort(), ["http.response", "prompt"]);
});

test("a non-primary request is left alone (title, compaction, generate)", async () => {
  const ctx = makeCtx({ responseEnabled: true }, { fetchImpl: routed({}) });
  await plugin.setup(ctx);
  const original = sseResponse(sseBody(chunk({ content: "Hello there friend" })));
  const event = { kind: "title", sessionID: "s1", response: original };
  await ctx.hooks["http.response"](event);
  assert.equal(event.response, original);
});

test("a subagent session is left alone on both legs", async () => {
  const calls = [];
  const ctx = makeCtx(
    { enabled: true, responseEnabled: true },
    {
      parentID: "parent-1",
      fetchImpl: routed({
        translate: (body) => {
          calls.push(body);
          return jsonResponse({ translatedText: "nope" });
        },
        detect: () => {
          calls.push("detect");
          return jsonResponse({ detections: [{ language: "en" }] });
        },
      }),
    },
  );
  await plugin.setup(ctx);

  const prompt = { sessionID: "child-1", prompt: { text: "Bonjour, comment vas-tu aujourd'hui ?" } };
  await ctx.hooks.prompt(prompt);
  assert.equal(prompt.prompt.text, "Bonjour, comment vas-tu aujourd'hui ?");

  const original = sseResponse(sseBody(chunk({ content: "Hello there my friend" })));
  const event = { kind: "primary", sessionID: "child-1", response: original };
  await ctx.hooks["http.response"](event);
  assert.equal(event.response, original);

  assert.deepEqual(calls, [], "no translation call for a subagent session");
});

test("a non-SSE response is left alone", async () => {
  const ctx = makeCtx({ responseEnabled: true }, { fetchImpl: routed({}) });
  await plugin.setup(ctx);
  const original = new Response('{"plain":true}', { status: 200, headers: { "content-type": "application/json" } });
  const event = { kind: "primary", sessionID: "s1", response: original };
  await ctx.hooks["http.response"](event);
  assert.equal(event.response, original);
});

test("an already-target-language reply is not translated", async () => {
  const calls = [];
  const ctx = makeCtx(
    { responseEnabled: true, responseTarget: "fr" },
    {
      fetchImpl: routed({
        detect: () => {
          calls.push("detect");
          return jsonResponse({ detections: [{ language: "fr" }] });
        },
      }),
    },
  );
  await plugin.setup(ctx);
  const body = sseBody(chunk({ content: "Bonjour, voici la reponse en francais." }));
  const event = { kind: "primary", sessionID: "s1", response: sseResponse(body) };
  await ctx.hooks["http.response"](event);
  assert.equal(await event.response.text(), body);
  assert.deepEqual(calls, ["detect"]);
});

test("an English reply is translated and its code span survives", async () => {
  const ctx = makeCtx(
    { responseEnabled: true, responseTarget: "fr" },
    {
      fetchImpl: routed({
        detect: () => jsonResponse({ detections: [{ language: "en" }] }),
        translate: (body) => // eslint-disable-line no-unused-vars
          jsonResponse({ translatedText: body.q.replace("Here is the fix.", "Voici le correctif.") }),
      }),
    },
  );
  await plugin.setup(ctx);
  const body = sseBody(
    chunk({ role: "assistant" }),
    chunk({ content: "Here is the fix.\n\n" }),
    chunk({ content: "```js\nconst a = 1;\n```" }),
  );
  const event = { kind: "primary", sessionID: "s1", response: sseResponse(body) };
  await ctx.hooks["http.response"](event);

  const out = await event.response.text();
  assert.match(out, /Voici le correctif/);
  assert.match(out, /const a = 1;/, "the code block is byte-identical");
  assert.match(out, /\[DONE\]/);
});

test("a forced responseSource skips detection and sends the source explicitly", async () => {
  const seen = [];
  const ctx = makeCtx(
    { responseEnabled: true, responseTarget: "fr", responseSource: "en" },
    {
      fetchImpl: routed({
        detect: () => {
          throw new Error("detect must not be called when the source is forced");
        },
        translate: (body) => {
          seen.push(body);
          return jsonResponse({ translatedText: "Voici le correctif." });
        },
      }),
    },
  );
  await plugin.setup(ctx);
  const body = sseBody(chunk({ content: "Here is the fix." }));
  const event = { kind: "primary", sessionID: "s1", response: sseResponse(body) };
  await ctx.hooks["http.response"](event);

  assert.equal(seen.length, 1);
  assert.equal(seen[0].source, "en", "the forced source reaches the engine");
  assert.equal(seen[0].target, "fr");
  assert.match(await event.response.text(), /Voici le correctif/);
});

test("a slow stream still gets translated: the budget starts after buffering", async () => {
  const seen = [];
  const ctx = makeCtx(
    { responseEnabled: true, responseTarget: "fr", timeoutMs: 50 },
    {
      fetchImpl: routed({
        detect: () => jsonResponse({ detections: [{ language: "en" }] }),
        translate: (body) => {
          seen.push(body.q);
          return jsonResponse({ translatedText: "Bonjour le monde." });
        },
      }),
    },
  );
  await plugin.setup(ctx);
  const body = sseBody(chunk({ content: "Hello world, this is English." }));
  const slow = new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  const slowText = slow.text.bind(slow);
  slow.text = async () => {
    await new Promise((r) => setTimeout(r, 120));
    return slowText();
  };
  const event = { kind: "primary", sessionID: "s1", response: slow };
  await ctx.hooks["http.response"](event);

  assert.equal(seen.length, 1, "translation ran even though buffering took longer than the budget");
  assert.match(await event.response.text(), /Bonjour le monde/);
});

test("the response leg corrects English with Harper through the LanguageTool MCP", async () => {
  const calls = [];
  const mcpUrl = "http://lt.test/mcp";
  const ctx = makeCtx(
    {
      responseEnabled: true,
      responseTarget: "fr",
      responseSource: "en",
      responseCorrectEnabled: true,
      responseCorrectLanguage: "en-US",
      languageToolMcpUrl: mcpUrl,
    },
    {
      fetchImpl: async (url, init) => {
        calls.push(url);
        if (url === mcpUrl) {
          const body = JSON.parse(init.body);
          assert.deepEqual(body.params.arguments, {
            text: "hello world.",
            language: "en-US",
            engine: "harper",
          });
          return jsonResponse({
            jsonrpc: "2.0",
            id: 1,
            result: {
              structuredContent: {
                matches: [
                  {
                    offset: 0,
                    length: 5,
                    suggestions: ["Hello"],
                    category: "TYPOGRAPHY",
                    ruleId: "HARPER_TYPOGRAPHY",
                  },
                ],
              },
            },
          });
        }
        const body = JSON.parse(init.body);
        return jsonResponse({ translatedText: `FR(${body.q})` });
      },
    },
  );
  await plugin.setup(ctx);
  const body = sseBody(chunk({ content: "hello world." }));
  const event = { kind: "primary", sessionID: "s1", response: sseResponse(body) };
  await ctx.hooks["http.response"](event);

  const out = await event.response.text();
  assert.match(out, /FR\(Hello world\.\)/);
  assert.equal(calls[0], mcpUrl);
  assert.equal(calls[1], "http://127.0.0.1:8787/translate");
});

test("fail-open: a translator error leaves the reply untouched", async () => {
  const ctx = makeCtx(
    { responseEnabled: true, responseTarget: "fr" },
    {
      fetchImpl: routed({
        detect: () => jsonResponse({ detections: [{ language: "en" }] }),
        translate: () => new Response('{"error":"boom"}', { status: 502 }),
      }),
    },
  );
  await plugin.setup(ctx);
  const body = sseBody(chunk({ content: "Hello there my friend, this is English." }));
  const event = { kind: "primary", sessionID: "s1", response: sseResponse(body) };
  await ctx.hooks["http.response"](event);
  assert.equal(await event.response.text(), body);
});
