
import { collectContent, rewriteSse, responseWith } from "./sse.js";
import { refineSegments } from "./segments.js";
import { createGrammariaClient } from "./grammaria.js";
import { createHarperClient } from "./harper.js";

const DEFAULTS = {
  enabled: false,
  url: "http://127.0.0.1:8787",
  target: "en",
  timeoutMs: 5000,
  responseEnabled: false,
  responseTarget: "fr",
  source: "auto",
  responseSource: "auto",
  fallbackSource: "",
  responseFallbackSource: "",
  correctEnabled: false,
  correctEngine: "languagetool",
  languageToolUrl: "http://127.0.0.1:8010/v2",
  correctLanguage: "auto",
  grammariaBinary: "/root/.local/share/opencode/grammaria/grammaria",
  grammariaData: "/root/.local/share/opencode/grammaria/assets/fr",
  disabledCategories: ["MISC"],
  responseCorrectEnabled: false,
  responseCorrectEngine: "languagetool",
  responseCorrectLanguage: "auto",
};

const MAX_PARENT_LOOKUPS = 500;

function isTranslatable(text) {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  if (trimmed.startsWith("/")) return false;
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

function readList(value, fallback) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  if (typeof value === "string") return value.split(",").map((item) => item.trim()).filter(Boolean);
  return fallback;
}

function readConfig(options) {
  const raw = options ?? {};
  const env = process.env;
  return {
    enabled: readFlag(raw["enabled"], env["LIBRETRANSLATE_PLUGIN_ENABLED"]),
    url: String(raw["url"] ?? env["LIBRETRANSLATE_PLUGIN_URL"] ?? DEFAULTS.url).replace(/\/+$/, ""),
    target: String(raw["target"] ?? env["LIBRETRANSLATE_PLUGIN_TARGET"] ?? DEFAULTS.target),
    timeoutMs: readPositiveInt(raw["timeoutMs"] ?? env["LIBRETRANSLATE_PLUGIN_TIMEOUT_MS"], DEFAULTS.timeoutMs),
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
    correctEnabled: readFlag(raw["correctEnabled"], env["LIBRETRANSLATE_PLUGIN_CORRECT_ENABLED"]),
    correctEngine: String(
      raw["correctEngine"] ?? env["LIBRETRANSLATE_PLUGIN_CORRECT_ENGINE"] ?? DEFAULTS.correctEngine,
    ),
    languageToolUrl: String(
      raw["languageToolUrl"] ?? env["LIBRETRANSLATE_PLUGIN_LT_URL"] ?? DEFAULTS.languageToolUrl,
    ).replace(/\/+$/, ""),
    correctLanguage: String(
      raw["correctLanguage"] ?? env["LIBRETRANSLATE_PLUGIN_LT_LANGUAGE"] ?? DEFAULTS.correctLanguage,
    ),
    grammariaBinary: String(
      raw["grammariaBinary"] ?? env["LIBRETRANSLATE_PLUGIN_GRAMMARIA_BINARY"] ?? DEFAULTS.grammariaBinary,
    ),
    grammariaData: String(
      raw["grammariaData"] ?? env["LIBRETRANSLATE_PLUGIN_GRAMMARIA_DATA"] ?? DEFAULTS.grammariaData,
    ),
    disabledCategories: readList(
      raw["disabledCategories"] ?? env["LIBRETRANSLATE_PLUGIN_LT_DISABLED_CATEGORIES"],
      DEFAULTS.disabledCategories,
    ),
    responseCorrectEnabled: readFlag(
      raw["responseCorrectEnabled"],
      env["LIBRETRANSLATE_PLUGIN_RESPONSE_CORRECT_ENABLED"],
    ),
    responseCorrectEngine: String(
      raw["responseCorrectEngine"] ??
        env["LIBRETRANSLATE_PLUGIN_RESPONSE_CORRECT_ENGINE"] ??
        DEFAULTS.responseCorrectEngine,
    ),
    responseCorrectLanguage: String(
      raw["responseCorrectLanguage"] ??
        env["LIBRETRANSLATE_PLUGIN_RESPONSE_LT_LANGUAGE"] ??
        DEFAULTS.responseCorrectLanguage,
    ),
  };
}

function requestTimeout(config) {
  if (config.deadline === undefined) return config.timeoutMs;
  const remaining = config.deadline - Date.now();
  if (remaining <= 0) throw new Error("leg deadline exceeded; the remaining fragments stay as they are");
  return Math.min(config.timeoutMs, remaining);
}

