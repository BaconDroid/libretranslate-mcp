# libretranslate-shim

An engine shim that serves the **LibreTranslate HTTP API** (`GET /languages`,
`POST /detect`, `POST /translate`) backed by a different MT engine. It is
drop-in for the subset documented below - `libretranslate-mcp` and the
orchestrator use only that subset; anything outside it is rejected loudly
rather than answered wrongly.

- **`ENGINE=opus`** (default): two `Helsinki-NLP/opus-mt` models (en<->fr),
  best chrF on the WMT14 benchmark, keeps identifiers and code bodies intact.
- **`ENGINE=versor`:** `versorMT-EU10` (45M params, 179 MB, 10 languages, 90
  direct directions), faster and much wider coverage, ~3 chrF behind on news
  text.

Model weights are downloaded at **runtime** into `HF_HOME` (never bundled), so
the licences stay clean.

## Run it

Engine only (two-container topology, needs a network shared with the MCP):

```bash
docker build -f Dockerfile.engine -t libretranslate-shim-engine .
docker run -d --name libretranslate --network mcp-net -p 5000:5000 \
  -e ENGINE=opus -e HF_HOME=/models \
  -m 3g --memory-reservation=1g \
  -v /mnt/cache/appdata/lt-shim/models:/models \
  libretranslate-shim-engine
```

One container (engine + `libretranslate-mcp`; **only 8787 is published**, the
engine listens on loopback inside):

```bash
docker build -t libretranslate-shim .
docker run -d --name libretranslate -p 8787:8787 \
  -e ENGINE=opus -e HF_HOME=/models \
  -m 3g --memory-reservation=1g \
  -v /mnt/cache/appdata/lt-shim/models:/models \
  libretranslate-shim
```

Point any client at `http://<host>:8787/mcp`. The raw engine API is reachable
inside the container only:

```bash
docker exec libretranslate python -c \
  "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:5000/languages').read()[:200])"
```

## Contract subset

Supported: single-string `q`, `format=text`, `target` required, `source` or
`auto`, no `alternatives`. Everything else fails with 400 so a caller never
receives a silently wrong answer:

- `q` that is not a string (arrays are not supported) -> 400.
- `format` other than `text` (including `html`) -> 400.
- `alternatives > 0` -> 400.
- Unsupported source/target language -> 400; undetectable `source=auto` -> 400.
- `POST /detect` keeps positional alignment: an item that cannot be
  detected returns `{"confidence": 0}` (no `language`), which
  `libretranslate-mcp` reports as unreadable instead of shifting the list.
- **Input size**: a 4000-character guard returns 413; Opus additionally
  rejects inputs beyond 496 tokens (the Marian 512-token window, minus
  specials) with 413 instead of truncating. Segmentation belongs to the caller
  - the plan's orchestrator splits prose into segments before calling.
- `Opus-MT` generation is repetition-penalised with `no_repeat_ngram_size=3`
  and `max_new_tokens` equal to the model window: unpenalised Marian loops on
  markdown tables (`Dénomination` x52 in 3.7 s; fixed: 0.3 s).

## Tests

```bash
python -m pip install pytest flask langdetect
python -m pytest tests -q
```

Engine loading is lazy, so the contract tests (400/413 paths, detect
alignment, self-translation) run without downloading any model.

## Licences

- Code here: MIT (see `LICENSE`).
- Opus-MT: CC-BY 4.0. versorMT: code Apache-2.0, weights under the Software
  Mansion AI Licence (free under $1M revenue) - both downloaded at runtime.

Benchmarks and the engine-selection rationale live in
[BaconDroid/unraid-stack](https://github.com/BaconDroid/unraid-stack)
(`docs/PROMPT-PIPELINE-PLAN.md`, Section 1).
