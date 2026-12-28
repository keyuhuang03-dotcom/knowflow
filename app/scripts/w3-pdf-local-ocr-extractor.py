"""Repository-owned mixed PDF extraction; local Tesseract, no network.

Only pages with unambiguous native text bypass OCR. The result is an
unreviewed candidate, not a high-fidelity mathematical transcription.
"""
import argparse
import importlib.util
import json
from pathlib import Path

import fitz


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def extract(source, output, adapter_path):
    native = load_module("w3_native", Path(__file__).with_name("w3-pdf-native-extractor.py"))
    adapter = load_module("w3_ocr", adapter_path)
    with fitz.open(source) as doc:
        if not doc.is_pdf or doc.needs_pass or not 1 <= len(doc) <= 100:
            raise ValueError("unsupported PDF")
        output.mkdir(mode=0o700)
        pages, result_pages = [], []
        for number, page in enumerate(doc, 1):
            # High enough resolution for print OCR, bounded on oversized pages.
            scale = min(3, 2400 / max(page.rect.width, page.rect.height))
            name = f"page-{number}.png"
            rendered = output / name
            page.get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=False).save(rendered)
            lines = native.native_lines(page)
            if native.reliable_native(page, lines):
                method = "native"
            else:
                recognized = adapter.recognize(rendered)
                lines = [line["text"] for line in recognized["lines"]]
                method = "ocr"
            pages.append(lines)
            result_pages.append({"render": name, "method": method})
        questions = native.parse_pages(pages)
        # Do not silently discard pages we could not map to a candidate.
        if not 1 <= len(questions) <= 100 or {
            p for question in questions for p in question["pages"]
        } != set(range(1, len(doc) + 1)):
            raise ValueError("uncovered page or no reliable question candidates")
        for question in questions:
            if len(question["blocks"]) > 100 or any(len(b["text"]) > 10000 for b in question["blocks"]):
                raise ValueError("candidate exceeds editable bounds")
        (output / "result.json").write_text(json.dumps(
            {"extractor": "local-ocr-v1", "layout": {"questions": questions}, "pages": result_pages},
            ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--ocr-adapter", type=Path, required=True)
    args = parser.parse_args()
    extract(args.source, args.output, args.ocr_adapter)
