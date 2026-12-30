import os
import re

from flask import Flask, jsonify, request
from langdetect import DetectorFactory, LangDetectException, detect_langs

DetectorFactory.seed = 0

ENGINE = os.environ.get("ENGINE", "quickmt").strip().lower()
if ENGINE not in ("opus", "versor", "quickmt"):
    raise SystemExit(f"Unknown ENGINE {ENGINE!r}: expected 'opus', 'versor' or 'quickmt'")

if ENGINE in ("opus", "quickmt"):
    LANGS = {"en": "English", "fr": "French"}
elif ENGINE == "versor":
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
    re.compile(r"[.!?\u2026](?:\s+|$)"),
    re.compile(r"[,;:\u2013\u2014](?:\s+|$)"),
)

app = Flask(__name__)


def split_for_translation(text, limit=CHUNK_CHARS):
    """Split by separator priority - paragraph, line, sentence, mid-sentence
    punctuation - so a chunk boundary lands on the coarsest boundary available
    and only an oversized unit descends to the next level. Paragraph breaks
    are honoured at every size: the engine flattens newlines inside a chunk,
    so each paragraph is its own chunk and translate_long keeps the trailing
    delimiter. When punctuation runs out, the text is bisected at the
    whitespace nearest the middle until every piece fits; a segment with no
    split point under the cap passes whole here and translate_long rejects it
    with 413 before the engine runs."""
    paragraphs = _keep_split(text, SEPARATORS[0])
    if len(paragraphs) > 1:
        return [chunk for paragraph in paragraphs for chunk in _split_paragraph(paragraph, limit)]
    return _split_paragraph(text, limit)


def _split_paragraph(paragraph, limit):
    if len(paragraph) <= limit:
        return [paragraph]
    lines = _keep_split(paragraph, SEPARATORS[1])
    if len(lines) > 1:
        return [chunk for line in lines for chunk in _split_line(line, limit)]
    return _split_line(paragraph, limit)


def _split_line(line, limit):
    if len(line) <= limit:
        return [line]
    sentences = _keep_split(line, SEPARATORS[2])
    if len(sentences) <= 1:
        return _split_mid(line, limit)
    return _pack(sentences, limit, _split_mid)


def _split_mid(text, limit):
    if len(text) <= limit:
        return [text]
    parts = _keep_split(text, SEPARATORS[3])
    if len(parts) <= 1:
        return _split_ws(text, limit)
    return _pack(parts, limit, _split_ws)


def _split_ws(text, limit):
    if len(text) <= limit:
        return [text]
    mid = len(text) // 2
    cut = None
    for index, char in enumerate(text):
        if char.isspace():
            candidate = index + 1
            if candidate >= len(text):
                continue
            if cut is None or abs(candidate - mid) < abs(cut - mid):
                cut = candidate
    if cut is None:
        return [text]
    return _split_ws(text[:cut], limit) + _split_ws(text[cut:], limit)


def _pack(units, limit, descend=None):
    chunks = []
    current = ""
    for unit in units:
        if len(unit) > limit:
            if current:
                chunks.append(current)
                current = ""
            chunks.extend(descend(unit, limit) if descend else [unit])
        elif len(current) + len(unit) <= limit:
            current += unit
        else:
            if current:
                chunks.append(current)
            current = unit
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



_engine = None


def load_engine():
    global _engine
    if _engine is not None:
        return _engine
    if ENGINE == "versor":
        from versormt import Translator

        _engine = ("versor", Translator.from_pretrained("versorMT-EU10"))
    elif ENGINE == "quickmt":
        from pathlib import Path

        import ctranslate2
        import sentencepiece as spm

        root = Path(os.environ.get("QUICKMT_DIR", "/models/quickmt"))
        pairs = {}
        for src, tgt, sub in (("en", "fr", "en_fr"), ("fr", "en", "fr_en")):
            base = root / sub
            pairs[(src, tgt)] = (
                spm.SentencePieceProcessor(model_file=str(base / "src.spm.model")),
                spm.SentencePieceProcessor(model_file=str(base / "tgt.spm.model")),
                ctranslate2.Translator(str(base), device="cpu", intra_threads=4),
            )
        _engine = ("quickmt", pairs)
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


def quickmt_pieces(q):
    """Split on sentence ends: the quickmt model drops trailing sentences when a
    single input holds several, so each sentence is translated on its own."""
    pieces = [piece for piece in re.split(r"(?<=[.!?\u2026])\s+", q.strip()) if piece.strip()]
    if len(pieces) <= 1:
        return [q]
    return pieces


def translate_text(q, source, target):
    kind, payload = load_engine()
    if kind == "versor":
        return payload.translate(q, src=source, tgt=target)  # type: ignore[union-attr]

    if kind == "quickmt":
        src_sp, tgt_sp, translator = payload[(source, target)]
        outputs = []
        for piece in quickmt_pieces(q):
            tokens = src_sp.encode(piece, out_type=str)
            result = translator.translate_batch([tokens], beam_size=4, max_batch_size=32)
            outputs.append(tgt_sp.decode(result[0].hypotheses[0]).strip())
        return " ".join(outputs)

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
    for chunk in chunks:
        if len(chunk) > CHUNK_CHARS:
            raise ValueError(
                f"a {len(chunk)}-character segment has no split point under the "
                f"{CHUNK_CHARS}-character cap; segment it before calling this shim"
            )
    return splice_chunks(chunks, lambda body: translate_text(body, source, target))


def splice_chunks(chunks, translate):
    """Re-attach each chunk's boundary whitespace around its translated body;
    a whitespace-only chunk is appended verbatim and never reaches the
    translator, so a body made only of newlines cannot lose them."""
    out = []
    for chunk in chunks:
        lead = len(chunk) - len(chunk.lstrip())
        body = chunk[lead:].rstrip()
        if body:
            out.append(chunk[:lead] + translate(body) + chunk[lead + len(body):])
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
    if not isinstance(raw, (str, list)):
        return jsonify({"error": "q must be a string or a list"}), 400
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
        if source != "auto" and source not in LANGS:
            return jsonify({"error": f"Unsupported source language: {source}"}), 400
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
