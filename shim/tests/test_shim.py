import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("ENGINE", "opus")

import mt_lt_shim
from mt_lt_shim import app

client = app.test_client()


def test_languages_lists_en_fr():
    response = client.get("/languages")
    body = response.get_json()
    assert (
        response.status_code == 200
        and {entry["code"] for entry in body} == {"en", "fr"}
        and all(entry["targets"] for entry in body)
    ), f"HTTP {response.status_code}, codes {sorted(entry['code'] for entry in body)}, body {body}"


def test_missing_target_is_400():
    assert client.post("/translate", json={"q": "hello"}).status_code == 400, "missing target must be 400"


def test_unsupported_target_is_400():
    assert client.post("/translate", json={"q": "hello", "target": "de"}).status_code == 400, "unsupported target must be 400"


def test_array_q_is_400():
    assert client.post("/translate", json={"q": ["hello", "world"], "target": "fr"}).status_code == 400, "array q must be 400"


def test_html_format_is_400():
    assert client.post("/translate", json={"q": "hello", "target": "fr", "format": "html"}).status_code == 400, "html must be 400"


def test_alternatives_is_400():
    assert client.post("/translate", json={"q": "hello", "target": "fr", "alternatives": 2}).status_code == 400, "alternatives must be 400"


def test_empty_input_returns_empty():
    response = client.post("/translate", json={"q": "", "source": "en", "target": "fr"})
    body = response.get_json()
    assert (
        response.status_code == 200
        and body["translatedText"] == ""
        and body["source"] == "en"
        and body["target"] == "fr"
    ), f"HTTP {response.status_code}, body {body}"


def test_long_input_is_not_rejected_early():
    long_q = "word " * 900
    response = client.post("/translate", json={"q": long_q, "source": "en", "target": "en"})
    body = response.get_json()
    assert (
        response.status_code == 200
        and body["translatedText"] == long_q
    ), f"HTTP {response.status_code}, got {len(body.get('translatedText', ''))} chars back"


def test_split_reassembles_exactly():
    text = ("The house is very old. " * 100) + "Tail without a period"
    chunks = mt_lt_shim.split_for_translation(text)
    assert (
        "".join(chunks) == text
        and len(chunks) > 1
        and all(len(chunk) <= mt_lt_shim.CHUNK_CHARS for chunk in chunks)
    ), f"chunking must reassemble exactly and respect the limit, sizes {[len(c) for c in chunks]}"


def test_split_prefers_sentence_ends():
    text = ("Sentence one is here. " * 100) + "End"
    chunks = mt_lt_shim.split_for_translation(text)
    assert (
        len(chunks) > 1
        and all(chunk.rstrip()[-1] in ".!?..." for chunk in chunks[:-1])
    ), f"sentence-level chunks expected, sizes {[len(c) for c in chunks]}"


def test_split_keeps_paragraphs_whole():
    paragraph = ("A paragraph made of short lines. " * 3 + "\n") * 4 + "\n"
    text = paragraph * 6
    chunks = mt_lt_shim.split_for_translation(text)
    assert (
        "".join(chunks) == text
        and len(chunks) > 1
        and all(chunk.endswith("\n\n") for chunk in chunks[:-1])
    ), f"paragraphs must stay whole, sizes {[len(c) for c in chunks]}"


def test_split_descends_to_mid_sentence_punctuation():
    clause = "A clause with several words, another clause, and yet another one, "
    sentence = clause * 30 + "and it finally ends here."
    text = sentence + "\n" + sentence + "\n"
    chunks = mt_lt_shim.split_for_translation(text)
    assert (
        "".join(chunks) == text
        and len(chunks) >= 3
        and all(len(chunk) <= mt_lt_shim.CHUNK_CHARS for chunk in chunks)
        and all(chunk.rstrip()[-1] in ",;.!?\u2026" or chunk.endswith("\n") for chunk in chunks[:-1])
    ), f"oversized sentences must split on structural boundaries, sizes {[len(c) for c in chunks]}"


def test_split_mid_punctuation_beats_word_split():
    text = ("word, " * 700).rstrip()
    chunks = mt_lt_shim.split_for_translation(text)
    assert (
        "".join(chunks) == text
        and len(chunks) > 1
        and all(chunk.rstrip().endswith(",") for chunk in chunks[:-1])
    ), f"text above the limit must split on commas, sizes {[len(c) for c in chunks]}"


