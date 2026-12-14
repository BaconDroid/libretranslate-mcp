import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("ENGINE", "opus")

from mt_lt_shim import app

client = app.test_client()


def test_languages_lists_en_fr():
    response = client.get("/languages")
    assert response.status_code == 200
    assert {entry["code"] for entry in response.get_json()} == {"en", "fr"}


def test_missing_target_is_400():
    assert client.post("/translate", json={"q": "hello"}).status_code == 400


def test_unsupported_target_is_400():
    assert client.post("/translate", json={"q": "hello", "target": "de"}).status_code == 400


def test_array_q_is_400():
    assert client.post("/translate", json={"q": ["hello", "world"], "target": "fr"}).status_code == 400


def test_html_format_is_400():
    assert client.post("/translate", json={"q": "hello", "target": "fr", "format": "html"}).status_code == 400


def test_alternatives_is_400():
    assert client.post("/translate", json={"q": "hello", "target": "fr", "alternatives": 2}).status_code == 400


def test_empty_input_returns_empty():
    response = client.post("/translate", json={"q": "", "source": "en", "target": "fr"})
    assert response.status_code == 200
    assert response.get_json()["translatedText"] == ""


def test_oversized_input_is_413():
    response = client.post("/translate", json={"q": "a" * 4001, "source": "en", "target": "fr"})
    assert response.status_code == 413


def test_self_translation_returns_input():
    response = client.post("/translate", json={"q": "hello", "source": "en", "target": "en"})
    assert response.status_code == 200
    assert response.get_json()["translatedText"] == "hello"


def test_detect_keeps_positional_alignment():
    response = client.post("/detect", json={"q": ["hello", "12345"]})
    assert response.status_code == 200
    body = response.get_json()
    assert len(body) == 2
    assert "language" not in body[1]


def test_unknown_engine_fails_loudly():
    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    proc = subprocess.run(
        [sys.executable, "mt_lt_shim.py"], cwd=here, env={**os.environ, "ENGINE": "versr"}, capture_output=True
    )
    assert proc.returncode != 0
