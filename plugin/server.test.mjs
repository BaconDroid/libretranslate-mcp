import assert from "node:assert/strict";
import test from "node:test";

import plugin, {
  applyCorrections,
  compressSegments,
  compressWithCaveman,
  correctText,
  isTranslatable,
  readConfig,
  translateText,
} from "./server.js";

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

const MCP_URL = "http://lt.test/mcp";

function mcpCheck(matches = []) {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id: 1, result: { structuredContent: { matches } } }),
    { status: 200 },
  );
}

function mcpArgs(init) {
  return JSON.parse(init.body).params.arguments;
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
    for (const text of ["/model sonnet", "https://example.com/a/b", "12345", "   "]) {
      const event = { prompt: { text } };
      await ctx.hooks.prompt(event);
      assert.equal(event.prompt.text, text, `must stay untouched: ${text}`);
    }
    assert.deepEqual(calls, []);
  });
});

test("short prose is translated now that no minimum length applies", async () => {
  const ctx = makeCtx({ enabled: true }, okFetch("Go for it."));
  await plugin.setup(ctx);
  const event = { prompt: { text: "Vas-y." } };
  await ctx.hooks.prompt(event);
  assert.equal(event.prompt.text, "Go for it.");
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
  assert.equal(isTranslatable("Bonjour, comment vas-tu aujourd'hui ?"), true);
  assert.equal(isTranslatable("hello world this is prose"), true);
  assert.equal(isTranslatable("Vas-y."), true);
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
  const config = { url: "http://127.0.0.1:8787", target: "en", timeoutMs: 5000 };
  const result = await translateText("Bonjour", config, async (url, init) => {
    seen = { url, body: JSON.parse(init.body) };
    return new Response(JSON.stringify({ translatedText: "Hello" }), { status: 200 });
  });
  assert.equal(result, "Hello");
  assert.equal(seen.url, "http://127.0.0.1:8787/translate");
  assert.deepEqual(seen.body, { q: "Bonjour", source: "auto", target: "en", format: "text" });
});

test("correction runs before translation and feeds the corrected prose to the translator", async () => {
  const text = "Bonjour, ca marche bien.";
  const offset = text.indexOf("ca");
  const calls = [];
  const ctx = makeCtx(
    { enabled: true, correctEnabled: true, languageToolMcpUrl: MCP_URL },
    async (url, init) => {
      calls.push({ url, init });
      if (url === MCP_URL) {
        return mcpCheck([
          {
            offset,
            length: 2,
            suggestions: ["ça", "CA"],
            category: "SPELLING",
            ruleId: "TEST_SPELLING",
          },
        ]);
      }
      const body = JSON.parse(init.body);
      return new Response(JSON.stringify({ translatedText: `EN(${body.q.trim()})` }), { status: 200 });
    },
  );
  await plugin.setup(ctx);

  const event = { prompt: { text } };
  await ctx.hooks.prompt(event);

  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, MCP_URL);
  assert.equal(calls[0].init.method, "POST");
  assert.match(calls[0].init.headers["Content-Type"], /application\/json/);
  assert.deepEqual(mcpArgs(calls[0].init), { text, language: "auto", engine: "grammaria" });
  assert.equal(JSON.parse(calls[1].init.body).q, "Bonjour, ça marche bien.");
  assert.equal(event.prompt.text, "EN(Bonjour, ça marche bien.)");
});

test("a LanguageTool outage is logged, skipped, and translation still runs on the original prompt", async () => {
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args.join(" "));
  try {
    const ctx = makeCtx(
      { enabled: true, correctEnabled: true, languageToolMcpUrl: MCP_URL },
      async (url) => {
        if (url === MCP_URL) {
          return new Response('{"error":"down"}', { status: 503 });
        }
        return new Response(JSON.stringify({ translatedText: "Hello, how are you?" }), { status: 200 });
      },
    );
    await plugin.setup(ctx);

    const event = { prompt: { text: "Bonjour, comment vas-tu ?" } };
    await ctx.hooks.prompt(event);

    assert.equal(event.prompt.text, "Hello, how are you?");
    assert.ok(errors.some((line) => line.includes("correction skipped") && line.includes("503")));
  } finally {
    console.error = originalError;
  }
});

