import assert from "node:assert/strict";
import test from "node:test";

import plugin, {
  applyCorrections,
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
    { enabled: true, correctEnabled: true, languageToolUrl: "http://lt.test/v2" },
    async (url, init) => {
      calls.push({ url, init });
      if (url === "http://lt.test/v2/check") {
        const matches = [
          {
            offset,
            length: 2,
            replacements: [{ value: "ça" }, { value: "CA" }],
            rule: { issueType: "misspelling" },
          },
        ];
        return new Response(JSON.stringify({ matches }), { status: 200 });
      }
      const body = JSON.parse(init.body);
      return new Response(JSON.stringify({ translatedText: `EN(${body.q.trim()})` }), { status: 200 });
    },
  );
  await plugin.setup(ctx);

  const event = { prompt: { text } };
  await ctx.hooks.prompt(event);

  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "http://lt.test/v2/check");
  assert.equal(calls[0].init.method, "POST");
  assert.match(calls[0].init.headers["Content-Type"], /application\/x-www-form-urlencoded/);
  assert.equal(
    calls[0].init.body,
    new URLSearchParams({ text, language: "auto" }).toString(),
  );
  assert.equal(JSON.parse(calls[1].init.body).q, "Bonjour, ça marche bien.");
  assert.equal(event.prompt.text, "EN(Bonjour, ça marche bien.)");
});

test("a LanguageTool outage is logged, skipped, and translation still runs on the original prompt", async () => {
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args.join(" "));
  try {
    const ctx = makeCtx(
      { enabled: true, correctEnabled: true, languageToolUrl: "http://lt.test/v2" },
      async (url) => {
        if (url === "http://lt.test/v2/check") {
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
    { enabled: true, correctEnabled: true, timeoutMs: 200, languageToolUrl: "http://lt.test/v2" },
    async (url, init) => {
      seen.push(url);
      if (url === "http://lt.test/v2/check") {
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
    { enabled: true, correctEnabled: true, languageToolUrl: "http://lt.test/v2" },
    async (url) => {
      if (url === "http://lt.test/v2/check") {
        const matches = [
          {
            offset,
            length: 2,
            replacements: [{ value: "ça" }],
            rule: { issueType: "misspelling" },
          },
        ];
        return new Response(JSON.stringify({ matches }), { status: 200 });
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
    { enabled: true, correctEnabled: true, languageToolUrl: "http://lt.test/v2" },
    async (url, init) => {
      if (url === "http://lt.test/v2/check") {
        seen.push(new URLSearchParams(init.body).get("text"));
        return new Response('{"matches":[]}', { status: 200 });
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
      replacements: [{ value: "\u202f?" }],
      rule: { id: "FRENCH_WHITESPACE", issueType: "uncategorized", category: { id: "MISC" } },
    },
  ];
  const result = await correctText(
    "Les enfant joue ?",
    {
      languageToolUrl: "http://lt.test/v2",
      correctLanguage: "fr",
      timeoutMs: 1000,
      disabledCategories: ["MISC"],
    },
    async () => new Response(JSON.stringify({ matches }), { status: 200 }),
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

test("correctText fails loudly on a malformed LanguageTool body", async () => {
  await assert.rejects(
    () =>
      correctText(
        "Bonjour",
        { languageToolUrl: "http://lt.test/v2", correctLanguage: "fr", timeoutMs: 1000 },
        async () => new Response('{"nope":true}', { status: 200 }),
      ),
    /no matches array/,
  );
});

test("correctText uses grammaria when configured and applies its matches", async () => {
  const calls = [];
  const fakeClient = {
    async check(text, timeoutMs) {
      calls.push({ text, timeoutMs });
      return [
        {
          offset: 0,
          length: 5,
          replacements: [{ value: "Bonjour" }],
          rule: { id: "STUB", issueType: "uncategorized", category: { id: "AGREEMENT" } },
        },
        {
          offset: 5,
          length: 1,
          replacements: [{ value: "\u202f?" }],
          rule: { id: "FRENCH_WHITESPACE", issueType: "uncategorized", category: { id: "MISC" } },
        },
      ];
    },
  };
  const result = await correctText(
    "Salut ?",
    {
      correctEngine: "grammaria",
      correctLanguage: "fr",
      timeoutMs: 1000,
      disabledCategories: ["MISC"],
    },
    async () => {
      throw new Error("fetch must not be called for grammaria");
    },
    fakeClient,
  );

  assert.equal(result, "Bonjour ?");
  assert.deepEqual(calls, [{ text: "Salut ?", timeoutMs: 1000 }]);
});