async function postJson(url, payload, config, fetchImpl) {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(requestTimeout(config)),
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

async function postForm(url, params, config, fetchImpl) {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(requestTimeout(config)),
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

const COMBINING_MARKS = /\p{M}+/gu;

function foldDiacritics(text) {
  return text.normalize("NFD").replace(COMBINING_MARKS, "");
}

function matchCategory(match) {
  const category = match?.rule?.category;
  const id = typeof category === "string" ? category : category?.id;
  return String(id ?? "").toUpperCase();
}

function pickReplacement(text, match, disabledCategories) {
  if (disabledCategories?.has(matchCategory(match))) return null;
  const replacements = Array.isArray(match?.replacements)
    ? match.replacements
        .map((item) => item?.value)
        .filter((value) => typeof value === "string" && value.length > 0)
    : [];
  const offset = match?.offset;
  const length = match?.length;
  if (replacements.length === 0) return null;
  if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length <= 0) return null;
  if (offset + length > text.length) return null;
  const original = text.slice(offset, offset + length);
  const first = replacements[0];
  if (first === original) return null;
  const issueType = String(match?.rule?.issueType ?? "").toLowerCase();
  if (issueType === "misspelling") {
    return foldDiacritics(original) === foldDiacritics(first) ? first : null;
  }
  if (issueType === "style") return null;
  return replacements.length === 1 ? first : null;
}

export function applyCorrections(text, matches, disabledCategories = []) {
  if (!Array.isArray(matches) || matches.length === 0) return text;
  const disabled = new Set((disabledCategories ?? []).map((category) => String(category).toUpperCase()));
  const ordered = [...matches].sort((a, b) => (a?.offset ?? 0) - (b?.offset ?? 0));
  const chosen = [];
  let lastEnd = 0;
  for (const match of ordered) {
    const replacement = pickReplacement(text, match, disabled);
    if (replacement === null || match.offset < lastEnd) continue;
    chosen.push({ offset: match.offset, length: match.length, replacement });
    lastEnd = match.offset + match.length;
  }
  if (chosen.length === 0) return text;
  let cursor = 0;
  let corrected = "";
  for (const change of chosen) {
    corrected += text.slice(cursor, change.offset) + change.replacement;
    cursor = change.offset + change.length;
  }
  return corrected + text.slice(cursor);
}

export async function correctWithLanguageTool(text, config, fetchImpl) {
  const parsed = await postForm(
    `${config.languageToolUrl}/check`,
    { text, language: config.correctLanguage ?? "auto" },
    config,
    fetchImpl,
  );
  if (!Array.isArray(parsed?.matches)) {
    throw new Error(`POST ${config.languageToolUrl}/check returned no matches array: ${JSON.stringify(parsed).slice(0, 200)}`);
  }
  return applyCorrections(text, parsed.matches, config.disabledCategories);
}

export async function correctText(text, config, fetchImpl, grammariaClient) {
  if (String(config.correctEngine ?? "languagetool").toLowerCase() === "grammaria") {
    if (!grammariaClient) throw new Error("grammaria correction requested but no client is configured");
    const matches = await grammariaClient.check(text, requestTimeout(config));
    return applyCorrections(text, matches, config.disabledCategories);
  }
  return correctWithLanguageTool(text, config, fetchImpl);
}

export async function correctResponseText(text, config, fetchImpl, harperClient) {
  if (String(config.responseCorrectEngine ?? "languagetool").toLowerCase() === "harper") {
    if (!harperClient) throw new Error("harper correction requested but no client is configured");
    const matches = await harperClient.check(text, requestTimeout(config));
    return applyCorrections(text, matches, config.disabledCategories);
  }
  return correctWithLanguageTool(text, config, fetchImpl);
}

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
    const grammaria =
      config.enabled &&
      config.correctEnabled &&
      String(config.correctEngine).toLowerCase() === "grammaria"
        ? createGrammariaClient({
            binary: config.grammariaBinary,
            dataDir: config.grammariaData,
            timeoutMs: config.timeoutMs,
          })
        : null;
    const harper =
      config.responseEnabled &&
      config.responseCorrectEnabled &&
      String(config.responseCorrectEngine).toLowerCase() === "harper"
        ? createHarperClient({ language: config.responseCorrectLanguage })
        : null;

    if (!config.enabled && !config.responseEnabled) {
      console.error("[libretranslate-prompt] disabled (set options.enabled / options.responseEnabled)");
      return;
    }

    if (config.enabled) {
      console.error(
        `[libretranslate-prompt] prompt leg: ${config.url} -> ${config.target} ` +
          `(timeout ${config.timeoutMs} ms)` +
          (config.correctEnabled ? `, correct with ${config.correctEngine} first` : ""),
      );
      await ctx.session.hook("prompt", async (event) => {
        const started = Date.now();
        const deadline = started + config.timeoutMs;
        const correctDeadline = started + Math.floor(config.timeoutMs / 2);
        const original = event.prompt?.text;
        if (!isTranslatable(original)) return;
        if (await isChildSession(ctx, parents, event.sessionID)) return;
        try {
          const translated = await refineSegments(original, {
            correct: config.correctEnabled
              ? (segment) =>
                  correctText(segment, { ...config, deadline: correctDeadline }, fetchImpl, grammaria)
              : undefined,
            translate: (segment) =>
              translateWithFallback(segment, { ...config, deadline }, fetchImpl, config.fallbackSource),
            onError: (stage, error) => {
              const message = error instanceof Error ? error.message : String(error);
              console.error(`[libretranslate-prompt] ${stage} skipped, left untouched: ${message}`);
            },
          });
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
          `(timeout ${config.timeoutMs} ms, code spans protected)` +
          (config.responseCorrectEnabled ? `, correct with ${config.responseCorrectEngine} first` : ""),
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

        const started = Date.now();
        const deadline = started + config.timeoutMs;
        const correctDeadline = started + Math.floor(config.timeoutMs / 2);

        try {
          const { text } = collectContent(bodyText);
          if (!isTranslatable(text)) {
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
          const translated = await refineSegments(text, {
            correct: config.responseCorrectEnabled
              ? (segment) =>
                  correctResponseText(
                    segment,
                    {
                      ...config,
                      correctLanguage: config.responseCorrectLanguage,
                      deadline: correctDeadline,
                    },
                    fetchImpl,
                    harper,
                  )
              : undefined,
            translate: (segment) =>
              translateWithFallback(
                segment,
                { ...config, source: config.responseSource, target: config.responseTarget, deadline },
                fetchImpl,
                config.responseFallbackSource,
              ),
            onError: (stage, error) => {
              const message = error instanceof Error ? error.message : String(error);
              console.error(`[libretranslate-prompt] response ${stage} skipped, left untouched: ${message}`);
            },
          });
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

    return () => {
      grammaria?.close();
      harper?.close().catch(() => {});
    };
  },
};

export default plugin;
export {
  isTranslatable,
  readConfig,
  translateText,
  detectLanguage,
  isChildSession,
};