test("a hanging LanguageTool does not starve the translation stage", async () => {
  const seen = [];
  const ctx = makeCtx(
    { enabled: true, correctEnabled: true, timeoutMs: 200, languageToolMcpUrl: MCP_URL },
    async (url, init) => {
      seen.push(url);
      if (url === MCP_URL) {
        await new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error("timeout")), 1000);
          init.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      }
      return new Response(JSON.stringify({ translatedText: "Hello, how are you?" }), { status: 200 });
    },
  );
  await plugin.setup(ctx);

  const event = { prompt: { text: "Bonjour, comment vas-tu ?" } };
  await ctx.hooks.prompt(event);

  assert.ok(seen.some((url) => url.endsWith("/translate")), "translation is still attempted");
  assert.equal(event.prompt.text, "Hello, how are you?");
});

test("a translation failure after correction leaves the original prompt untouched", async () => {
  const text = "Bonjour, ca marche bien.";
  const offset = text.indexOf("ca");
  const ctx = makeCtx(
    { enabled: true, correctEnabled: true, languageToolMcpUrl: MCP_URL },
    async (url) => {
      if (url === MCP_URL) {
        return mcpCheck([
          {
            offset,
            length: 2,
            suggestions: ["ça"],
            category: "SPELLING",
            ruleId: "TEST_SPELLING",
          },
        ]);
      }
      return new Response('{"error":"down"}', { status: 503 });
    },
  );
  await plugin.setup(ctx);

  const event = { prompt: { text } };
  await ctx.hooks.prompt(event);

  assert.equal(event.prompt.text, text);
});

test("LanguageTool never sees protected code segments", async () => {
  const seen = [];
  const ctx = makeCtx(
    { enabled: true, correctEnabled: true, languageToolMcpUrl: MCP_URL },
    async (url, init) => {
      if (url === MCP_URL) {
        seen.push(mcpArgs(init).text);
        return mcpCheck([]);
      }
      return new Response(JSON.stringify({ translatedText: "EN" }), { status: 200 });
    },
  );
  await plugin.setup(ctx);

  const original = "Voici ma config\n```yaml\nkey: value\n```\net voila.";
  const event = { prompt: { text: original } };
  await ctx.hooks.prompt(event);

  assert.equal(seen.some((text) => text.includes("key: value")), false);
});

test("applyCorrections applies safe suggestions and ignores guesses", () => {
  const text = "Je veut que tu corrige ca. Les chien sont la. Flaresolverr et leak.";
  const span = (needle) => ({ offset: text.indexOf(needle), length: needle.length });
  const matches = [
    { ...span("veut"), replacements: [{ value: "veux" }], rule: { issueType: "uncategorized" } },
    { ...span("corrige"), replacements: [{ value: "corriges" }], rule: { issueType: "uncategorized" } },
    { ...span("ca"), replacements: [{ value: "ça" }, { value: "CA" }], rule: { issueType: "misspelling" } },
    {
      ...span("Les chien"),
      replacements: [{ value: "le chien" }, { value: "les chiens" }],
      rule: { issueType: "uncategorized" },
    },
    { ...span("Flaresolverr"), replacements: [{ value: "Flaresolver" }], rule: { issueType: "misspelling" } },
    { ...span("leak"), replacements: [{ value: "Léa" }], rule: { issueType: "misspelling" } },
    { offset: 0, length: 2, replacements: [{ value: "Je" }], rule: { issueType: "style" } },
  ];

  assert.equal(
    applyCorrections(text, matches),
    "Je veux que tu corriges ça. Les chien sont la. Flaresolverr et leak.",
  );
});

test("applyCorrections skips every match in a disabled category", () => {
  const text = "Les enfant joue ?";
  const matches = [
    {
      offset: 4,
      length: 6,
      replacements: [{ value: "enfants" }],
      rule: { id: "D_N", issueType: "uncategorized", category: { id: "AGREEMENT" } },
    },
    {
      offset: 15,
      length: 2,
      replacements: [{ value: "\u202f?" }],
      rule: { id: "FRENCH_WHITESPACE", issueType: "uncategorized", category: { id: "MISC" } },
    },
  ];

  assert.equal(applyCorrections(text, matches), "Les enfants joue\u202f?");
  assert.equal(applyCorrections(text, matches, ["MISC"]), "Les enfants joue ?");
});

