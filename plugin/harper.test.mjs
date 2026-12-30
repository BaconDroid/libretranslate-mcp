import assert from "node:assert/strict";
import test from "node:test";

import plugin, { correctResponseText, readConfig } from "./server.js";
import { createHarperClient } from "./harper.js";

const chunk = (delta, extra = {}) =>
  `data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta, ...extra }] })}\n\n`;

const sseBody = (...parts) => parts.join("") + "data: [DONE]\n\n";

function makeCtx(options, { fetchImpl } = {}) {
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
      get: async () => ({ id: "x" }),
    },
  };
}

test("Harper client returns LanguageTool-shaped matches and rejects bad budgets or languages", async () => {
  const client = createHarperClient({ language: "en-US" });
  try {
    const matches = await client.check("She go to the store. This is an test.", 5000);
    const go = matches.find((match) => match.replacements.some((item) => item.value === "goes"));
    assert.ok(go);
    assert.equal(go.offset, 4);
    assert.equal(go.length, 2);
    assert.equal(go.rule.category.id, "GRAMMAR");
    const article = matches.find((match) => match.replacements.some((item) => item.value === "a"));
    assert.ok(article);
    assert.equal(article.rule.category.id, "GRAMMAR");

    await assert.rejects(client.check("x", 0), /budget/);
  } finally {
    await client.close();
  }

  const french = createHarperClient({ language: "fr" });
  await assert.rejects(french.check("Bonjour", 5000), /English only/);
  await french.close();
});

test("correctResponseText corrects English with Harper and skips style suggestions", async () => {
  const client = createHarperClient({ language: "en-US" });
  try {
    const corrected = await correctResponseText(
      "She go to the store. This is an test. The the cat sat.",
      { responseCorrectEngine: "harper", timeoutMs: 5000, disabledCategories: ["MISC"] },
      async () => {
        throw new Error("fetch must not be called for harper");
      },
      client,
    );
    assert.equal(corrected, "She goes to the store. This is a test. The the cat sat.");
  } finally {
    await client.close();
  }
});

test("the response leg corrects English with Harper before translation", async () => {
  const seen = [];
  const ctx = makeCtx(
    {
      responseEnabled: true,
      responseTarget: "fr",
      responseSource: "en",
      responseCorrectEnabled: true,
      responseCorrectLanguage: "en-US",
      responseCorrectEngine: "harper",
      timeoutMs: 5000,
    },
    {
      fetchImpl: async (url, init) => {
        assert.ok(url.endsWith("/translate"));
        const body = JSON.parse(init.body);
        seen.push(body.q);
        return new Response(JSON.stringify({ translatedText: `FR(${body.q})` }), { status: 200 });
      },
    },
  );
  const cleanup = await plugin.setup(ctx);
  try {
    const body = sseBody(chunk({ content: "She go to the store." }));
    const event = {
      kind: "primary",
      sessionID: "s1",
      response: new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
    };
    await ctx.hooks["http.response"](event);
    const out = await event.response.text();
    assert.match(out, /FR\(She goes to the store\.\)/);
    assert.deepEqual(seen, ["She goes to the store."]);
  } finally {
    await cleanup();
  }
});

test("readConfig reads responseCorrectEngine from options and environment", () => {
  assert.equal(readConfig({}).responseCorrectEngine, "languagetool");
  assert.equal(readConfig({ responseCorrectEngine: "harper" }).responseCorrectEngine, "harper");
  const previous = process.env["LIBRETRANSLATE_PLUGIN_RESPONSE_CORRECT_ENGINE"];
  process.env["LIBRETRANSLATE_PLUGIN_RESPONSE_CORRECT_ENGINE"] = "harper";
  try {
    assert.equal(readConfig({}).responseCorrectEngine, "harper");
  } finally {
    if (previous === undefined) delete process.env["LIBRETRANSLATE_PLUGIN_RESPONSE_CORRECT_ENGINE"];
    else process.env["LIBRETRANSLATE_PLUGIN_RESPONSE_CORRECT_ENGINE"] = previous;
  }
});
