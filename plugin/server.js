/**
 * Both legs of the translation pipeline: `prompt` rewrites the user's text at
 * admission, `http.response` rewrites the assistant's text in the provider
 * stream. Both call this repo's HTTP face, not the engine - the engine listens
 * on the container's loopback and is unreachable here.
 *
 * Only human-visible text crosses either leg: tool-call deltas, reasoning
 * deltas, code spans and subagent sessions are excluded by construction.
 * Fail-open is the contract - any error leaves the original bytes untouched.
 */

import { collectContent, rewriteSse, responseWith } from "./sse.js";
import { translateSegments } from "./segments.js";

const DEFAULTS = {
  enabled: false,
  url: "http://127.0.0.1:8787",
  target: "en",
  timeoutMs: 5000,
  minChars: 12,
  responseEnabled: false,
  responseTarget: "fr",
  source: "auto",
  responseSource: "auto",
  fallbackSource: "",
  responseFallbackSource: "",
};

const MAX_PARENT_LOOKUPS = 500;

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

function readFlag(action, backoff) {
  if (typeof action === "boolean") return action;
  return (backoff ?? "").trim() === "1";
}

/** Precedence: explicit options, then environment, then defaults. */
function readConfig(options) {
  const raw = options ?? {};
  const env = process.env;
  return {
    enabled: readFlag(raw["enabled"], env["LIBRETRANSLATE_PLUGIN_ENABLED"]),
    url: String(raw["url"] ?? env["LIBRETRANSLATE_PLUGIN_URL"] ?? DEFAULTS.url).replace(/\/+$/, ""),
    target: String(raw["target"] ?? env["LIBRETRANSLATE_PLUGIN_TARGET"] ?? DEFAULTS.target),
    timeoutMs: readPositiveInt(raw["timeoutMs"] ?? env["LIBRETRANSLATE_PLUGIN_TIMEOUT_MS"], DEFAULTS.timeoutMs),
    minChars: readPositiveInt(raw["minChars"] ?? env["LIBRETRANSLATE_PLUGIN_MIN_CHARS"], DEFAULTS.minChars),
    responseEnabled: readFlag(raw["responseEnabled"], env["LIBRETRANSLATE_PLUGIN_RESPONSE_ENABLED"]),
    responseTarget: String(
      raw["responseTarget"] ?? env["LIBRETRANSLATE_PLUGIN_RESPONSE_TARGET"] ?? DEFAULTS.responseTarget,
    ),
    source: String(raw["source"] ?? env["LIBRETRANSLATE_PLUGIN_SOURCE"] ?? DEFAULTS.source),
    responseSource: String(raw["responseSource"] ?? env["LIBRETRANSLATE_PLUGIN_RESPONSE_SOURCE"] ?? DEFAULTS.responseSource),
    fallbackSource: String(raw["fallbackSource"] ?? env["LIBRETRANSLATE_PLUGIN_FALLBACK_SOURCE"] ?? DEFAULTS.fallbackSource),
    responseFallbackSource: String(
      raw["responseFallbackSource"] ?? env["LIBRETRANSLATE_PLUGIN_RESPONSE_FALLBACK_SOURCE"] ?? DEFAULTS.responseFallbackSource,
    ),
  };
}

async function postJson(url, payload, config, fetchImpl) {
  if (config.deadline !== undefined && Date.now() > config.deadline) {
    throw new Error("leg deadline exceeded; the remaining fragments stay as they are");
  }
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(config.timeoutMs),
  });
  const bodyText = await response.text();
  if (!response.ok) {
    throw new Error(`${url} failed: HTTP ${response.status} - ${bodyText.slice(0, 200)}`);
  }
  try {
    return JSON.parse(bodyText);
  } catch {
    throw new Error(`${url} returned non-JSON: ${bodyText.slice(0, 200)}`);
  }
}

/** Throws on any failure; the caller decides what a failure means. */
async function translateText(text, config, fetchImpl) {
  const parsed = await postJson(
    `${config.url}/translate`,
    { q: text, source: config.source ?? "auto", target: config.target, format: "text" },
    config,
    fetchImpl,
  );
  const translated = parsed?.translatedText;
  if (typeof translated !== "string") {
    throw new Error(`POST /translate returned no translatedText: ${JSON.stringify(parsed).slice(0, 200)}`);
  }
  return translated;
}

/**
 * langdetect misclassifies short fragments (a 17-character French line came
 * back as Italian, which the shim refuses). One retry with the language the leg
 * expects turns that into a translation instead of an untranslated fragment.
 */