test("correctText honours disabledCategories from config", async () => {
  const matches = [
    {
      offset: 15,
      length: 2,
      suggestions: ["\u202f?"],
      category: "MISC",
      ruleId: "FRENCH_WHITESPACE",
    },
  ];
  const result = await correctText(
    "Les enfant joue ?",
    {
      languageToolMcpUrl: MCP_URL,
      correctLanguage: "fr",
      timeoutMs: 1000,
      disabledCategories: ["MISC"],
    },
    async () => mcpCheck(matches),
  );

  assert.equal(result, "Les enfant joue ?");
});

test("readConfig reads disabledCategories from the option and the environment, with MISC off by default", () => {
  assert.deepEqual(readConfig({}).disabledCategories, ["MISC"]);
  assert.deepEqual(readConfig({ disabledCategories: [] }).disabledCategories, []);
  assert.deepEqual(readConfig({ disabledCategories: ["MISC"] }).disabledCategories, ["MISC"]);
  assert.deepEqual(readConfig({ disabledCategories: "MISC, TYPOGRAPHY" }).disabledCategories, ["MISC", "TYPOGRAPHY"]);
  const previous = process.env["LIBRETRANSLATE_PLUGIN_LT_DISABLED_CATEGORIES"];
  process.env["LIBRETRANSLATE_PLUGIN_LT_DISABLED_CATEGORIES"] = "TYPOGRAPHY";
  try {
    assert.deepEqual(readConfig({}).disabledCategories, ["TYPOGRAPHY"]);
  } finally {
    if (previous === undefined) delete process.env["LIBRETRANSLATE_PLUGIN_LT_DISABLED_CATEGORIES"];
    else process.env["LIBRETRANSLATE_PLUGIN_LT_DISABLED_CATEGORIES"] = previous;
  }
});

test("correctText fails loudly on a malformed LanguageTool MCP body", async () => {
  await assert.rejects(
    () =>
      correctText(
        "Bonjour",
        { languageToolMcpUrl: MCP_URL, correctLanguage: "fr", timeoutMs: 1000 },
        async () => new Response('{"nope":true}', { status: 200 }),
      ),
    /no structuredContent\.matches/,
  );
});


test("a language detected by the correction MCP is passed to /translate as the source", async () => {
  const seen = [];
  const ctx = makeCtx(
    { enabled: true, correctEnabled: true, languageToolMcpUrl: "http://lt-mcp.test/mcp" },
    async (url, init) => {
      if (url === "http://lt-mcp.test/mcp") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              structuredContent: {
                detectedLanguage: "French",
                detectedLanguageCode: "fr",
                matches: [],
              },
            },
          }),
          { status: 200 },
        );
      }
      seen.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ translatedText: "Hello" }), { status: 200 });
    },
  );
  await plugin.setup(ctx);
  const event = { prompt: { text: "Bonjour, comment vas-tu ?" } };
  await ctx.hooks.prompt(event);

  assert.equal(event.prompt.text, "Hello");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].source, "fr");
  assert.equal(seen[0].target, "en");
});


test("a region-tagged detected language is reduced to the base code the translate endpoint knows", async () => {
  const seen = [];
  const ctx = makeCtx(
    { responseEnabled: true, responseTarget: "fr", responseSource: "auto", responseCorrectEnabled: true, responseCorrectLanguage: "en-US", responseCorrectEngine: "harper", languageToolMcpUrl: "http://lt-mcp.test/mcp" },
    async (url, init) => {
      if (url.endsWith("/detect")) {
        return new Response(JSON.stringify({ detections: [{ language: "en" }] }), { status: 200 });
      }
      if (url === "http://lt-mcp.test/mcp") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: 1, result: { structuredContent: { detectedLanguage: "English (US)", detectedLanguageCode: "en-US", matches: [] } } }),
          { status: 200 },
        );
      }
      seen.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ translatedText: "Bonjour." }), { status: 200 });
    },
  );
  await plugin.setup(ctx);
  const body = `data: {"id":"c1","choices":[{"index":0,"delta":{"content":"Hello there."}}]}

data: [DONE]

`;
  const event = { kind: "primary", sessionID: "s1", response: new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }) };
  await ctx.hooks["http.response"](event);

  assert.equal(seen.length, 1);
  assert.equal(seen[0].source, "en");
});

