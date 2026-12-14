/**
 * libretranslate-prompt: the prompt leg of the translation pipeline.
 *
 * Calls this repo's `POST /translate` on the MCP server rather than the engine:
 * the engine listens on the container's loopback and is unreachable from the
 * host. Fail-open is the contract - any error, timeout, or unexpected shape
 * leaves the prompt byte-identical, because a stage that can block a message is
 * worse than no stage.
 */

const DEFAULTS = {
  enabled: false,
  url: "http://127.0.0.1:8787",
  target: "en",
  timeoutMs: 5000,
  minChars: 12,
};

function isTranslatable(text, minChars) {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  if (trimmed.length < minChars) return false;
  if (trimmed.startsWith("/")) return false;
  // A bare URL is not prose, and the engine rewrites its characters.
  if (/^https?:\/\/\S+$/u.test(trimmed)) return false;
  if (!/\p{L}/u.test(trimmed)) return false;
  return true;
}

function readPositiveInt(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

/** Precedence: explicit options, then environment, then defaults. */
function readConfig(options) {
  const raw = options ?? {};
  const env = process.env;
  const enabled =
    typeof raw["enabled"] === "boolean"
      ? raw["enabled"]
      : (env["LIBRETRANSLATE_PLUGIN_ENABLED"] ?? "").trim() === "1";
  const url = String(raw["url"] ?? env["LIBRETRANSLATE_PLUGIN_URL"] ?? DEFAULTS.url).replace(/\/+$/, "");
  const target = String(raw["target"] ?? env["LIBRETRANSLATE_PLUGIN_TARGET"] ?? DEFAULTS.target);
  const timeoutMs = readPositiveInt(raw["timeoutMs"] ?? env["LIBRETRANSLATE_PLUGIN_TIMEOUT_MS"], DEFAULTS.timeoutMs);
  const minChars = readPositiveInt(raw["minChars"] ?? env["LIBRETRANSLATE_PLUGIN_MIN_CHARS"], DEFAULTS.minChars);
  return { enabled, url, target, timeoutMs, minChars };
}

/** Throws on any failure; the caller decides what a failure means. */
async function translateText(text, config, fetchImpl) {
  const response = await fetchImpl(`${config.url}/translate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ q: text, source: "auto", target: config.target, format: "text" }),
    signal: AbortSignal.timeout(config.timeoutMs),
  });

  const bodyText = await response.text();
  if (!response.ok) {
    throw new Error(`POST /translate failed: HTTP ${response.status} - ${bodyText.slice(0, 200)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new Error(`POST /translate returned non-JSON: ${bodyText.slice(0, 200)}`);
  }
  const translated = parsed?.translatedText;
  if (typeof translated !== "string") {
    throw new Error(`POST /translate returned no translatedText: ${bodyText.slice(0, 200)}`);
  }
  return translated;
}

const plugin = {
  id: "libretranslate-prompt",

  async setup(ctx) {
    const config = readConfig(ctx.options);
    if (!config.enabled) {
      console.error("[libretranslate-prompt] disabled (set options.enabled or LIBRETRANSLATE_PLUGIN_ENABLED=1)");
      return;
    }

    const fetchImpl = typeof ctx.fetch === "function" ? ctx.fetch : fetch;
    console.error(
      `[libretranslate-prompt] enabled: ${config.url} -> ${config.target} ` +
        `(timeout ${config.timeoutMs} ms, min ${config.minChars} chars)`,
    );

    await ctx.session.hook("prompt", async (event) => {
      const original = event.prompt?.text;
      if (!isTranslatable(original, config.minChars)) return;
      try {
        const translated = await translateText(original, config, fetchImpl);
        if (translated.trim().length === 0 || translated === original) return;
        event.prompt.text = translated;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[libretranslate-prompt] skipped, prompt left untouched: ${message}`);
      }
    });
  },
};

export default plugin;
export { isTranslatable, readConfig, translateText };
