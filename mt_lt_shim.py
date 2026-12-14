import os

from flask import Flask, jsonify, request
from langdetect import DetectorFactory, LangDetectException, detect_langs

DetectorFactory.seed = 0

ENGINE = os.environ.get("ENGINE", "opus").strip().lower()
if ENGINE not in ("opus", "versor"):
    raise SystemExit(f"Unknown ENGINE {ENGINE!r}: expected 'opus' or 'versor'")

if ENGINE == "opus":
    LANGS = {"en": "English", "fr": "French"}
else:
    LANGS = {
        "en": "English",
        "fr": "French",
        "de": "German",
        "es": "Spanish",
        "it": "Italian",
        "nl": "Dutch",
        "pl": "Polish",
        "pt": "Portuguese",
        "el": "Greek",
        "ro": "Romanian",
    }

MAX_CHARS = 4000

app = Flask(__name__)

_engine = None


def load_engine():
    global _engine
    if _engine is not None:
        return _engine
    if ENGINE == "versor":
        from versormt import Translator

        _engine = ("versor", Translator.from_pretrained("versorMT-EU10"))
    else:
        from transformers import MarianMTModel, MarianTokenizer

        pairs = {}
        for src, tgt, name in (
            ("en", "fr", "Helsinki-NLP/opus-mt-en-fr"),
            ("fr", "en", "Helsinki-NLP/opus-mt-fr-en"),
        ):
            pairs[(src, tgt)] = (
                MarianTokenizer.from_pretrained(name),
                MarianMTModel.from_pretrained(name),
            )
        _engine = ("opus", pairs)
    return _engine


def detect_language(q):
    try:
        best = detect_langs(q)[0]
        return best.lang, int(round(best.prob * 100))
    except (LangDetectException, IndexError):
        return None, 0


def as_text(value):
    return value if isinstance(value, str) else ""


def translate_text(q, source, target):
    kind, payload = load_engine()
    if kind == "versor":
        return payload.translate(q, src=source, tgt=target)

    import torch

    tok, mod = payload[(source, target)]
    window = tok.model_max_length
    if not isinstance(window, int) or window > 100000:
        window = 512
    batch = tok(q, truncation=False, return_tensors="pt", padding=True)
    input_len = int(batch["input_ids"].shape[1])
    if input_len > window - 16:
        raise ValueError(
            f"input is {input_len} tokens, beyond the {window - 16}-token window; segment it before calling this shim"
        )
    with torch.no_grad():
        generated = mod.generate(
            **batch,
            max_new_tokens=window,
            repetition_penalty=1.2,
            no_repeat_ngram_size=3,
        )
    return tok.decode(generated[0], skip_special_tokens=True)


@app.route("/languages")
def languages():
    return jsonify(
        [
            {"code": code, "name": name, "targets": [c for c in LANGS if c != code]}
            for code, name in LANGS.items()
        ]
    )


@app.route("/detect", methods=["POST"])
def detect():
    body = request.get_json(silent=True) or {}
    raw = body.get("q")
    items = raw if isinstance(raw, list) else [raw]
    results = []
    for item in items:
        lang, conf = detect_language(as_text(item))
        results.append({"language": lang, "confidence": conf} if lang is not None else {"confidence": 0})
    return jsonify(results)


@app.route("/translate", methods=["POST"])
def translate():
    body = request.get_json(silent=True) or {}
    raw = body.get("q")
    if not isinstance(raw, str):
        return jsonify({"error": "q must be a single string"}), 400
    q = raw
    source = as_text(body.get("source")) or "auto"
    target = as_text(body.get("target"))
    fmt = as_text(body.get("format")) or "text"
    alternatives = body.get("alternatives", 0)

    if not target:
        return jsonify({"error": "Missing required field: target"}), 400
    if target not in LANGS:
        return jsonify({"error": f"Unsupported target language: {target}"}), 400
    if fmt != "text":
        return jsonify({"error": "Only format=text is supported"}), 400
    if isinstance(alternatives, (int, float)) and alternatives > 0:
        return jsonify({"error": "alternatives are not supported"}), 400
    if not q.strip():
        return jsonify({"translatedText": q}), 200
    if len(q) > MAX_CHARS:
        return jsonify(
            {"error": f"input is {len(q)} characters, beyond the {MAX_CHARS}-character cap; segment it"}
        ), 413

    detected = None
    if source in ("", "auto"):
        lang, conf = detect_language(q)
        if lang is None:
            return jsonify({"error": "Unable to detect language of the input"}), 400
        detected = {"language": lang, "confidence": conf}
        source = lang

    if source not in LANGS:
        return jsonify({"error": f"Unsupported source language: {source}"}), 400
    if source == target:
        payload = {"translatedText": q}
        if detected:
            payload["detectedLanguage"] = detected
        return jsonify(payload), 200

    try:
        result = translate_text(q, source, target)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 413

    payload = {"translatedText": result, "source": source, "target": target, "format": "text"}
    if detected:
        payload["detectedLanguage"] = detected
    return jsonify(payload), 200


if __name__ == "__main__":
    import sys

    port = int(sys.argv[1]) if len(sys.argv) > 1 else 5001
    app.run(host=os.environ.get("BIND", "127.0.0.1"), port=port, threaded=True)