// --- Caveman compression stage (prompt leg, after translation) ---

const CAVEMAN_URL = "http://caveman.test/mcp";

function cavemanReply(compressed) {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: compressed }] },
    }),
    { status: 200 },
  );
}

function routedCaveman(handlers) {
  return async (url, init) => {
    if (url === CAVEMAN_URL) return handlers.caveman(init);
    return handlers.translate(init);
  };
}

test("readConfig: caveman keys default off and read options over environment", () => {
  const defaults = readConfig({});
  assert.equal(defaults.cavemanEnabled, false);
  assert.equal(defaults.cavemanMcpUrl, "http://127.0.0.1:3001/mcp");
  assert.equal(defaults.cavemanPreset, "lite");
  assert.equal(defaults.cavemanMode, "text");
  assert.equal(defaults.cavemanMethod, "nlp");
  assert.equal(defaults.cavemanTimeoutMs, 2500);
  assert.equal(defaults.cavemanMaxChars, 16000);
  assert.equal(defaults.cavemanDecompressHint, true);

  process.env["LIBRETRANSLATE_PLUGIN_CAVEMAN_ENABLED"] = "1";
  process.env["LIBRETRANSLATE_PLUGIN_CAVEMAN_MCP_URL"] = "http://caveman.test/mcp";
  process.env["LIBRETRANSLATE_PLUGIN_CAVEMAN_PRESET"] = "full";
  process.env["LIBRETRANSLATE_PLUGIN_CAVEMAN_MODE"] = "text";
  process.env["LIBRETRANSLATE_PLUGIN_CAVEMAN_METHOD"] = "mlm";
  process.env["LIBRETRANSLATE_PLUGIN_CAVEMAN_TIMEOUT_MS"] = "900";
  process.env["LIBRETRANSLATE_PLUGIN_CAVEMAN_MAX_CHARS"] = "3000";
  try {
    const fromEnv = readConfig({});
    assert.equal(fromEnv.cavemanEnabled, true);
    assert.equal(fromEnv.cavemanMcpUrl, "http://caveman.test/mcp");
    assert.equal(fromEnv.cavemanPreset, "full");
    assert.equal(fromEnv.cavemanMode, "text");
    assert.equal(fromEnv.cavemanMethod, "mlm");
    assert.equal(fromEnv.cavemanTimeoutMs, 900);
    assert.equal(fromEnv.cavemanMaxChars, 3000);
    const fromOptions = readConfig({ cavemanEnabled: true, cavemanMcpUrl: CAVEMAN_URL, cavemanMethod: "mlm" });
    assert.equal(fromOptions.cavemanEnabled, true);
    assert.equal(fromOptions.cavemanMcpUrl, CAVEMAN_URL);
    assert.equal(fromOptions.cavemanMethod, "mlm");
  } finally {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("LIBRETRANSLATE_PLUGIN_CAVEMAN_")) delete process.env[key];
    }
  }
});

test("readConfig: an invalid caveman timeout falls back instead of disabling the call", () => {
  const config = readConfig({ cavemanTimeoutMs: "nope", cavemanMaxChars: -1 });
  assert.equal(config.cavemanTimeoutMs, 2500);
  assert.equal(config.cavemanMaxChars, 16000);
});

