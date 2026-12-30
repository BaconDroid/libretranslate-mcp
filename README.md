# libretranslate-mcp

[![build](https://github.com/BaconDroid/libretranslate-mcp/actions/workflows/build.yml/badge.svg?branch=main)](https://github.com/BaconDroid/libretranslate-mcp/actions/workflows/build.yml)

A self-hosted **MCP server for translation**: one container (or one Node
process) that exposes a LibreTranslate-compatible HTTP API as three MCP tools -
`translate`, `detect`, `languages` - and ships an optional local engine shim so
no external translation service is needed. Default setup is **English <-> French**.

Who this is for:

- **MCP users / agent builders** who want an offline translation tool for
  prompts and replies, without sending text to a cloud API.
- **Unraid / Docker self-hosters** who want the combined image
  `ghcr.io/bacondroid/libretranslate-mcp:latest` behind a private network.
- **OpenCode users** who want the optional prompt plugin (LanguageTool
  correction + translation on the prompt leg, LanguageTool correction +
  translation on the reply leg; both fail-open and both optional).

What it is not: a general-purpose translation framework, a glossary / TM / doc
translator, or a wrapper around a cloud provider. It is a thin, honest wrapper
over a LibreTranslate-compatible REST API.

**Deployment:** the combined image `ghcr.io/bacondroid/libretranslate-mcp:latest`
runs this server together with an engine shim, so one container serves the whole
translation stage. The shim defaults to the **quickmt** en<->fr int8 CTranslate2
models (faster; see [Engine shim](#engine-shim-combined-image)); `ENGINE=opus`
selects the Helsinki-NLP Opus-MT models, `ENGINE=versor` the multilingual
versorMT-EU10 models. See [`shim/`](shim/) below.

---

## What is verified, and what is not

The badge above is the source of truth for the current CI state. This section
deliberately makes no claim about it, because such claims go stale on every
run. What follows are durable facts, none of which a CI run can change.

**Verified against pinned upstream source, and exercised end to end**

- The three response shapes this client parses were read directly out of
  LibreTranslate's own code at commit `4aca61bd` (release `v1.9.6`), and each
  one matches what the client expects:
  - `POST /translate` returns `{"translatedText": <string>}`, adding
    `detectedLanguage` as `{language, confidence}` only when `source` is
    `"auto"`, and `alternatives` — an array of **plain strings** — only when
    `alternatives > 0`. A second return in that route is a translation-cache
    hit serving the same shape, not a different one.
  - `GET /languages` returns `[{code, name, targets}]`.
  - `POST /detect` returns an array of `{language, confidence}`. The upstream
    `model2iso` helper preserves that dict and only lowercases the code.
  - Two details worth knowing: upstream filters the primary translation out of
    its own `alternatives` list, so fewer candidates can come back than were
    requested; and a **batch** `q` (an array) puts a *list* into
    `translatedText`. This client only ever sends a string, so it never reaches
    that branch.
- The HTTP transport was then **executed**, against a stub serving exactly those
  three shapes. Observed, not reasoned about:
  - `GET /health` → 200 with `authEnabled` reported truthfully;
    `POST /mcp` with no or a wrong token → 401; `GET /mcp` → 405; a body over
    `MAX_BODY_BYTES` → 413; an unknown path → 404.
  - The MCP handshake completes: `initialize` returns 200 with
    `protocolVersion 2025-06-18`, and `tools/list` on a **second** request
    returns all three tools with their schemas. That second request is the point:
    it is what a fresh server per request means in practice, and it is the
    defect `createServer()` exists to fix in the sibling repo.
  - `tools/call` on all three tools parses the contract correctly, including
    `detectedLanguage` appearing only for `source: "auto"` and the
    `requested`/`returned` accounting on `alternatives`.
  - The defensive paths fire as designed: `format: "html"` with
    `alternatives > 0` is refused before any network call, a non-2xx response
    reports the status, the upstream body and the endpoint, and a 200 whose
    shape is unrecognised fails loudly with the received payload quoted rather
    than returning `undefined`.

Two limits on that evidence, both real:

- **The upstream was a stub, not LibreTranslate.** It reproduced the contract
  confirmed in the pinned source, so it validates the client's parsing and its
  error handling, not LibreTranslate itself. The real round trip is still
  unobserved. The contract is anchored to a named commit, so if upstream changes
  it the claim is falsifiable rather than stale by assertion.
- **It first ran under Bun 1.4.2, not Node.** That run was made before the
  server had ever been executed at all, and Bun implements `node:http`,
  `node:crypto` and `fetch`, so it was meaningful — but the shipped image is
  `node:22-alpine`, and no request had been served by Node at the time.

Both runtime gaps are now closed. Two smoke tests run on Node in CI on every
push, both against `dist/index.js` — what the container actually executes — and
both against the same stub. No new dependency: `node:assert` and an exit code.

- `npm run test:smoke` — 15 assertions on the HTTP transport: the status paths,
  the MCP handshake, `tools/list` on a second request, `tools/call` on all three
  tools, and the defensive paths.
- `npm run test:smoke:stdio` — 7 assertions on the stdio transport, spoken as
  newline-delimited JSON-RPC over stdin/stdout. It also asserts the invariant
  that only makes stdio safe: a populated stdout carries JSON-RPC and nothing
  else, while the startup banner goes to stderr. That check runs last on
  purpose — before any traffic an empty stdout is correct, not a fault.

The step results are visible in the workflow; the log bodies are not readable
without repository admin access, so the passes are confirmed at step level
rather than by quoting the lines the tests printed. Both suites were also
verified to *fail* when an assertion is deliberately broken, which is the only
reason a green run means anything.

**What is still unverified: LibreTranslate itself.** The upstream in all of the
above is a stub reproducing the contract read from the pinned source. It
validates this client's parsing, its error handling and its framing, not the
real service. The contract is anchored to a named commit, so if upstream changes
it the claim is falsifiable rather than stale by assertion.

**Dependency surface**

- `package-lock.json` is committed and CI installs with `npm ci`, so the
  dependency tree is pinned and reproducible. Bumping the SDK or `zod` is now a
  deliberate, reviewable change to the lockfile rather than something that
  happens silently on the next run.
- The pinned versions were resolved once and never re-checked against the SDK's
  published type definitions by hand. The `McpServer` / `registerTool` /
  `StreamableHTTPServerTransport` calls follow the SDK's documented usage; a
  real signature mismatch would surface as a typecheck failure, not a silent
  breakage.

**Published image**

- `ghcr.io/bacondroid/libretranslate-mcp:latest` is built by the `publish`
  workflow on pushes to `main` (see `.github/workflows/build.yml`). Pull it
  anonymously; no credentials are needed.

To reproduce the CI checks locally on a machine with Node 20+:

```sh
npm ci
npm run typecheck
npm run build
```


---

## Requirements

- Node.js >= 20 (native `fetch`, `AbortSignal.timeout`, `timingSafeEqual` from
  `node:crypto`)
- A reachable LibreTranslate instance
- A LibreTranslate instance that has the language pairs you intend to use
  loaded — see "Which languages are available" below

## Install and build

```sh
npm install
npm run build          # tsc -p tsconfig.json
```

## Run

```sh
# stdio (default) — for local MCP clients that spawn the server
node dist/index.js

# http — for a container
TRANSPORT=http PORT=8787 AUTH_TOKEN=$(openssl rand -hex 32) node dist/index.js
```

## Environment variables

| Variable | Default | Applies to | Meaning |
|---|---|---|---|
| `TRANSPORT` | `stdio` | both | `stdio` or `http`. |
| `LIBRETRANSLATE_URL` | `http://localhost:5000` | both | Base URL of LibreTranslate. No trailing slash. |
| `LIBRETRANSLATE_TIMEOUT_MS` | `60000` | both | Per-request timeout, via `AbortSignal.timeout`. |
| `PORT` | `8787` | http | Listen port. |
| `AUTH_TOKEN` | *(empty)* | http | Bearer token required on `POST /mcp`. **Empty means no authentication** — a warning is printed to stderr. |
| `MAX_BODY_BYTES` | `1048576` | http | Request body cap; enforced while reading, `413` on exceed. |
| `LOG_LEVEL` | `info` | both | `debug` / `info` / `warn` / `error`. |

All logs go to **stderr**, always. stdout carries the stdio JSON-RPC framing and
any stray write there corrupts the protocol.

## HTTP endpoints

| Route | Auth | Notes |
|---|---|---|
| `GET /health` | none | Liveness. Never contacts LibreTranslate, so a slow upstream does not make the container look dead. |
| `POST /mcp` | bearer, when `AUTH_TOKEN` is set | Stateless Streamable HTTP. `GET`/`DELETE` on this path return `405`. |
| `POST /translate` | bearer, when `AUTH_TOKEN` is set | Plain JSON: `{q, source?, target, format?}` -> `{translatedText, detectedLanguage?}`. Same upstream contract as the tool, for callers that do not speak MCP (the prompt plugin). Upstream failures answer `502`. |
| `POST /detect` | bearer, when `AUTH_TOKEN` is set | Plain JSON: `{q}` (string or array) -> `{detections, unreadable}`. |

`/health` is unauthenticated by design: a liveness probe that fails without a
token is a liveness probe nobody runs. It exposes no secrets — service name,
version, transport mode, whether auth is on, the upstream URL, and the body cap.

Clients of `POST /mcp` must send `Accept: application/json, text/event-stream`,
which is what the MCP Streamable HTTP transport specifies. That is why
`curl` alone is a poor smoke test; use the MCP inspector or the
`initialize` / `tools/list` / `tools/call` sequence shown in `scripts/smoke.mjs`.

## Tools

### `translate`

| Input | Type | Default | Notes |
|---|---|---|---|
| `q` | string | — | required, non-empty |
| `source` | string | `"auto"` | `"auto"` asks LibreTranslate to detect |
| `target` | string | — | required |
| `format` | `"text"` \| `"html"` | `"text"` | |
| `alternatives` | integer 0–10 | `0` | rejected with `format: "html"` |

Returns `translatedText`, plus `detectedLanguage` when the upstream response
carries one. With `alternatives > 0`, the candidates are included when the
response has them; when the field is absent, the result says so explicitly
instead of returning an empty list that looks like "no alternatives existed".

`format: "html"` with `alternatives > 0` is refused **before** any network
call: LibreTranslate does not return alternatives for HTML input, and sending
it produces a confusing upstream error instead of a clear one.

### `detect`

| Input | Type | Notes |
|---|---|---|
| `q` | string or string[] (1–20) | one detection per input, in order |

### `languages`

No input. Lists what *this instance* can do: `code`, `name`, and `targets` per
language. Use it to pick valid `source`/`target` values — a language absent
here cannot be used.

## Engine shim (combined image)

The container image builds this server **and** an engine behind it, so the
combined deployment needs no separate LibreTranslate container:

| | |
|---|---|
| code | `shim/mt_lt_shim.py` - Flask serving `GET /languages`, `POST /detect`, `POST /translate` |
| engines | `ENGINE=quickmt` (default): int8 CTranslate2 quickmt en<->fr models, read from `QUICKMT_DIR` (default `/models/quickmt`). `ENGINE=opus`: two Helsinki-NLP Opus-MT models, en<->fr. `ENGINE=versor`: versorMT-EU10, 10 languages, 90 direct directions |
| weights | downloaded at **runtime** into `HF_HOME`, never bundled (keeps the licences clean) |
| contract | single-string `q`, `format=text`, no `alternatives` - anything else is 400, never a silently wrong answer |
| long input | batched by separator priority: every paragraph is its own chunk (the engine does not reproduce interior newlines - measured on Opus-MT: `A\nB` comes back joined), oversized paragraphs descend to lines - each line its own chunk, so line breaks survive - then sentences and mid-sentence punctuation (`, ; : – —`) are packed to ~1500 chars within a line; when punctuation runs out, bisected at the whitespace nearest the middle until every piece fits (never mid-word); a segment with no split point under the cap returns 413 before the engine runs; chunks are rejoined byte-exactly with their boundary whitespace |
| tests | `shim/tests/` - `python -m pytest shim/tests -q`, needs only flask + langdetect (engine loading is lazy, no model download) |

The engine listens on loopback `5000` inside the container; only the MCP port
`8787` is published. Engine selection is `ENGINE=quickmt|opus|versor`; the
default is `quickmt`. Quickmt input is split on sentence boundaries before
translation because the raw model truncates multi-sentence input; sentences are
therefore translated one at a time without shared context. Models are never
bundled in the image - they are downloaded/mounted into the models volume, so
their licences stay with the user (see [`NOTICE.md`](NOTICE.md)).

## Which languages are available

This client does not know. LibreTranslate only loads the language models the
deployment asks for (`LT_LOAD_ONLY` on the official container). A `target`
value that is not loaded produces an upstream `400`, which is surfaced verbatim
in the tool error. Call `languages` to see reality.

## Design notes

- **Defensive response parsing.** `/translate` accepts either a bare JSON
  string or an object with a `translatedText` string. Anything else throws an
  `Error` containing the received shape (JSON-stringified, truncated to ~300
  chars) and the endpoint, so a payload change is diagnosable from the log
  instead of surfacing as a silent `undefined`. The same posture applies to
  `/detect` (array or single object) and `/languages` (array of objects).
- **Non-2xx responses** always carry the status, the endpoint, and the upstream
  `{"error": "..."}` body when there is one.
- **`createServer()` is a factory, not a singleton.** Registering tools on a
  module-level server instance makes it impossible to build a second one in the
  same process, which the stateless HTTP transport needs (one transport + one
  server per request). See `src/server.ts`.
- **Body cap before buffering.** The `Content-Length` header is checked up
  front, and the running total is checked on every chunk; on exceed the
  response is `413` and the request stream is destroyed. The body is never
  accumulated in full and measured afterwards.
- **Token comparison is constant-time.** `crypto.timingSafeEqual`, with a
  length check first because that function throws on unequal buffer lengths.

## Prompt plugin (optional)

`plugin/server.js` is an OpenCode plugin with **two independently switchable
legs**: `enabled` optionally corrects and then translates the user's text at
admission (`correctEnabled` adds a correction pass through the LanguageTool MCP
`lt_check_text` tool), `responseEnabled` rewrites the assistant's reply in the
provider stream (corrected through the same MCP tool). All are off by default.
The prompt leg defaults to the `grammaria` engine and the response leg to
`harper` (English), both served by the LanguageTool MCP container.

Every option also reads an environment variable, so a deployment that cannot
edit the plugin block can still configure it.

| Option | Env | Default | Notes |
|---|---|---|---|
| `enabled` | `LIBRETRANSLATE_PLUGIN_ENABLED` | `false` | prompt leg |
| `url` | `LIBRETRANSLATE_PLUGIN_URL` | `http://127.0.0.1:8787` | this server's plain-JSON face |
| `target` | `LIBRETRANSLATE_PLUGIN_TARGET` | `en` | |
| `timeoutMs` | `LIBRETRANSLATE_PLUGIN_TIMEOUT_MS` | `5000` | budget for a whole leg, not per request; correction gets at most half |
| `correctEnabled` | `LIBRETRANSLATE_PLUGIN_CORRECT_ENABLED` | `false` | correction pass before translation, prompt leg only |
| `languageToolMcpUrl` | `LIBRETRANSLATE_PLUGIN_LT_MCP_URL` | `http://127.0.0.1:3456/mcp` | LanguageTool MCP Streamable HTTP endpoint |
| `correctEngine` | `LIBRETRANSLATE_PLUGIN_CORRECT_ENGINE` | `grammaria` | engine passed to `lt_check_text` on the prompt leg (`grammaria`, `languagetool`, `harper`) |
| `correctLanguage` | `LIBRETRANSLATE_PLUGIN_LT_LANGUAGE` | `auto` | `language` argument for the prompt correction |
| `disabledCategories` | `LIBRETRANSLATE_PLUGIN_LT_DISABLED_CATEGORIES` | `["MISC"]` | MCP match categories to skip (e.g. `STYLE`, `TYPOGRAPHY`); array or comma-separated string. NBSP rules are already off by default inside the MCP engines |
| `responseCorrectEnabled` | `LIBRETRANSLATE_PLUGIN_RESPONSE_CORRECT_ENABLED` | `false` | correction pass on the reply before response translation |
| `responseCorrectEngine` | `LIBRETRANSLATE_PLUGIN_RESPONSE_CORRECT_ENGINE` | `harper` | engine passed to `lt_check_text` on the response leg |
| `responseCorrectLanguage` | `LIBRETRANSLATE_PLUGIN_RESPONSE_LT_LANGUAGE` | `auto` | `language`/dialect argument for the response correction (the deployment sets `en-US`) |
| `responseEnabled` | `LIBRETRANSLATE_PLUGIN_RESPONSE_ENABLED` | `false` | assistant leg, independent of `enabled` |
| `responseTarget` | `LIBRETRANSLATE_PLUGIN_RESPONSE_TARGET` | `fr` | language the reply is translated into |
| `source` | `LIBRETRANSLATE_PLUGIN_SOURCE` | `auto` | prompt-leg source; anything but `auto` skips detection |
| `responseSource` | `LIBRETRANSLATE_PLUGIN_RESPONSE_SOURCE` | `auto` | response-leg source |
| `fallbackSource` | `LIBRETRANSLATE_PLUGIN_FALLBACK_SOURCE` | *(unset)* | source used for one retry on the prompt leg |
| `responseFallbackSource` | `LIBRETRANSLATE_PLUGIN_RESPONSE_FALLBACK_SOURCE` | *(unset)* | same, response leg |
| `cavemanEnabled` | `LIBRETRANSLATE_PLUGIN_CAVEMAN_ENABLED` | `false` | compression pass after translation, prompt leg only |
| `cavemanMcpUrl` | `LIBRETRANSLATE_PLUGIN_CAVEMAN_MCP_URL` | `http://127.0.0.1:3001/mcp` | Caveman MCP endpoint (`POST /mcp`, stateless) |
| `cavemanPreset` | `LIBRETRANSLATE_PLUGIN_CAVEMAN_PRESET` | `lite` | `lite` / `full` / `ultra` |
| `cavemanMode` | `LIBRETRANSLATE_PLUGIN_CAVEMAN_MODE` | `text` | `sentence` / `text` (`text` treats the prose as one token stream; works with `nlp` and `mlm`) |
| `cavemanMethod` | `LIBRETRANSLATE_PLUGIN_CAVEMAN_METHOD` | `nlp` | `nlp` (~100 ms) or `mlm` (~10 s/100 words); `nlp` fits the leg budget |
| `cavemanTimeoutMs` | `LIBRETRANSLATE_PLUGIN_CAVEMAN_TIMEOUT_MS` | `2500` | per-call cap, further bounded by the remaining leg budget |
| `cavemanMaxChars` | `LIBRETRANSLATE_PLUGIN_CAVEMAN_MAX_CHARS` | `16000` | prose longer than this skips compression (the stage is left untouched) |
| `cavemanDecompressHint` | `LIBRETRANSLATE_PLUGIN_CAVEMAN_DECOMPRESS_HINT` | `true` | after a compressed prompt, append a one-line reading hint (from upstream `prompts/decompression.txt`) so the model expands the caveman text itself; no extra call |

Forcing a source trades a ~10 ms detection for a wrong-language risk. Measured on
the response leg: French text sent with `source: "en"` came back **reworded**
(`traduit uniquement` -> `traite uniquement`) after 389 ms, while `auto` returned
it byte-identical in 6 ms. Leave both at `auto` unless the traffic really is
single-language.

The correction pass runs on the same prose segments as translation and applies
only unambiguous suggestions: a non-style rule with one replacement, or a
case-preserving diacritic fix (`ca` -> `ça`). Unknown-word guesses are skipped
because `FR_SPELLING_RULE` offers dictionary replacements for names and slang
(`Flaresolverr`, `leak`), and multi-choice grammar matches are skipped because
the first suggestion can be wrong (`les chien` -> `le chien` before `les
chiens`). `disabledCategories` drops whole match categories before any match is
applied; NBSP rules (`FRENCH_WHITESPACE`) are already off by default inside the
LanguageTool/Grammaria engines. Both legs correct through the LanguageTool MCP
`lt_check_text` tool: the prompt leg uses `correctEngine` + `correctLanguage`
(default `grammaria` + `auto`, which Grammaria resolves to `fr`), the reply leg
uses `responseCorrectEngine` + `responseCorrectLanguage` (default `harper` +
`auto`, the deployment sets `en-US`). A correction failure is logged, skipped,
and translation still runs on the original fragment; a translation failure
discards the correction and keeps the original fragment.

Compression runs **after** translation on the prompt leg, so the language
passed to `caveman_compress` is the translation target (`en` for a French
prompt), not the detected source. Only the prose segments cross Caveman: fenced
code, inline code, tables and indented blocks are spliced back byte-identical by
offset, exactly like the translation stage. Negation words (English or French:
`not`, `never`, `don't`, `ne`, `pas`, `jamais`, `sans`, ...) are swapped for a
placeholder token before compression and restored afterwards, because the
Caveman NLP/MLM algorithms drop them and invert the meaning (upstream issue
#11); the rest of the segment still compresses. If the placeholder does not
survive compression, the segment is left untouched. When the prompt changed,
`cavemanDecompressHint` appends a short reading aid telling the model the text
is caveman-compressed and to expand it mentally before answering; it makes no
extra LLM call. A Caveman error, timeout, JSON-RPC error or prose above
`cavemanMaxChars` is logged (`compression skipped, left untouched`) and leaves
the translated text as it is. The response leg never compresses.

Fail-open: any error, or an exhausted leg budget, leaves the text byte-identical;
a fragment that fails keeps its own text while the others still translate. Slash
commands, bare URLs and letter-free text are skipped. A retry only happens when
`fallbackSource` is set, because forcing a wrong source rewords correct text
instead of failing.

```jsonc
{ "plugins": [{ "package": "/path/to/libretranslate-mcp/plugin", "options": {
  "enabled": true, "correctEnabled": true, "correctEngine": "grammaria",
  "languageToolMcpUrl": "http://192.168.1.69:3456/mcp",
  "disabledCategories": ["MISC"],
  "responseEnabled": true, "responseTarget": "fr",
  "responseCorrectEnabled": true, "responseCorrectEngine": "harper",
  "responseCorrectLanguage": "en-US",
  "cavemanEnabled": true, "cavemanMcpUrl": "http://192.168.1.69:3001/mcp",
  "cavemanPreset": "lite", "cavemanMethod": "nlp"
} }] }
```

### What each leg is allowed to touch

| Surface | Prompt leg | Response leg |
|---|---|---|
| The user's messages | corrected (Grammaria via LanguageTool MCP), then translated | - |
| The assistant's replies | - | corrected (Harper via LanguageTool MCP), then translated |
| Tool-call deltas (the assistant's commands) | n/a | **never touched** |
| Reasoning / thinking deltas | n/a | **never touched** |
| Fenced code, inline code, table rows | **never sent** | **never sent** |
| Compression (Caveman, prompt leg) | compressed after translation, prose only | **never sent** |
| Subagent sessions (prompt and reply) | **skipped** | **skipped** |
| Tool results (subagent output, file reads) | n/a | n/a |
| Title, compaction, `generate` requests | — | **skipped** |

Code protection is shared (`segments.js`): both legs split the text and send only
prose to the engine. Protected: fenced blocks (including a fence inside a fence,
and an unclosed fence to end of text), inline code, GFM table rows with or without
outer pipes, and 4-column-indented blocks that follow a blank line. Measured, the
engine rewrites fences, collapses tables and word-translates identifiers, so none
of those may cross it.

Not protected, and not claimed: a bare identifier inside prose, `file/path`-style
tokens, URLs inside a sentence, and raw HTML blocks. The orchestrator's segmenter
is responsible for those (PIPELINE-PLAN Section 6); the plugin only guarantees
the code shapes above.

Tool results and reasoning are absent from both legs by construction: they are
neither a prompt nor assistant text.

The response leg reads the provider stream (`http.response`), so **the reply no
longer streams token by token**: the whole body is buffered, translated and
re-emitted once. It short-circuits when the detected language already matches
`responseTarget`, which is the normal case for a French reply.

Provider support is OpenAI-shaped SSE (`choices[0].delta.content`). Anything
else - a non-SSE body, a missing `content`, an unknown shape - passes through
byte-identical, and so does the whole stream if a call fails.

A fragment the engine refuses (it answers `400` when the language cannot be
detected) is kept verbatim and the remaining fragments are still translated: one
bad fragment must not cancel the reply. Observed live before this rule existed -
a single `400` left a whole reply untranslated.

Fragment-level fallback: when a translation call fails and no source was forced,
it is retried once with the leg's configured fallback source (`fallbackSource` on
the prompt leg, `responseFallbackSource` on the reply leg; unset means no retry).
Separately, when correction runs and returns LanguageTool's detected language
(its `detectedLanguageCode`, reduced to the base code: `en-US` -> `en`), that
language is passed to `/translate` as the source instead of `auto`, so langdetect
in the shim is not asked twice for the same segment and short lines it
misclassifies keep the correction engine's verdict.

Known limits: markdown indented code is recognised only when a blank line
precedes the block (the markdown rule); the SSE rewrite assumes the OpenAI shape
and passes anything else through.

The plugin is verified by `npm run test:plugin` (61 cases: SSE rewriting with tool
calls intact, code/table/indented-block protection, subagent exclusion, detect
short-circuit, forced source, per-fragment fail-open, the retry path and the
LanguageTool correction pass).

## Project layout

```
src/
  index.ts                     entry point, TRANSPORT switch, HTTP transport
                               (auth, body cap, per-request transport)
  server.ts                    createServer() factory
  constants.ts                 shared constants
  types.ts                     shared types
  services/
    libretranslate.ts          HTTP client + defensive response parsing
  tools/
    translate.ts               registerTranslateTools
    detect.ts                  registerDetectTools
    languages.ts               registerLanguagesTools
shim/
  mt_lt_shim.py                LibreTranslate-API engine shim (quickmt / Opus-MT / versorMT)
  entrypoint-combined.sh       runs the engine and this server in one container
  requirements.txt             pinned engine dependencies
  tests/test_shim.py           contract tests (no model download)
  Dockerfile.engine            engine-only image for the split topology
plugin/
  server.js                    OpenCode plugin, both legs (fail-open)
  sse.js                       provider-SSE rewrite: text only, tool calls intact
  segments.js                  code spans protected from the engine
  *.test.mjs                   node --test suites (63 cases)
tsconfig.json
Dockerfile                     combined image: MCP + engine shim
entrypoint-mcp.sh              standalone-MCP container entrypoint (split topology)
.env.example
.github/workflows/build.yml
```

## License

MIT. Optional translation engines are third-party models downloaded at runtime;
their attribution and licences (quickmt CC-BY-4.0, Opus-MT Apache-2.0,
versorMT) are listed in [`NOTICE.md`](NOTICE.md).
