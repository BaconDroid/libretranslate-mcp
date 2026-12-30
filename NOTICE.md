# Attribution and third-party licences

This project is MIT-licensed (see `LICENSE`). The optional translation engines
described below are third-party models that are **not** bundled in this
repository; they are downloaded at runtime into the models volume. Their own
licences apply when you download or redistribute them.

## quickmt (default engine)

- Models: `quickmt/quickmt-en-fr` and `quickmt/quickmt-fr-en` on Hugging Face:
  <https://huggingface.co/quickmt/quickmt-en-fr>,
  <https://huggingface.co/quickmt/quickmt-fr-en>
- int8 CTranslate2 conversions used by the shim:
  `value-productions/quickmt-en-fr-int8` and
  `value-productions/quickmt-fr-en-int8`.
- Licence: **CC-BY-4.0** (<https://creativecommons.org/licenses/by/4.0/>).
  You must give appropriate credit, provide a link to the licence, and indicate
  if changes were made. The conversions are int8 re-exports of the quickmt
  models; no other changes were made by this project.
- Source and training information: <https://github.com/quickmt/quickmt> and the
  datasets listed in the model cards (`quickmt/quickmt-train.fr-en`,
  `quickmt/madlad400-en-backtranslated-fr`,
  `quickmt/newscrawl2024-en-backtranslated-fr`, `quickmt/canadian_hansard`).

## Helsinki-NLP Opus-MT (`ENGINE=opus`)

- Models: `Helsinki-NLP/opus-mt-en-fr` and `Helsinki-NLP/opus-mt-fr-en` on
  Hugging Face.
- Licence: **Apache-2.0**.
- The larger `Helsinki-NLP/opus-mt-tc-big-*` models are also Apache-2.0 /
  CC-BY-4.0 (dual).

## versorMT (`ENGINE=versor`)

- Model: `versorMT-EU10` via the `versormt` Python package.
- See the model card and package metadata for its licence before redistributing.

## LibreTranslate

- This server is an independent MCP wrapper around a LibreTranslate-compatible
  HTTP API; it does not include LibreTranslate's code or models. The name
  "LibreTranslate" refers to the upstream project
  <https://github.com/LibreTranslate/LibreTranslate> (AGPL-3.0).