test("compressWithCaveman sends the caveman_compress contract and reads content[0].text", async () => {
  const seen = [];
  const ctx = makeCtx(
    { enabled: true, cavemanEnabled: true, cavemanMcpUrl: CAVEMAN_URL },
    async (url, init) => {
      seen.push({ url, body: JSON.parse(init.body), method: init.method });
      return cavemanReply("Hello world.");
    },
  );
  const config = readConfig({ cavemanMcpUrl: CAVEMAN_URL, cavemanPreset: "full", cavemanMethod: "mlm" });
  const out = await compressWithCaveman("Hello world.", "en", config, ctx.fetch);
  assert.equal(out, "Hello world.");
  assert.equal(seen[0].url, CAVEMAN_URL);
  assert.equal(seen[0].method, "POST");
  assert.deepEqual(seen[0].body, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "caveman_compress",
      arguments: { text: "Hello world.", language: "en", preset: "full", mode: "text", method: "mlm" },
    },
  });
});

test("caveman runs after translation and replaces the translated prompt with the compressed text", async () => {
  const order = [];
  const ctx = makeCtx(
    { enabled: true, cavemanEnabled: true, cavemanMcpUrl: CAVEMAN_URL },
    routedCaveman({
      translate: (init) => {
        order.push("translate");
        assert.equal(JSON.parse(init.body).q, "Bonjour, comment vas-tu ?");
        return new Response(JSON.stringify({ translatedText: "Hello, how are you?" }), { status: 200 });
      },
      caveman: (init) => {
        order.push("caveman");
        const args = JSON.parse(init.body).params.arguments;
        assert.equal(args.text, "Hello, how are you?");
        assert.equal(args.language, "en");
        assert.equal(args.method, "nlp");
        return cavemanReply("Hello, how you?");
      },
    }),
  );
  await plugin.setup(ctx);
  const event = { prompt: { text: "Bonjour, comment vas-tu ?" } };
  await ctx.hooks.prompt(event);

  assert.deepEqual(order, ["translate", "caveman"]);
  assert.ok(event.prompt.text.startsWith("Hello, how you?\n\n(The text above is caveman-compressed"));
});

test("caveman is skipped when cavemanEnabled is false", async () => {
  const ctx = makeCtx(
    { enabled: true, cavemanMcpUrl: CAVEMAN_URL },
    async (url) => {
      if (url === CAVEMAN_URL) throw new Error("caveman must not be called");
      return new Response(JSON.stringify({ translatedText: "Hello, how are you?" }), { status: 200 });
    },
  );
  await plugin.setup(ctx);
  const event = { prompt: { text: "Bonjour, comment vas-tu ?" } };
  await ctx.hooks.prompt(event);
  assert.equal(event.prompt.text, "Hello, how are you?");
});

test("a failing caveman call leaves the translated text untouched and logs the skip", async () => {
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args.join(" "));
  try {
    const ctx = makeCtx(
      { enabled: true, cavemanEnabled: true, cavemanMcpUrl: CAVEMAN_URL },
      routedCaveman({
        translate: () => new Response(JSON.stringify({ translatedText: "Hello, how are you?" }), { status: 200 }),
        caveman: () => new Response('{"error":"boom"}', { status: 502 }),
      }),
    );
    await plugin.setup(ctx);
    const event = { prompt: { text: "Bonjour, comment vas-tu ?" } };
    await ctx.hooks.prompt(event);
    assert.equal(event.prompt.text, "Hello, how are you?");
    assert.ok(errors.some((line) => line.includes("compression skipped") && line.includes("502")));
  } finally {
    console.error = originalError;
  }
});

test("a caveman JSON-RPC error leaves the translated text untouched", async () => {
  const ctx = makeCtx(
    { enabled: true, cavemanEnabled: true, cavemanMcpUrl: CAVEMAN_URL },
    routedCaveman({
      translate: () => new Response(JSON.stringify({ translatedText: "Hello, how are you?" }), { status: 200 }),
      caveman: () =>
        new Response(
          JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Invalid params" } }),
          { status: 200 },
        ),
    }),
  );
  await plugin.setup(ctx);
  const event = { prompt: { text: "Bonjour, comment vas-tu ?" } };
  await ctx.hooks.prompt(event);
  assert.equal(event.prompt.text, "Hello, how are you?");
});