def test_split_never_cuts_a_word_in_half():
    text = "x" * 4000
    chunks = mt_lt_shim.split_for_translation(text)
    assert chunks == [text], "text with no punctuation at all must pass whole - never mid-word"


def test_split_bisects_unpunctuated_text_until_it_fits():
    line = "A very long line with no sentence ending and many words inside it " * 40
    text = line + "\n" + line + "\n"
    chunks = mt_lt_shim.split_for_translation(text)
    assert (
        "".join(chunks) == text
        and len(chunks) > 2
        and all(len(chunk) <= mt_lt_shim.CHUNK_CHARS for chunk in chunks)
        and all(chunk[-1].isspace() for chunk in chunks[:-1])
    ), f"whitespace bisection must run until every piece fits, sizes {[len(c) for c in chunks]}"


def test_split_honours_paragraph_breaks_even_when_short():
    text = "First paragraph is short.\n\nSecond paragraph is short.\n\nThird one too."
    chunks = mt_lt_shim.split_for_translation(text)
    assert (
        "".join(chunks) == text
        and len(chunks) == 3
        and chunks[0].endswith("\n\n")
        and chunks[1].endswith("\n\n")
    ), f"every paragraph must be its own chunk with the delimiter outside, chunks {chunks!r}"


def test_split_respects_line_breaks():
    text = "Line one of this paragraph goes here.\nLine two of it goes here.\n" * 40
    chunks = mt_lt_shim.split_for_translation(text)
    assert (
        "".join(chunks) == text
        and len(chunks) > 1
        and all(chunk.endswith("\n") for chunk in chunks[:-1])
    ), f"multi-line text must split on line breaks, sizes {[len(c) for c in chunks]}"


def test_split_respects_paragraph_breaks():
    paragraph = "".join(f"Sentence {i} of this paragraph goes here.\n" for i in range(5)) + "\n"
    text = paragraph * 8
    chunks = mt_lt_shim.split_for_translation(text)
    assert (
        "".join(chunks) == text
        and len(chunks) > 1
        and all(chunk.endswith("\n") for chunk in chunks[:-1])
    ), f"multi-paragraph text must split on structural boundaries, sizes {[len(c) for c in chunks]}"


def test_split_treats_any_whitespace_after_punctuation_as_a_boundary():
    text = "A clause with several words inside it.  \t" * 50
    chunks = mt_lt_shim.split_for_translation(text)
    assert (
        "".join(chunks) == text
        and len(chunks) > 1
        and all(chunk[-1].isspace() for chunk in chunks[:-1])
    ), f"any whitespace after punctuation must count as a boundary, sizes {[len(c) for c in chunks]}"


def test_split_treats_end_of_text_as_a_boundary():
    text = "A single sentence that runs on and on " * 40 + "and stops right here."
    chunks = mt_lt_shim.split_for_translation(text)
    assert (
        "".join(chunks) == text
        and len(chunks) > 1
        and chunks[-1].endswith(".")
    ), f"the final fragment must keep its ending, sizes {[len(c) for c in chunks]}"


def test_split_respects_limit_when_punctuation_exists():
    text = ("A sentence with plenty of punctuation, clauses, and lists; "
            "it keeps going, clause after clause, until it is long. " * 40)
    chunks = mt_lt_shim.split_for_translation(text)
    assert (
        "".join(chunks) == text
        and len(chunks) > 1
        and all(len(chunk) <= mt_lt_shim.CHUNK_CHARS for chunk in chunks)
    ), f"punctuated text above the limit must split within the limit, sizes {[len(c) for c in chunks]}"


def test_self_translation_returns_input():
    response = client.post("/translate", json={"q": "hello", "source": "en", "target": "en"})
    body = response.get_json()
    assert (
        response.status_code == 200
        and body["translatedText"] == "hello"
        and body["source"] == "en"
        and body["target"] == "en"
    ), f"HTTP {response.status_code}, body {body}"


def test_detect_keeps_positional_alignment():
    response = client.post("/detect", json={"q": ["hello", "12345"]})
    body = response.get_json()
    assert (
        response.status_code == 200
        and len(body) == 2
        and body[0].get("language") is not None
        and "language" not in body[1]
    ), f"HTTP {response.status_code}, body {body}"


