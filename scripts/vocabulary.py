"""Words of your trade for the fast and max transcription tiers, from the JSON file named by B24_SPEECH_VOCABULARY_FILE.

{"hotwords": "names and terms Whisper should expect", "replacements": {"regular expression": "canonical spelling"}}

Both keys are optional. Replacements ignore letter case and run in file order. Without the variable nothing changes.
"""
import json, os, re


def load():
    """Return (hotwords or None, normalize function); raise ValueError on a file that cannot be used."""
    path = os.environ.get("B24_SPEECH_VOCABULARY_FILE", "").strip()
    if not path:
        return None, lambda text: text
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        hotwords = data.get("hotwords") or None
        replacements = data.get("replacements", {})
        if not all(isinstance(v, str) for v in [hotwords or "", *replacements.values()]):
            raise ValueError("hotwords and every replacement must be text")
        rules = [(re.compile(pattern, re.I), word) for pattern, word in replacements.items()]
    except (OSError, ValueError, AttributeError, re.error) as e:
        raise ValueError(f"B24_SPEECH_VOCABULARY_FILE='{path}' cannot be used: {e}") from e

    def normalize(text):
        for pattern, word in rules:
            text = pattern.sub(lambda _: word, text)  # a function, so that a backslash in the word stays as it is
        return text

    return hotwords, normalize