test("a caveman timeout leaves the translated text untouched", async () => {
  const ctx = makeCtx(
    { enabled: true, cavemanEnabled: true, cavemanMcpUrl: CAVEMAN_URL, cavemanTimeoutMs: 20 },
    routedCaveman({
      translate: () => new Response(JSON.stringify({ translatedText: "Hello, how are you?" }), { status: 200 }),
      caveman: () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new Error("timeout")), 1000);
        }),
    }),
  );
  await plugin.setup(ctx);
  const event = { prompt: { text: "Bonjour, comment vas-tu ?" } };
  await ctx.hooks.prompt(event);
  assert.equal(event.prompt.text, "Hello, how are you?");
});

test("caveman never sees protected code or table segments and they stay byte-identical", async () => {
  const seen = [];
  const ctx = makeCtx(
    { enabled: true, cavemanEnabled: true, cavemanMcpUrl: CAVEMAN_URL },
    routedCaveman({
      translate: (init) => {
        const { q } = JSON.parse(init.body);
        // Real translation turns French prose into English; the protected
        // blocks are reconstructed verbatim by the engine.
        const translated = q
          .replace("Voici le code", "Here is the code")
          .replace("et ", "")
          .replace("la fin.", "the end.");
        return new Response(JSON.stringify({ translatedText: translated }), { status: 200 });
      },
      caveman: (init) => {
        seen.push(JSON.parse(init.body).params.arguments.text);
        return cavemanReply("COMPRESSED");
      },
    }),
  );
  await plugin.setup(ctx);
  const original = "Voici le code\n```yaml\nkey: value\n```\n| a | b |\n| - | - |\n| 1 | 2 |\net `x` la fin.";
  const event = { prompt: { text: original } };
  await ctx.hooks.prompt(event);

  assert.equal(seen.length, 2, "one call per prose segment");
  assert.equal(seen.some((text) => text.includes("key: value")), false, "fenced block never leaves the host");
  assert.equal(seen[0].includes("| a | b |"), false, "table never leaves the host");
  assert.equal(seen[0].includes("`x`"), false, "inline code never leaves the host");
  assert.match(event.prompt.text, /```yaml\nkey: value\n```/);
  assert.match(event.prompt.text, /\| a \| b \|\n\| - \| - \|\n\| 1 \| 2 \|/);
  assert.match(event.prompt.text, /`x`/);
  assert.match(event.prompt.text, /COMPRESSED/);
  // each prose segment is compressed on its own, so fences stay on their own line
  assert.match(event.prompt.text, /\n```yaml\nkey: value\n```\n/);
  assert.match(event.prompt.text, /\n\| a \| b \|/);
});

test("prose above cavemanMaxChars skips compression and keeps the translated text", async () => {
  const long = "Bonjour, comment vas-tu ? " + "x".repeat(400);
  const ctx = makeCtx(
    { enabled: true, cavemanEnabled: true, cavemanMcpUrl: CAVEMAN_URL, cavemanMaxChars: 100 },
    routedCaveman({
      translate: () => new Response(JSON.stringify({ translatedText: "Hello, how are you?" }), { status: 200 }),
      caveman: () => {
        throw new Error("caveman must not be called above the cap");
      },
    }),
  );
  await plugin.setup(ctx);
  const event = { prompt: { text: long } };
  await ctx.hooks.prompt(event);
  assert.equal(event.prompt.text, "Hello, how are you?");
});

test("the response leg never calls caveman", async () => {
  const seen = [];
  const ctx = makeCtx(
    { enabled: true, responseEnabled: true, responseTarget: "fr", responseSource: "en", cavemanEnabled: true, cavemanMcpUrl: CAVEMAN_URL },
    async (url, init) => {
      seen.push(url);
      if (url === CAVEMAN_URL) throw new Error("caveman must not be reached from the response leg");
      if (url.endsWith("/translate")) {
        return new Response(JSON.stringify({ translatedText: "Bonjour le monde." }), { status: 200 });
      }
      return new Response(JSON.stringify({ detections: [{ language: "en" }] }), { status: 200 });
    },
  );
  await plugin.setup(ctx);
  const body = `data: {"id":"c1","choices":[{"index":0,"delta":{"content":"Hello world."}}]}\n\ndata: [DONE]\n\n`;
  const event = { kind: "primary", sessionID: "s1", response: new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }) };
  await ctx.hooks["http.response"](event);
  assert.equal(seen.includes(CAVEMAN_URL), false);
});

