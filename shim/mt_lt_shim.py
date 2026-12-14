import os
import re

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

CHUNK_CHARS = 1500
SEPARATORS = (
    re.compile(r"\n\n"),
    re.compile(r"\n"),
    re.compile(r"[.!?…](?:\s+|$)"),
)

app = Flask(__name__)


def split_for_translation(text, limit=CHUNK_CHARS):
    """Split by separator priority - paragraph break, then line break, then
    sentence end - so a chunk boundary lands on the coarsest boundary available
    and only an oversized piece descends to the next level. Whitespace stays
    inside the pieces, so rejoining the chunks reproduces the input exactly."""
    return _split_at(text, 0, limit)


def _split_at(text, level, limit):
    if len(text) <= limit:
        return [text]
    if level == len(SEPARATORS):
        return _hard_split(text, limit)
    pieces = _keep_split(text, SEPARATORS[level])
    if len(pieces) <= 1:
        return _split_at(text, level + 1, limit)
    chunks = []
    current = ""
    for piece in pieces:
        if len(piece) > limit:
            if current:
                chunks.append(current)
                current = ""
            chunks.extend(_split_at(piece, level + 1, limit))
        elif len(current) + len(piece) <= limit:
            current += piece
        else:
            if current:
                chunks.append(current)
            current = piece
    if current:
        chunks.append(current)
    return chunks


def _keep_split(text, separator):
    pieces = []
    start = 0
    for match in separator.finditer(text):
        pieces.append(text[start:match.end()])
        start = match.end()
    if start < len(text):
        pieces.append(text[start:])
    return pieces


def _hard_split(text, limit):
    chunks = []
    rest = text
    while rest:
        if len(rest) <= limit:
            chunks.append(rest)
            break
        cut = rest.rfind(" ", 0, limit + 1)
        if cut <= 0:
            cut = limit
        chunks.append(rest[:cut])
        rest = rest[cut:]
    return chunks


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


def translate_long(q, source, target):
    chunks = split_for_translation(q)
    if len(chunks) == 1:
        return translate_text(q, source, target)
    out = []
    for chunk in chunks:
        lead = len(chunk) - len(chunk.lstrip())
        body = chunk[lead:].rstrip()
        trail = len(chunk) - lead - len(body)
        if body:
            out.append(chunk[:lead] + translate_text(body, source, target) + chunk[lead + len(body):])
        else:
            out.append(chunk)
    return "".join(out)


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
        return jsonify({"translatedText": q, "source": source, "target": target}), 200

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
        payload = {"translatedText": q, "source": source, "target": target}
        if detected:
            payload["detectedLanguage"] = detected
        return jsonify(payload), 200

    try:
        result = translate_long(q, source, target)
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
