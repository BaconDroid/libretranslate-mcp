import assert from "node:assert/strict";
import test from "node:test";

import plugin, { isTranslatable, readConfig, translateText } from "./server.js";

function makeCtx(options, fetchImpl) {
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
    },
  };
}

function okFetch(translatedText) {
  return async () => new Response(JSON.stringify({ translatedText }), { status: 200 });
}

test("disabled by default: no hook is registered", async () => {
  const ctx = makeCtx({}, okFetch("x"));
  await plugin.setup(ctx);
  assert.deepEqual(Object.keys(ctx.hooks), []);
});

test("enabled registers exactly the prompt hook", async () => {
  const ctx = makeCtx({ enabled: true }, okFetch("x"));
  await plugin.setup(ctx);
  assert.deepEqual(Object.keys(ctx.hooks), ["prompt"]);
});

test("prose is translated and replaces the prompt text", async () => {
  const ctx = makeCtx({ enabled: true }, okFetch("Hello, how are you?"));
  await plugin.setup(ctx);
  const event = { prompt: { text: "Bonjour, comment vas-tu ?" } };
  await ctx.hooks.prompt(event);
  assert.equal(event.prompt.text, "Hello, how are you?");
});

test("fail-open: a rejecting fetch leaves the prompt untouched", async () => {
  const ctx = makeCtx({ enabled: true }, async () => {
    throw new Error("connection refused");
  });
  await plugin.setup(ctx);
  const event = { prompt: { text: "Bonjour, comment vas-tu ?" } };
  await ctx.hooks.prompt(event);
  assert.equal(event.prompt.text, "Bonjour, comment vas-tu ?");
});

test("fail-open: an HTTP error leaves the prompt untouched", async () => {
  const ctx = makeCtx({ enabled: true }, async () => new Response('{"error":"boom"}', { status: 502 }));
  await plugin.setup(ctx);
  const event = { prompt: { text: "Bonjour, comment vas-tu ?" } };
  await ctx.hooks.prompt(event);
  assert.equal(event.prompt.text, "Bonjour, comment vas-tu ?");
});

test("fail-open: a timeout leaves the prompt untouched", async () => {
  const ctx = makeCtx({ enabled: true }, async () => {
    const error = new Error("The operation was aborted due to timeout");
    error.name = "TimeoutError";
    throw error;
  });
  await plugin.setup(ctx);
  const event = { prompt: { text: "Bonjour, comment vas-tu ?" } };
  await ctx.hooks.prompt(event);
  assert.equal(event.prompt.text, "Bonjour, comment vas-tu ?");
});

test("fail-open: a body without translatedText leaves the prompt untouched", async () => {
  const ctx = makeCtx({ enabled: true }, async () => new Response('{"nope":1}', { status: 200 }));
  await plugin.setup(ctx);
  const event = { prompt: { text: "Bonjour, comment vas-tu ?" } };
  await ctx.hooks.prompt(event);
  assert.equal(event.prompt.text, "Bonjour, comment vas-tu ?");
});

test("an identical translation does not rewrite the prompt", async () => {
  const original = "Hello, how are you doing today?";
  const ctx = makeCtx({ enabled: true }, okFetch(original));
  await plugin.setup(ctx);
  const event = { prompt: { text: original } };
  await ctx.hooks.prompt(event);
  assert.equal(event.prompt.text, original);
});

test("an empty translation does not rewrite the prompt", async () => {
  const ctx = makeCtx({ enabled: true }, okFetch("   "));
  await plugin.setup(ctx);
  const event = { prompt: { text: "Bonjour, comment vas-tu ?" } };
  await ctx.hooks.prompt(event);
  assert.equal(event.prompt.text, "Bonjour, comment vas-tu ?");
});

test("non-prose prompts are never sent to the translator", () => {
  const calls = [];
  const ctx = makeCtx({ enabled: true }, async (url, init) => {
    calls.push(init.body);
    return new Response(JSON.stringify({ translatedText: "x" }), { status: 200 });
  });
  return plugin.setup(ctx).then(async () => {
    for (const text of ["/model sonnet", "short", "https://example.com/a/b", "12345", "   "]) {
      const event = { prompt: { text } };
      await ctx.hooks.prompt(event);
      assert.equal(event.prompt.text, text, `must stay untouched: ${text}`);
    }
    assert.deepEqual(calls, []);
  });
});