test("cavemanTimeoutMs caps the caveman call even when timeoutMs is larger", async () => {
  let signal;
  const ctx = makeCtx(
    { enabled: true, cavemanEnabled: true, cavemanMcpUrl: CAVEMAN_URL, timeoutMs: 5000, cavemanTimeoutMs: 20 },
    routedCaveman({
      translate: () => new Response(JSON.stringify({ translatedText: "Hello, how are you?" }), { status: 200 }),
      caveman: (init) => {
        signal = init.signal;
        return new Promise((_, reject) => {
          setTimeout(() => reject(new Error("timeout")), 1000);
        });
      },
    }),
  );
  await plugin.setup(ctx);
  const event = { prompt: { text: "Bonjour, comment vas-tu ?" } };
  await ctx.hooks.prompt(event);
  assert.equal(event.prompt.text, "Hello, how are you?");
  assert.equal(signal.aborted, true, "the caveman call must be aborted at cavemanTimeoutMs");
});

test("negations are masked before compression and restored after, other prose still compresses", async () => {
  const seen = [];
  const ctx = makeCtx(
    { enabled: true, cavemanEnabled: true, cavemanMcpUrl: CAVEMAN_URL },
    routedCaveman({
      translate: (init) => {
        const { q } = JSON.parse(init.body);
        const translated = q
          .replace("Veuillez ne pas appuyer sur le bouton.", "Please do not push the button.")
          .replace("Expliquez les étapes de déploiement en détail.", "Explain the deployment steps in detail.");
        return new Response(JSON.stringify({ translatedText: translated }), { status: 200 });
      },
      caveman: (init) => {
        const text = JSON.parse(init.body).params.arguments.text;
        seen.push(text);
        // The real compressor drops stop words but keeps the placeholder token.
        return cavemanReply(text.replace(/\bPlease\b\s*/, "").trim());
      },
    }),
  );
  await plugin.setup(ctx);
  const original = "Veuillez ne pas appuyer sur le bouton. `x` Expliquez les étapes de déploiement en détail.";
  const event = { prompt: { text: original } };
  await ctx.hooks.prompt(event);

  assert.equal(seen.length, 2, "both prose segments are compressed");
  assert.equal(seen.some((text) => /\bnot\b/i.test(text)), false, "the negation word itself never reaches caveman");
  assert.match(seen[0], /ZQNEG[A-Z]+ZQ/, "the negation is replaced by a placeholder token");
  assert.match(event.prompt.text, /do not push the button\./);
  assert.match(event.prompt.text, /`x`/);
  assert.match(event.prompt.text, /Explain the deployment steps in detail\./);
});

test("French negations are masked and restored as well", async () => {
  const seen = [];
  const ctx = makeCtx(
    { enabled: true, cavemanEnabled: true, cavemanMcpUrl: CAVEMAN_URL, target: "fr" },
    routedCaveman({
      translate: (init) => {
        const { q } = JSON.parse(init.body);
        const translated = q
          .replace("Do not push the button.", "Ne pousse pas le bouton.")
          .replace("Explain the deployment steps in detail.", "Explique les étapes de déploiement en détail.");
        return new Response(JSON.stringify({ translatedText: translated }), { status: 200 });
      },
      caveman: (init) => {
        const text = JSON.parse(init.body).params.arguments.text;
        seen.push(text);
        return cavemanReply(text.replace(/\bNe\b/, "").trim());
      },
    }),
  );
  await plugin.setup(ctx);
  const original = "Do not push the button. `x` Explain the deployment steps in detail.";
  const event = { prompt: { text: original } };
  await ctx.hooks.prompt(event);

  assert.equal(seen.length, 2);
  assert.equal(seen.some((text) => /\bpas\b/i.test(text)), false, "French negation words never reach caveman");
  assert.match(seen[0], /ZQNEG[A-Z]+ZQ/);
  assert.match(event.prompt.text, /Ne pousse pas le bouton\./);
  assert.match(event.prompt.text, /`x`/);
});