def test_splice_preserves_boundary_whitespace_and_skips_empty_bodies():
    calls = []

    def record(body):
        calls.append(body)
        return f"<{body}>"

    out = mt_lt_shim.splice_chunks(["  hi  ", "\n\n", "yo"], record)
    assert (
        out == "  <hi>  \n\n<yo>"
        and calls == ["hi", "yo"]
    ), f"boundary whitespace must survive and empty bodies must skip the translator, out={out!r} calls={calls!r}"


def test_translate_long_passes_whitespace_only_input_through():
    out = mt_lt_shim.translate_long("\n\n\n", "en", "fr")
    assert (
        out == "\n\n\n"
        and mt_lt_shim._engine is None
    ), f"whitespace-only input must pass through with the engine untouched, out={out!r}"


def test_oversized_unsplittable_input_is_413():
    response = client.post("/translate", json={"q": "x" * 1600, "source": "en", "target": "fr"})
    body = response.get_json()
    assert (
        response.status_code == 413
        and "no split point" in body.get("error", "")
    ), f"HTTP {response.status_code}, body {body}"


def test_empty_input_with_bad_source_is_400():
    response = client.post("/translate", json={"q": "", "source": "xx", "target": "fr"})
    assert response.status_code == 400, "empty input must not bypass source validation"


def test_detect_requires_q():
    assert client.post("/detect", json={}).status_code == 400, "detect without q must be 400"


def test_unknown_engine_fails_loudly():
    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    proc = subprocess.run(
        [sys.executable, "mt_lt_shim.py"], cwd=here, env={**os.environ, "ENGINE": "versr"}, capture_output=True
    )
    assert proc.returncode != 0, "unknown ENGINE must exit non-zero"


def test_quickmt_engine_loads_its_own_tokenizers_and_translator(monkeypatch, tmp_path):
    import importlib
    import types

    class FakeTokenizer:
        def __init__(self, model_file):
            self.model_file = model_file

        def encode(self, text, out_type=str):
            return text.split()

        def decode(self, tokens):
            return " ".join(tokens)

    class FakeTranslator:
        def __init__(self, path, **kwargs):
            self.path = path
            self.kwargs = kwargs

        def translate_batch(self, batch, **kwargs):
            class Result:
                hypotheses = [list(batch[0])]

            return [Result()]

    for pair in ("en_fr", "fr_en"):
        (tmp_path / pair).mkdir()

    calls = {"spm": [], "ct2": []}

    def fake_spm(model_file):
        calls["spm"].append(model_file)
        return FakeTokenizer(model_file)

    def fake_ct2(path, **kwargs):
        calls["ct2"].append((path, kwargs))
        return FakeTranslator(path, **kwargs)

    sentencepiece = types.ModuleType("sentencepiece")
    sentencepiece.SentencePieceProcessor = fake_spm
    ctranslate2 = types.ModuleType("ctranslate2")
    ctranslate2.Translator = fake_ct2
    monkeypatch.setitem(sys.modules, "sentencepiece", sentencepiece)
    monkeypatch.setitem(sys.modules, "ctranslate2", ctranslate2)
    monkeypatch.setenv("ENGINE", "quickmt")
    monkeypatch.setenv("QUICKMT_DIR", str(tmp_path))
    try:
        importlib.reload(mt_lt_shim)
        kind, pairs = mt_lt_shim.load_engine()
        assert kind == "quickmt"
        assert set(pairs) == {("en", "fr"), ("fr", "en")}
        assert len(calls["ct2"]) == 2
        assert all(str(p).startswith(str(tmp_path)) for p in (c[0] for c in calls["ct2"]))
        assert all(str(f).startswith(str(tmp_path)) for f in calls["spm"])
        assert len(calls["spm"]) == 4
    finally:
        monkeypatch.setenv("ENGINE", "opus")
        importlib.reload(mt_lt_shim)


def test_quickmt_pieces_splits_sentences_and_keeps_single_sentence():
    assert mt_lt_shim.quickmt_pieces("Bonjour, comment vas-tu ? Je suis content de te voir.") == [
        "Bonjour, comment vas-tu ?",
        "Je suis content de te voir.",
    ]
    assert mt_lt_shim.quickmt_pieces("Bonjour le monde.") == ["Bonjour le monde."]
    assert mt_lt_shim.quickmt_pieces("A. B. C.") == ["A.", "B.", "C."]
