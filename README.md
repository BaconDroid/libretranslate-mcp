# libretranslate-shim

A drop-in engine shim for the **LibreTranslate HTTP API** (`GET /languages`,
`POST /detect`, `POST /translate`) backed by a different MT engine:

- **`ENGINE=opus`** (default): two `Helsinki-NLP/opus-mt` models (en<->fr),
  best chrF on the WMT14 benchmark, keeps identifiers and code bodies intact.
- **`ENGINE=versor`:** `versorMT-EU10` (45M params, 179 MB, 10 languages, 90
  direct directions), faster and much wider coverage, ~3 chrF behind on news
  text.

The point is the contract: any client that speaks the LibreTranslate API - the
`libretranslate-mcp` server, an orchestrator, curl - keeps working unchanged.
Model weights are downloaded at **runtime** into `HF_HOME` (never bundled), so
the licences stay clean.

## Run it

Engine only (two-container topology, needs a network shared with the MCP):

```bash
docker build -f Dockerfile.engine -t libretranslate-shim-engine .
docker run -d --name libretranslate --network mcp-net -p 5000:5000 \
  -e ENGINE=opus -e HF_HOME=/models \
  -v /mnt/cache/appdata/lt-shim/models:/models \
  libretranslate-shim-engine
```

One container (engine + `libretranslate-mcp`):

```bash
docker build -t libretranslate-shim .
docker run -d --name libretranslate -p 8787:8787 \
  -e ENGINE=opus -e HF_HOME=/models \
  -v /mnt/cache/appdata/lt-shim/models:/models \
  libretranslate-shim
```

Then point any LibreTranslate client at `http://<host>:8787/mcp` (the MCP is
included and talks to the engine over loopback) or `http://<host>:5000/translate`
for the raw API.

## Contract notes

- `POST /translate` accepts `q`, `source` (or `auto`), `target`; returns
  `translatedText` and `detectedLanguage` when `source` is auto.
- `POST /detect` returns an array of `{language, confidence}`.
- Unsupported languages and undetectable input fail loudly with HTTP 400.
- `Opus-MT` is repetition-penalised with a 256-token cap: unpenalised Marian
  loops on markdown tables (`Dénomination` x52 in 3.7 s; fixed: 0.3 s).

## Licences

- Code here: MIT (the shim is small and original).
- Opus-MT: CC-BY 4.0. versorMT: code Apache-2.0, weights under the Software
  Mansion AI Licence (free under $1M revenue) - both downloaded at runtime.

Benchmarks and the engine-selection rationale live in
[BaconDroid/unraid-stack](https://github.com/BaconDroid/unraid-stack)
(`docs/PROMPT-PIPELINE-PLAN.md`, Section 1).