test("a misdetected fragment is retried with the leg's language", async () => {
  const attempts = [];
  const ctx = makeCtx({ enabled: true, fallbackSource: "fr" }, async (url, init) => {
    const body = JSON.parse(init.body);
    attempts.push(body.source);
    if (body.source === "auto") {
      return new Response('{"error":"Unsupported source language: it"}', { status: 502 });
    }
    return new Response(JSON.stringify({ translatedText: "Here is my config:" }), { status: 200 });
  });
  await plugin.setup(ctx);

  const event = { prompt: { text: "Voici ma config :" } };
  await ctx.hooks.prompt(event);

  assert.deepEqual(attempts, ["auto", "fr"], "one retry with the expected source");
  assert.equal(event.prompt.text, "Here is my config:");
});

test("an exhausted leg budget keeps the remaining fragments verbatim", async () => {
  const ctx = makeCtx({ enabled: true, timeoutMs: 10 }, async (url, init) => {
    const body = JSON.parse(init.body);
    await new Promise((resolve) => setTimeout(resolve, 40));
    return new Response(JSON.stringify({ translatedText: `EN(${body.q.trim()})` }), { status: 200 });
  });
  await plugin.setup(ctx);

  const event = { prompt: { text: "Premier fragment de prose ici. `x` Deuxieme fragment de prose ici." } };
  await ctx.hooks.prompt(event);

  const text = event.prompt.text;
  assert.match(text, /Deuxieme fragment de prose ici\.$/, "the fragment past the budget is kept verbatim");
  assert.equal((text.match(/EN\(/g) ?? []).length, 1, "only the fragment inside the budget was translated");
});

test("a forced source is not retried again", async () => {
  const attempts = [];
  const ctx = makeCtx({ enabled: true, source: "fr" }, async (url, init) => {
    attempts.push(JSON.parse(init.body).source);
    return new Response('{"error":"boom"}', { status: 502 });
  });
  await plugin.setup(ctx);
  const event = { prompt: { text: "Voici ma config :" } };
  await ctx.hooks.prompt(event);

  assert.deepEqual(attempts, ["fr"]);
  assert.equal(event.prompt.text, "Voici ma config :");
});

test("a pasted code block is never sent to the translator", async () => {
  const seen = [];
  const ctx = makeCtx({ enabled: true }, async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push(body.q);
    return new Response(JSON.stringify({ translatedText: `EN(${body.q.trim().slice(0, 20)})` }), { status: 200 });
  });
  await plugin.setup(ctx);

  const original = "Voici ma config\n```yaml\nkey: value\n```\net voila.";
  const event = { prompt: { text: original } };
  await ctx.hooks.prompt(event);

  assert.equal(seen.some((q) => q.includes("key: value")), false, "the code block never leaves the host");
  assert.match(event.prompt.text, /key: value/, "the code block survives byte-identical");
});

test("isTranslatable accepts ordinary prose", () => {
  assert.equal(isTranslatable("Bonjour, comment vas-tu aujourd'hui ?", 12), true);
  assert.equal(isTranslatable("hello world this is prose", 12), true);
});

test("readConfig: options win over environment, environment over defaults", () => {
  const previous = process.env["LIBRETRANSLATE_PLUGIN_TARGET"];
  process.env["LIBRETRANSLATE_PLUGIN_TARGET"] = "de";
  try {
    assert.equal(readConfig({}).target, "de");
    assert.equal(readConfig({ target: "fr" }).target, "fr");
  } finally {
    if (previous === undefined) delete process.env["LIBRETRANSLATE_PLUGIN_TARGET"];
    else process.env["LIBRETRANSLATE_PLUGIN_TARGET"] = previous;
  }
  assert.equal(readConfig({}).target, "en");
});

test("readConfig: an invalid timeout falls back instead of disabling the call", () => {
  assert.equal(readConfig({ timeoutMs: 0 }).timeoutMs, 5000);
  assert.equal(readConfig({ timeoutMs: "abc" }).timeoutMs, 5000);
  assert.equal(readConfig({ timeoutMs: 1500 }).timeoutMs, 1500);
});

test("translateText sends the contract the route expects", async () => {
  let seen;
  const config = { url: "http://127.0.0.1:8787", target: "en", timeoutMs: 5000, minChars: 12 };
  const result = await translateText("Bonjour", config, async (url, init) => {
    seen = { url, body: JSON.parse(init.body) };
    return new Response(JSON.stringify({ translatedText: "Hello" }), { status: 200 });
  });
  assert.equal(result, "Hello");
  assert.equal(seen.url, "http://127.0.0.1:8787/translate");
  assert.deepEqual(seen.body, { q: "Bonjour", source: "auto", target: "en", format: "text" });
});
