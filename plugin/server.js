
import { collectContent, rewriteSse, responseWith } from "./sse.js";
import { refineSegments, splitSegments } from "./segments.js";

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
  languageToolMcpUrl: "http://127.0.0.1:3456/mcp",
  correctEngine: "grammaria",
  correctLanguage: "auto",
  disabledCategories: ["MISC"],
  responseCorrectEnabled: false,
  responseCorrectEngine: "harper",
  responseCorrectLanguage: "auto",
  cavemanEnabled: false,
  cavemanMcpUrl: "http://127.0.0.1:3001/mcp",
  cavemanPreset: "lite",
  cavemanMode: "text",
  cavemanMethod: "nlp",
  cavemanTimeoutMs: 2500,
  cavemanMaxChars: 16000,
  cavemanDecompressHint: true,
};

// One-line reading aid derived from upstream prompts/decompression.txt. It is
// appended after a compressed prompt so the model expands the caveman text
// itself before answering; no extra LLM call is made.
const DECOMPRESS_HINT =
  "(The text above is caveman-compressed: short sentences, articles and connectives removed. Expand it to fluent English in your head before answering; keep every fact, constraint, negation and step.)";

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
    languageToolMcpUrl: String(
      raw["languageToolMcpUrl"] ??
        env["LIBRETRANSLATE_PLUGIN_LT_MCP_URL"] ??
        DEFAULTS.languageToolMcpUrl,
    ),
    correctEngine: String(
      raw["correctEngine"] ??
        env["LIBRETRANSLATE_PLUGIN_CORRECT_ENGINE"] ??
        DEFAULTS.correctEngine,
    ),
    correctLanguage: String(
      raw["correctLanguage"] ?? env["LIBRETRANSLATE_PLUGIN_LT_LANGUAGE"] ?? DEFAULTS.correctLanguage,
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
    cavemanEnabled: readFlag(raw["cavemanEnabled"], env["LIBRETRANSLATE_PLUGIN_CAVEMAN_ENABLED"]),
    cavemanMcpUrl: String(
      raw["cavemanMcpUrl"] ??
        env["LIBRETRANSLATE_PLUGIN_CAVEMAN_MCP_URL"] ??
        DEFAULTS.cavemanMcpUrl,
    ),
    cavemanPreset: String(
      raw["cavemanPreset"] ?? env["LIBRETRANSLATE_PLUGIN_CAVEMAN_PRESET"] ?? DEFAULTS.cavemanPreset,
    ),
    cavemanMode: String(
      raw["cavemanMode"] ?? env["LIBRETRANSLATE_PLUGIN_CAVEMAN_MODE"] ?? DEFAULTS.cavemanMode,
    ),
    cavemanMethod: String(
      raw["cavemanMethod"] ?? env["LIBRETRANSLATE_PLUGIN_CAVEMAN_METHOD"] ?? DEFAULTS.cavemanMethod,
    ),
    cavemanTimeoutMs: readPositiveInt(
      raw["cavemanTimeoutMs"] ?? env["LIBRETRANSLATE_PLUGIN_CAVEMAN_TIMEOUT_MS"],
      DEFAULTS.cavemanTimeoutMs,
    ),
    cavemanMaxChars: readPositiveInt(
      raw["cavemanMaxChars"] ?? env["LIBRETRANSLATE_PLUGIN_CAVEMAN_MAX_CHARS"],
      DEFAULTS.cavemanMaxChars,
    ),
    cavemanDecompressHint: readFlag(
      raw["cavemanDecompressHint"],
      env["LIBRETRANSLATE_PLUGIN_CAVEMAN_DECOMPRESS_HINT"] ?? (DEFAULTS.cavemanDecompressHint ? "1" : ""),
    ),
  };
}

