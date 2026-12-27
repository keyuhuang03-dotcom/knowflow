"""Real local OCR adapter for the explicit W3 PDF fallback path.

This module is loaded by the existing PDF prototype via --ocr-adapter. It
never publishes directly: every recognized page remains a human-review
candidate, and confidence/layout-sensitive mathematics still needs review.
No credentials or network services are used by this adapter.
"""
import csv
import io
import os
import re
import subprocess
from pathlib import Path

from PIL import Image


def recognize(image_path):
    """Return Tesseract word boxes grouped by line for one rendered page."""
    path = Path(image_path)
    with Image.open(path) as image:
        width, height = image.size
    binary = os.environ.get("W3_OCR_TESSERACT_BIN", "tesseract")
    language = os.environ.get("W3_OCR_LANG", "eng+chi_sim")
    environment = dict(os.environ, OMP_THREAD_LIMIT="1")
    languages = subprocess.run([binary, "--list-langs"], check=True, capture_output=True,
                               text=True, encoding="utf-8", timeout=5, env=environment)
    if not set(language.split("+")).issubset(set(languages.stdout.splitlines())):
        raise RuntimeError("Required Tesseract language data unavailable")
    command = [
        binary,
        str(path),
        "stdout",
        "-l",
        language,
        "--psm",
        os.environ.get("W3_OCR_PSM", "6"),
        "-c",
        "tessedit_create_tsv=1",
    ]
    completed = subprocess.run(
        command,
        check=False,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
        env=environment,
    )
    if completed.returncode != 0:
        raise RuntimeError("Tesseract OCR failed")
    reader = csv.DictReader(io.StringIO(completed.stdout), delimiter="\t")
    groups = {}
    for row in reader:
        text = (row.get("text") or "").strip()
        if row.get("level") != "5" or not text:
            continue
        try:
            confidence = float(row["conf"])
            left, top = int(row["left"]), int(row["top"])
            word_width, word_height = int(row["width"]), int(row["height"])
            key = tuple(int(row[field]) for field in ("block_num", "par_num", "line_num"))
        except (KeyError, TypeError, ValueError):
            continue
        if confidence < 0 or word_width < 1 or word_height < 1:
            continue
        # Reject coordinates outside the exact rendered input image.
        if left < 0 or top < 0 or left + word_width > width or top + word_height > height:
            continue
        groups.setdefault(key, []).append(
            {"text": text, "box": [left, top, left + word_width, top + word_height]}
        )
    lines = []
    for key in sorted(groups):
        words = sorted(groups[key], key=lambda word: (word["box"][0], word["box"][1]))
        text = " ".join(word["text"] for word in words)
        # Chinese segmentation often emits one Han character per TSV word.
        text = re.sub(r"(?<=[\u3400-\u9fff]) +(?=[\u3400-\u9fff])", "", text)
        lines.append({"text": text, "words": words})
    if not lines:
        raise ValueError("Empty OCR result")
    return {"width": width, "height": height, "lines": lines}