async function translateWithFallback(text, config, fetchImpl, fallbackSource) {
  try {
    return await translateText(text, config, fetchImpl);
  } catch (error) {
    if (config.source !== "auto" || !fallbackSource) throw error;
    return translateText(text, { ...config, source: fallbackSource }, fetchImpl);
  }
}

async function detectLanguage(text, config, fetchImpl) {
  const parsed = await postJson(`${config.url}/detect`, { q: text }, config, fetchImpl);
  const first = Array.isArray(parsed?.detections) ? parsed.detections[0] : undefined;
  return typeof first?.language === "string" ? first.language : null;
}

/**
 * A subagent session carries a parent: its prompts and replies are internal,
 * not messages between the user and the assistant. A failed lookup counts as
 * an orchestrator so a session is never silently skipped.
 */
async function isChildSession(ctx, cache, sessionID) {
  let known = cache.get(sessionID);
  if (!known) {
    known = (async () => {
      if (typeof ctx.session?.get !== "function") return false;
      try {
        const info = await ctx.session.get({ sessionID });
        const parentID = info?.parentID;
        return typeof parentID === "string" && parentID.length > 0;
      } catch {
        return false;
      }
    })();
    cache.set(sessionID, known);
    if (cache.size > MAX_PARENT_LOOKUPS) cache.delete(cache.keys().next().value);
  }
  return known;
}

const plugin = {
  id: "libretranslate-prompt",

  async setup(ctx) {
    const config = readConfig(ctx.options);
    const fetchImpl = typeof ctx.fetch === "function" ? ctx.fetch : fetch;
    const parents = new Map();

    if (!config.enabled && !config.responseEnabled) {
      console.error("[libretranslate-prompt] disabled (set options.enabled / options.responseEnabled)");
      return;
    }

    if (config.enabled) {
      console.error(
        `[libretranslate-prompt] prompt leg: ${config.url} -> ${config.target} ` +
          `(timeout ${config.timeoutMs} ms, min ${config.minChars} chars)`,
      );
      await ctx.session.hook("prompt", async (event) => {
        const deadline = Date.now() + config.timeoutMs;
        const original = event.prompt?.text;
        if (!isTranslatable(original, config.minChars)) return;
        if (await isChildSession(ctx, parents, event.sessionID)) return;
        try {
          const translated = await translateSegments(original, config.minChars, (segment) =>
            translateWithFallback(segment, { ...config, deadline }, fetchImpl, config.fallbackSource),
          );
          if (translated.trim().length === 0 || translated === original) return;
          event.prompt.text = translated;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.error(`[libretranslate-prompt] prompt skipped, left untouched: ${message}`);
        }
      });
    }

    if (config.responseEnabled) {
      console.error(
        `[libretranslate-prompt] response leg: ${config.url} -> ${config.responseTarget} ` +
          `(timeout ${config.timeoutMs} ms, code spans protected)`,
      );
      await ctx.session.hook("http.response", async (event) => {
        if (event.kind !== "primary") return;
        if (await isChildSession(ctx, parents, event.sessionID)) return;
        const original = event.response;
        const contentType = original.headers.get("content-type") ?? "";
        if (!contentType.includes("text/event-stream")) return;

        let bodyText;
        try {
          bodyText = await original.text();
        } catch {
          return;
        }

        // The budget covers the translation work, not the model's generation:
        // reading the stream above already took as long as the model took, so a
        // deadline taken at hook entry is always expired by now.
        const deadline = Date.now() + config.timeoutMs;

        try {
          const { text } = collectContent(bodyText);
          if (!isTranslatable(text, config.minChars)) {
            event.response = responseWith(original, bodyText);
            return;
          }
          const forced = config.responseSource !== "auto" && config.responseSource.length > 0;
          if (!forced) {
              const detected = await detectLanguage(text, { ...config, deadline }, fetchImpl);
            if (detected === null || detected === config.responseTarget) {
              event.response = responseWith(original, bodyText);
              return;
            }
          }
          const translated = await translateSegments(text, config.minChars, (segment) =>
            translateWithFallback(
              segment,
              { ...config, source: config.responseSource, target: config.responseTarget, deadline },
              fetchImpl,
              config.responseFallbackSource,
            ),
          );
          event.response =
            translated === text
              ? responseWith(original, bodyText)
              : responseWith(original, rewriteSse(bodyText, translated));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.error(`[libretranslate-prompt] response skipped, left untouched: ${message}`);
          event.response = responseWith(original, bodyText);
        }
      });
    }
  },
};

export default plugin;
export { isTranslatable, readConfig, translateText, detectLanguage, isChildSession };