function requestTimeout(config, limit = config.timeoutMs) {
  if (config.deadline === undefined) return limit;
  const remaining = config.deadline - Date.now();
  if (remaining <= 0) throw new Error("leg deadline exceeded; the remaining fragments stay as they are");
  return Math.min(limit, remaining);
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

function toLanguageToolMatches(matches) {
  return matches.map((match) => ({
    offset: match?.offset,
    length: match?.length,
    replacements: Array.isArray(match?.suggestions)
      ? match.suggestions.map((value) => ({ value }))
      : [],
    rule: {
      id: match?.ruleId,
      issueType:
        match?.category === "STYLE"
          ? "style"
          : match?.category === "SPELLING"
            ? "misspelling"
            : "uncategorized",
      category: { id: match?.category },
    },
  }));
}

export async function compressWithCaveman(text, language, config, fetchImpl) {
  const url = config.cavemanMcpUrl ?? DEFAULTS.cavemanMcpUrl;
  const payload = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "caveman_compress",
      arguments: {
        text,
        ...(language ? { language } : {}),
        preset: config.cavemanPreset ?? DEFAULTS.cavemanPreset,
        mode: config.cavemanMode ?? DEFAULTS.cavemanMode,
        method: config.cavemanMethod ?? DEFAULTS.cavemanMethod,
      },
    },
  };
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(requestTimeout(config, config.cavemanTimeoutMs ?? DEFAULTS.cavemanTimeoutMs)),
  });
  const bodyText = await response.text();
  if (!response.ok) {
    throw new Error(`${url} failed: HTTP ${response.status} - ${bodyText.slice(0, 200)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new Error(`${url} returned non-JSON: ${bodyText.slice(0, 200)}`);
  }
  if (parsed?.error) {
    throw new Error(`Caveman MCP error: ${parsed.error.message ?? JSON.stringify(parsed.error)}`);
  }
  const result = parsed?.result;
  if (result?.isError) {
    throw new Error(`Caveman MCP error: ${result.content?.[0]?.text ?? "tool error"}`);
  }
  const compressed = result?.content?.[0]?.text;
  if (typeof compressed !== "string") {
    throw new Error(`Caveman MCP returned no content[0].text: ${JSON.stringify(parsed).slice(0, 200)}`);
  }
  return compressed;
}

// Negations invert the meaning of a sentence and the caveman NLP/MLM
// algorithms drop them (upstream issue #11). Each negation word is swapped for
// a placeholder token before compression and restored afterwards, so the rest
// of the prose still compresses. If the compressor drops a placeholder, the
// segment is left untouched rather than risking an inverted meaning.
const NEGATION = /(?:\b(?:not|no|never|none|nobody|nothing|nowhere|neither|nor|without|cannot|ain['\u2019]t|can['\u2019]t|couldn['\u2019]t|didn['\u2019]t|doesn['\u2019]t|don['\u2019]t|hadn['\u2019]t|hasn['\u2019]t|haven['\u2019]t|isn['\u2019]t|mustn['\u2019]t|shan['\u2019]t|shouldn['\u2019]t|wasn['\u2019]t|weren['\u2019]t|won['\u2019]t|wouldn['\u2019]t|ne|pas|jamais|sans|aucun|aucune|personne|ni|rien|non)\b|n['\u2019]t?\b)/giu;

function negationPlaceholder(index) {
  let n = index;
  let letters = "";
  do {
    letters = String.fromCharCode(65 + (n % 26)) + letters;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return `ZQNEG${letters}ZQ`;
}

function maskNegations(text) {
  const originals = [];
  const masked = text.replace(NEGATION, (match) => {
    const placeholder = negationPlaceholder(originals.length);
    originals.push(match);
    return placeholder;
  });
  return { masked, originals };
}

/**
 * Compresses only the prose segments, splicing the compressed text back by
 * offset so fenced code, inline code, tables and indented blocks stay
 * byte-identical. Returns the input unchanged when the prose is too long to
 * fit beneath the Caveman input cap. Negation words are masked with a
 * placeholder and restored after compression; a segment whose placeholder
 * does not survive compression is left untouched.
 */
export async function compressSegments(text, language, config, fetchImpl) {
  const segments = splitSegments(text);
  if (segments.every((segment) => segment.kind !== "text")) return text;
  const max = config.cavemanMaxChars ?? DEFAULTS.cavemanMaxChars;
  const proseChars = segments
    .filter((segment) => segment.kind === "text")
    .reduce((total, segment) => total + segment.value.length, 0);
  if (proseChars > max) return text;
  const parts = [];
  for (const segment of segments) {
    if (segment.kind !== "text" || segment.value.trim().length === 0) {
      parts.push(segment.value);
      continue;
    }
    // Keep the surrounding whitespace (leading/trailing newlines) so the
    // protected blocks stay on their own lines.
    const lead = segment.value.match(/^\s*/u)[0];
    const trail = segment.value.match(/\s*$/u)[0];
    const body = segment.value.slice(lead.length, segment.value.length - trail.length);
    if (body.trim().length === 0) {
      parts.push(segment.value);
      continue;
    }
    const { masked, originals } = maskNegations(body);
    const compressed = await compressWithCaveman(masked, language, config, fetchImpl);
    const allPresent = originals.every((_, index) => compressed.includes(negationPlaceholder(index)));
    let restored = body;
    if (allPresent) {
      let candidate = compressed;
      for (let index = 0; index < originals.length; index += 1) {
        candidate = candidate.replace(negationPlaceholder(index), originals[index]);
      }
      if (!candidate.includes("ZQNEG")) restored = candidate;
    }
    parts.push(lead + restored + trail);
  }
  return parts.join("");
}

export async function correctWithLanguageToolMcpDetailed(
  text,
  config,
  fetchImpl,
  engine = config.correctEngine,
  language = config.correctLanguage,
) {
  const url = config.languageToolMcpUrl ?? DEFAULTS.languageToolMcpUrl;
  const payload = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "lt_check_text",
      arguments: {
        text,
        language: language ?? "auto",
        engine: engine ?? DEFAULTS.correctEngine,
      },
    },
  };
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(requestTimeout(config)),
  });
  const bodyText = await response.text();
  if (!response.ok) {
    throw new Error(`${url} failed: HTTP ${response.status} - ${bodyText.slice(0, 200)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new Error(`${url} returned non-JSON: ${bodyText.slice(0, 200)}`);
  }
  if (parsed?.error) {
    throw new Error(`LanguageTool MCP error: ${parsed.error.message ?? JSON.stringify(parsed.error)}`);
  }
  const result = parsed?.result;
  if (result?.isError) {
    throw new Error(
      `LanguageTool MCP error: ${result.content?.[0]?.text ?? "tool error"}`,
    );
  }
  const matches = result?.structuredContent?.matches;
  if (!Array.isArray(matches)) {
    throw new Error(
      `LanguageTool MCP returned no structuredContent.matches: ${JSON.stringify(parsed).slice(0, 200)}`,
    );
  }
  const rawLanguage =
    typeof result?.structuredContent?.detectedLanguageCode === "string"
      ? result.structuredContent.detectedLanguageCode
      : null;
  // Region tags (en-US) are reduced to the base code the translate endpoint knows.
  const detectedLanguage = rawLanguage ? rawLanguage.split(/[-_]/)[0].toLowerCase() : null;
  return {
    text: applyCorrections(text, toLanguageToolMatches(matches), config.disabledCategories),
    detectedLanguage,
  };
}

export async function correctWithLanguageToolMcp(
  text,
  config,
  fetchImpl,
  engine = config.correctEngine,
  language = config.correctLanguage,
) {
  const { text: corrected } = await correctWithLanguageToolMcpDetailed(
    text,
    config,
    fetchImpl,
    engine,
    language,
  );
  return corrected;
}

export async function correctText(text, config, fetchImpl) {
  return correctWithLanguageToolMcp(text, config, fetchImpl, config.correctEngine, config.correctLanguage);
}

export async function correctResponseText(text, config, fetchImpl) {
  return correctWithLanguageToolMcp(
    text,
    config,
    fetchImpl,
    config.responseCorrectEngine,
    config.responseCorrectLanguage,
  );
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

    if (!config.enabled && !config.responseEnabled) {
      console.error("[libretranslate-prompt] disabled (set options.enabled / options.responseEnabled)");
      return;
    }

    if (config.enabled) {
      console.error(
        `[libretranslate-prompt] prompt leg: ${config.url} -> ${config.target} ` +
          `(timeout ${config.timeoutMs} ms)` +
          (config.correctEnabled
            ? `, correct with ${config.languageToolMcpUrl} (${config.correctEngine}) first`
            : ""),
      );
      await ctx.session.hook("prompt", async (event) => {
        const started = Date.now();
        const deadline = started + config.timeoutMs;
        const correctDeadline = started + Math.floor(config.timeoutMs / 2);
        const original = event.prompt?.text;
        if (!isTranslatable(original)) return;
        if (await isChildSession(ctx, parents, event.sessionID)) return;
        try {
          let detectedSource = null;
          const translated = await refineSegments(original, {
            correct: config.correctEnabled
              ? async (segment) => {
                  const { text: corrected, detectedLanguage } = await correctWithLanguageToolMcpDetailed(
                    segment,
                    { ...config, deadline: correctDeadline },
                    fetchImpl,
                    config.correctEngine,
                    config.correctLanguage,
                  );
                  detectedSource = detectedLanguage ?? detectedSource;
                  return corrected;
                }
              : undefined,
            translate: (segment) => {
              const known = detectedSource && detectedSource !== config.target ? detectedSource : null;
              const source = (config.source ?? "auto") === "auto" && known ? known : config.source;
              const translationConfig = source && source !== (config.source ?? "auto")
                ? { ...config, source, deadline }
                : { ...config, deadline };
              return translateWithFallback(segment, translationConfig, fetchImpl, config.fallbackSource);
            },
            onError: (stage, error) => {
              const message = error instanceof Error ? error.message : String(error);
              console.error(`[libretranslate-prompt] ${stage} skipped, left untouched: ${message}`);
            },
          });
          if (translated.trim().length === 0 || translated === original) return;
          let finalText = translated;
          let compressed = false;
          if (config.cavemanEnabled) {
            // Compression runs on the post-translation text, so the target
            // language is the one Caveman must load a model for (Section 6:
            // "Caveman receives the target, not the source").
            const compressionLanguage = config.target ?? DEFAULTS.target;
            try {
              const candidate = await compressSegments(
                translated,
                compressionLanguage,
                { ...config, deadline },
                fetchImpl,
              );
              if (candidate !== translated) {
                finalText = candidate;
                compressed = true;
              }
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              console.error(`[libretranslate-prompt] compression skipped, left untouched: ${message}`);
            }
          }
          if (compressed && config.cavemanDecompressHint) {
            finalText = `${finalText}\n\n${DECOMPRESS_HINT}`;
          }
          event.prompt.text = finalText;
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
          (config.responseCorrectEnabled
            ? `, correct with ${config.languageToolMcpUrl} (${config.responseCorrectEngine}) first`
            : ""),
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
          let detectedSource = null;
          const translated = await refineSegments(text, {
            correct: config.responseCorrectEnabled
              ? async (segment) => {
                  const { text: corrected, detectedLanguage } =
                    await correctWithLanguageToolMcpDetailed(
                      segment,
                      { ...config, deadline: correctDeadline },
                      fetchImpl,
                      config.responseCorrectEngine,
                      config.responseCorrectLanguage,
                    );
                  detectedSource = detectedLanguage ?? detectedSource;
                  return corrected;
                }
              : undefined,
            translate: (segment) => {
              const known = detectedSource && detectedSource !== config.responseTarget ? detectedSource : null;
              const source =
                (config.responseSource ?? "auto") === "auto" && known ? known : config.responseSource;
              return translateWithFallback(
                segment,
                { ...config, source, target: config.responseTarget, deadline },
                fetchImpl,
                config.responseFallbackSource,
              );
            },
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

    return () => {};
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