test("a segment whose negation placeholder is dropped falls back to the uncompressed text", async () => {
  const ctx = makeCtx(
    { enabled: true, cavemanEnabled: true, cavemanMcpUrl: CAVEMAN_URL },
    routedCaveman({
      translate: (init) => new Response(JSON.stringify({ translatedText: JSON.parse(init.body).q }), { status: 200 }),
      caveman: () => cavemanReply("COMPRESSED WITHOUT PLACEHOLDER"),
    }),
  );
  await plugin.setup(ctx);
  const original = "Do not push the button. `x` Explain the deployment steps in detail.";
  const event = { prompt: { text: original } };
  await ctx.hooks.prompt(event);
  assert.match(event.prompt.text, /Do not push the button\./);
});

test("the decompression hint is appended after a compressed prompt", async () => {
  const ctx = makeCtx(
    { enabled: true, cavemanEnabled: true, cavemanMcpUrl: CAVEMAN_URL },
    routedCaveman({
      translate: () => new Response(JSON.stringify({ translatedText: "Hello, how are you?" }), { status: 200 }),
      caveman: () => cavemanReply("Hello, how you?"),
    }),
  );
  await plugin.setup(ctx);
  const event = { prompt: { text: "Bonjour, comment vas-tu ?" } };
  await ctx.hooks.prompt(event);
  assert.match(event.prompt.text, /^Hello, how you\?\n\n\(The text above is caveman-compressed:/);
});

test("the decompression hint is not appended when cavemanDecompressHint is false", async () => {
  const ctx = makeCtx(
    { enabled: true, cavemanEnabled: true, cavemanMcpUrl: CAVEMAN_URL, cavemanDecompressHint: false },
    routedCaveman({
      translate: () => new Response(JSON.stringify({ translatedText: "Hello, how are you?" }), { status: 200 }),
      caveman: () => cavemanReply("Hello, how you?"),
    }),
  );
  await plugin.setup(ctx);
  const event = { prompt: { text: "Bonjour, comment vas-tu ?" } };
  await ctx.hooks.prompt(event);
  assert.equal(event.prompt.text, "Hello, how you?");
});

test("no decompression hint when compression failed or left the text unchanged", async () => {
  const ctx = makeCtx(
    { enabled: true, cavemanEnabled: true, cavemanMcpUrl: CAVEMAN_URL, cavemanTimeoutMs: 20 },
    routedCaveman({
      translate: () => new Response(JSON.stringify({ translatedText: "Hello, how are you?" }), { status: 200 }),
      caveman: () => new Response('{"error":"down"}', { status: 503 }),
    }),
  );
  await plugin.setup(ctx);
  const event = { prompt: { text: "Bonjour, comment vas-tu ?" } };
  await ctx.hooks.prompt(event);
  assert.equal(event.prompt.text, "Hello, how are you?");
});

test("the negation guard covers the full upstream NEGATION_TOKENS list", async () => {
  const seen = [];
  const ctx = makeCtx(
    { enabled: true, cavemanEnabled: true, cavemanMcpUrl: CAVEMAN_URL, cavemanDecompressHint: false },
    routedCaveman({
      translate: (init) => new Response(JSON.stringify({ translatedText: JSON.parse(init.body).q }), { status: 200 }),
      caveman: (init) => {
        const text = JSON.parse(init.body).params.arguments.text;
        seen.push(text);
        return cavemanReply(text);
      },
    }),
  );
  await plugin.setup(ctx);
  const original = "Nothing happens. Neither A nor B. Nobody knows. `x` Explain the deployment steps.";
  const event = { prompt: { text: original } };
  await ctx.hooks.prompt(event);
  const all = seen.join("\n");
  for (const word of ["Nothing", "Neither", "nor", "Nobody"]) {
    assert.equal(all.toLowerCase().includes(word.toLowerCase()), false, `${word} must not reach caveman`);
  }
  assert.match(event.prompt.text, /Nothing happens\./);
  assert.match(event.prompt.text, /Neither A nor B\./);
  assert.match(event.prompt.text, /Nobody knows\./);
});
