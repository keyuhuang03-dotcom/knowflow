"""Conservative native-text PDF candidate extractor (explicit opt-in).

Uses PyMuPDF, not OCR or AI. Only explicit numbered questions are emitted;
detached answer lists are never automatically assigned. Full page evidence is
retained. Uncertain layout, graphics and mathematics still need human review.
"""
import argparse
import json
import re
import unicodedata
from pathlib import Path

import fitz

MARK = re.compile(r"^\s*(?:第\s*\d+\s*题|[一二三四五六七八九十]+、\s*(?:单项选择题|多项选择题|选择题|填空题|解答题|证明题|计算题))\s*[:：]?\s*")
NUMBERED = re.compile(r"^\s*\d{1,3}[.、．]\s*(?=\D)")
OTHER_SECTION = re.compile(r"^\s*[一二三四五六七八九十]+、")
ANSWER_SECTION = re.compile(r"^\s*(?:[一二三四五六七八九十]+、\s*)?(?:参考答案|答案汇总|答案与解析|答案部分|解析汇总|Answer key|Answers)\s*[:：]?\s*$", re.I)
INLINE = re.compile(r"^\s*(参考答案|答案|解析|解答|证明|解|Answer|Solution)\s*[:：]\s*(.+)$", re.I)
BOILERPLATE = re.compile(r"^(?:知序 KnowFlow|W3-A\.T06|样张(?:来源|版本)|关联知识点|插图[:：]|A4\s|第\s*\d+\s*页|[一二三四五六七八九十]+、备注)")
QUESTION_CUE = re.compile(r"求|计算|证明|判断|选择|填空|化简|解方程|说明|写出|[？?]|_{2,}|\(\s*\)|（\s*）|\b(?:find|calculate|solve|prove|evaluate|determine|simplify)\b", re.I)


def normalize_radicals(text):
    # Skia can encode ordinary Han characters with Kangxi radical glyphs.
    # Do NOT NFKC the full string: it would flatten mathematical superscripts.
    return "".join(unicodedata.normalize("NFKC", c) if 0x2E80 <= ord(c) <= 0x2FDF else c for c in text)


def parse_pages(pages):
    questions = []
    current = None
    detached = False
    in_solution = False
    for pageno, lines in enumerate(pages, 1):
        for raw in lines:
            text = normalize_radicals(raw).strip()
            if not text or BOILERPLATE.match(text):
                continue
            if ANSWER_SECTION.match(text):
                current = None
                detached = True
                continue
            marker = MARK.match(text)
            numbered = NUMBERED.match(text)
            if marker or (numbered and not detached and QUESTION_CUE.search(text[numbered.end():])):
                detached = False
                in_solution = False
                current = {"pages": [], "blocks": [], "sourceAnswers": [], "sourceSolution": None,
                           "units": [], "formulaRegions": [], "imageCandidates": [], "figureStatus": "OK"}
                questions.append(current)
                text = text[(marker or numbered).end():].strip()
                if pageno not in current["pages"]:
                    current["pages"].append(pageno)
                if not text:
                    continue
            elif OTHER_SECTION.match(text):
                current = None
                continue
            if detached or current is None:
                continue
            if pageno not in current["pages"]:
                current["pages"].append(pageno)
            inline = INLINE.match(text)
            block = {"page": pageno, "box": [0, 0, 1, 1], "text": text}
            if inline:
                in_solution = True
                if inline[1].lower() in ("答案", "参考答案", "answer"):
                    current["sourceAnswers"].append({"text": inline[2]})
                else:
                    if current["sourceSolution"] is None:
                        current["sourceSolution"] = {"blocks": []}
                    current["sourceSolution"]["blocks"].append(block)
            elif in_solution:
                # No reliable boundary after a solution; do not append to stem.
                continue
            elif not re.fullmatch(r"[\d\s(),，.\-−]+", text):
                current["blocks"].append(block)
                if re.search(r"如图|下图|图中|见图|\b(?:figure|diagram)\b", text, re.I):
                    current["figureStatus"] = "MISSING_CANDIDATE"
    return [q for q in questions if q["blocks"]]


def native_lines(page):
    return [line for block in page.get_text("blocks", sort=True) if block[6] == 0
            for line in block[4].splitlines()]


def reliable_native(page, lines):
    text = "".join(lines)
    return (sum(c.isalnum() for c in text) >= 12 and "\ufffd" not in text
            and not any(0xE000 <= ord(c) <= 0xF8FF for c in text)
            and not page.get_image_info() and not page.get_drawings())


def extract(source, output, strict_native=False):
    with fitz.open(source) as doc:
        if not doc.is_pdf or doc.needs_pass or not 1 <= len(doc) <= 100:
            raise ValueError("unsupported PDF")
        pages = [native_lines(page) for page in doc]
        # Hybrid mode is deliberately conservative: every page must have
        # useful native text and no raster/vector content that OCR may recover.
        # Direct native mode remains available for explicit review fixtures.
        if strict_native:
            for page, lines in zip(doc, pages):
                if not reliable_native(page, lines):
                    raise ValueError("OCR required: ambiguous or non-text page")
        questions = parse_pages(pages)
        if strict_native and {p for q in questions for p in q["pages"]} != set(range(1, len(doc) + 1)):
            raise ValueError("OCR required: page not covered by question candidates")
        if not 1 <= len(questions) <= 100:
            raise ValueError("no reliable question candidates or limit exceeded")
        output.mkdir(mode=0o700)
        result_pages = []
        for number, page in enumerate(doc, 1):
            # Bound bitmap memory even for large physical page dimensions.
            scale = min(1.5, 1600 / max(page.rect.width, page.rect.height))
            name = f"page-{number}.png"
            page.get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=False).save(output / name)
            result_pages.append({"render": name})
        (output / "result.json").write_text(json.dumps(
            {"extractor": "native-text-v1", "layout": {"questions": questions}, "pages": result_pages}, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--strict-native", action="store_true")
    args = parser.parse_args()
    extract(args.source, args.output, args.strict_native)
