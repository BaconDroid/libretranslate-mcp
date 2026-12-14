import os

from flask import Flask, jsonify, request
from langdetect import LangDetectException, detect_langs

ENGINE = os.environ.get("ENGINE", "opus").strip().lower()

if ENGINE == "versor":
    from versormt import Translator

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
    _versor = Translator.from_pretrained("versorMT-EU10")

    def translate_one(q, src, tgt):
        return _versor.translate(q, src=src, tgt=tgt)

else:
    import torch
    from transformers import MarianMTModel, MarianTokenizer

    LANGS = {"en": "English", "fr": "French"}
    _models = {}
    for pair, model in (((("en", "fr")), "Helsinki-NLP/opus-mt-en-fr"), (("fr", "en"), "Helsinki-NLP/opus-mt-fr-en")):
        tok = MarianTokenizer.from_pretrained(model)
        mod = MarianMTModel.from_pretrained(model)
        _models[pair] = (tok, mod)

    def translate_one(q, src, tgt):
        tok, mod = _models[(src, tgt)]
        batch = tok([q], return_tensors="pt", padding=True, truncation=True)
        with torch.no_grad():
            generated = mod.generate(
                **batch,
                max_new_tokens=256,
                repetition_penalty=1.2,
                no_repeat_ngram_size=3,
            )
        return tok.decode(generated[0], skip_special_tokens=True)


app = Flask(__name__)


def detect_language(q):
    try:
        best = detect_langs(q)[0]
        return best.lang, int(round(best.prob * 100))
    except (LangDetectException, IndexError):
        return None, 0


def as_text(value):
    return value if isinstance(value, str) else ""


@app.route("/languages")
def languages():
    out = []
    for code, name in LANGS.items():
        out.append({"code": code, "name": name, "targets": [c for c in LANGS if c != code]})
    return jsonify(out)


@app.route("/detect", methods=["POST"])
def detect():
    body = request.get_json(silent=True) or {}
    raw = body.get("q")
    items = raw if isinstance(raw, list) else [raw]
    results = []
    for item in items:
        lang, conf = detect_language(as_text(item))
        if lang is not None:
            results.append({"language": lang, "confidence": conf})
    return jsonify(results)


@app.route("/translate", methods=["POST"])
def translate():
    body = request.get_json(silent=True) or {}
    q = as_text(body.get("q"))
    source = as_text(body.get("source")) or "auto"
    target = as_text(body.get("target"))

    if not target:
        return jsonify({"error": "Missing required field: target"}), 400
    if target not in LANGS:
        return jsonify({"error": f"Unsupported target language: {target}"}), 400
    if not q.strip():
        return jsonify({"translatedText": q}), 200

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

    result = translate_one(q, source, target)
    payload = {"translatedText": result, "source": source, "target": target, "format": "text"}
    if detected:
        payload["detectedLanguage"] = detected
    return jsonify(payload), 200


if __name__ == "__main__":
    import sys

    port = int(sys.argv[1]) if len(sys.argv) > 1 else 5001
    app.run(host=os.environ.get("BIND", "127.0.0.1"), port=port, threaded=True)
