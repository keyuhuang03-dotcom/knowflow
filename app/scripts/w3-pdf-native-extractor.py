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
SHEET_QUESTION = re.compile(r"^第\s*(\d{1,3})\s*题\s*[:：]?\s*(.*)$")
SHEET_APPENDIX = re.compile(r"^参考答案与解析\s*[:：]?\s*$")
SHEET_ANSWER_HEADING = re.compile(r"^答案与解析\s*[:：]?\s*$")
SHEET_ANSWER_PART = re.compile(r"^(答案|解析)\s*[:：]\s*(.*)$")
SHEET_LINK = re.compile(r"^关联知识点\s*[:：]")
SHEET_REASON = re.compile(r"^个人错因\s*[:：]")
SHEET_WRITING = re.compile(r"^作答区\s*$")
SHEET_EXTRA = re.compile(r"^(?:笔记(?:\s*·.*)?|定义|公式|个人理解)\s*$")
SHEET_FIGURE_PLACEHOLDER = re.compile(r"\[原题插图\s*[:：]")
SHEET_FIGURE_CUE = re.compile(r"如图|下图|图中|见图|\b(?:figure|diagram)\b", re.I)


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


def native_sheet_lines(page):
    """Keep the font size so the review-sheet parser can distinguish headings."""
    lines = []
    for block in page.get_text("dict", sort=True).get("blocks", []):
        if block.get("type") != 0:
            continue
        for line in block.get("lines", []):
            spans = line.get("spans", [])
            text = "".join(span.get("text", "") for span in spans)
            if text.strip():
                size = max((float(span.get("size", 0)) for span in spans), default=0.0)
                lines.append((text, size))
    return lines


def looks_like_review_sheet(pages):
    texts = [normalize_radicals(item[0] if isinstance(item, (tuple, list)) else item).strip()
             for page in pages for item in page]
    has_marker = any(SHEET_LINK.match(text) or SHEET_WRITING.match(text) for text in texts)
    has_question = any(SHEET_QUESTION.match(text) for text in texts)
    return has_marker and has_question


def _neutral_fill(color):
    if not color:
        return False
    return len(color) == 1 or max(color) - min(color) < 1e-6


def _decorative_review_drawing(drawing):
    """Allow only neutral fill rectangles/thin line segments used by the sheet."""
    if drawing.get("type") != "f" or not _neutral_fill(drawing.get("fill")):
        return False
    items = drawing.get("items") or []
    return bool(items) and all(item and item[0] in ("re", "l") for item in items)


def _add_review_stem(question, pageno, text):
    if not text:
        return
    blocks = question["blocks"]
    if blocks and blocks[-1]["text"] == text:
        return
    blocks.append({"page": pageno, "box": [0, 0, 1, 1], "text": text})


def _store_review_answer(question, items):
    answer = []
    explanation = []
    current = None
    answer_page = question["pages"][-1]
    for item in items:
        text, pageno, _size = item
        if not text or SHEET_ANSWER_HEADING.match(text):
            continue
        part = SHEET_ANSWER_PART.match(text)
        if part:
            current = part.group(1)
            value = part.group(2).strip()
            if value:
                (answer if current == "答案" else explanation).append(value)
            answer_page = pageno
            continue
        if current == "答案":
            answer.append(text)
            answer_page = pageno
        elif current == "解析":
            explanation.append(text)
            answer_page = pageno
    if answer:
        question["sourceAnswers"] = [{"text": "\n".join(answer)}]
    if answer or explanation:
        blocks = []
        if answer:
            blocks.append({"page": answer_page, "box": [0, 0, 1, 1],
                           "text": "答案：" + "\n".join(answer)})
        if explanation:
            blocks.append({"page": answer_page, "box": [0, 0, 1, 1],
                           "text": "解析：" + "\n".join(explanation)})
        question["sourceSolution"] = {"blocks": blocks}


def parse_review_sheet_pages(pages):
    """Parse generated review sheets, including answers before/after the appendix.

    Generated sheets repeat the problem body and may emit answers per question or
    in a detached numbered appendix. Only known structural headings end a stem;
    answer material never becomes part of the stem.
    """
    questions = []
    by_number = {}
    current = None
    mode = "idle"
    answer_owner = None
    answer_buf = []

    def flush_answer():
        nonlocal answer_owner, answer_buf
        if answer_owner is not None and answer_buf:
            _store_review_answer(answer_owner, answer_buf)
        answer_owner = None
        answer_buf = []

    for pageno, page_lines in enumerate(pages, 1):
        for raw in page_lines:
            if isinstance(raw, (tuple, list)):
                text, size = raw[0], raw[1]
            else:
                text, size = raw, None
            text = normalize_radicals(str(text)).strip()
            if not text:
                continue
            if SHEET_APPENDIX.match(text):
                flush_answer()
                current = None
                mode = "appendix"
                continue
            heading = SHEET_QUESTION.match(text)
            if heading and mode in ("appendix", "appendix_item"):
                flush_answer()
                target = by_number.get(int(heading.group(1)))
                if target is None:
                    mode = "appendix"
                    continue
                if pageno not in target["pages"]:
                    target["pages"].append(pageno)
                answer_owner = target
                answer_buf = []
                rest = heading.group(2).strip()
                if rest:
                    answer_buf.append((rest, pageno, size))
                mode = "appendix_item"
                continue
            if heading:
                flush_answer()
                number = int(heading.group(1))
                current = {"pages": [pageno], "blocks": [], "sourceAnswers": [],
                           "sourceSolution": None, "units": [], "formulaRegions": [],
                           "imageCandidates": [], "figureStatus": "OK"}
                questions.append(current)
                by_number[number] = current
                mode = "body"
                _add_review_stem(current, pageno, heading.group(2).strip())
                continue
            if mode in ("appendix", "appendix_item"):
                if answer_owner is not None:
                    answer_buf.append((text, pageno, size))
                continue
            if current is None:
                continue
            if mode == "answer":
                if (size is not None and size >= 14.5) or SHEET_EXTRA.match(text):
                    flush_answer()
                    mode = "ignored"
                    continue
                answer_buf.append((text, pageno, size))
                continue
            if mode in ("body", "nonstem"):
                if SHEET_ANSWER_HEADING.match(text):
                    flush_answer()
                    answer_owner = current
                    answer_buf = []
                    mode = "answer"
                    continue
                if SHEET_ANSWER_PART.match(text):
                    flush_answer()
                    answer_owner = current
                    answer_buf = [(text, pageno, size)]
                    mode = "answer"
                    continue
                if mode == "nonstem":
                    continue
                if size is not None and size >= 14.5:
                    mode = "ignored"
                    continue
                if SHEET_LINK.match(text) or SHEET_REASON.match(text) or SHEET_WRITING.match(text) or SHEET_EXTRA.match(text):
                    mode = "nonstem"
                    continue
                if pageno not in current["pages"]:
                    current["pages"].append(pageno)
                _add_review_stem(current, pageno, text)
    flush_answer()
    for question in questions:
        stem = "\n".join(block["text"] for block in question["blocks"])
        if SHEET_FIGURE_PLACEHOLDER.search(stem) or SHEET_FIGURE_CUE.search(stem):
            question["figureStatus"] = "MISSING_CANDIDATE"
    return [question for question in questions if question["blocks"]]


def native_lines(page):
    return [line for block in page.get_text("blocks", sort=True) if block[6] == 0
            for line in block[4].splitlines()]


def reliable_native(page, lines, allow_decorations=False):
    text = "".join(lines)
    if not (sum(c.isalnum() for c in text) >= 12 and "\ufffd" not in text
            and not any(0xE000 <= ord(c) <= 0xF8FF for c in text)
            and not page.get_image_info()):
        return False
    drawings = page.get_drawings()
    return not drawings or (allow_decorations and all(_decorative_review_drawing(d) for d in drawings))


def extract(source, output, strict_native=False):
    with fitz.open(source) as doc:
        if not doc.is_pdf or doc.needs_pass or not 1 <= len(doc) <= 100:
            raise ValueError("unsupported PDF")
        basic_pages = [native_lines(page) for page in doc]
        sheet_pages = [native_sheet_lines(page) for page in doc]
        review_sheet = looks_like_review_sheet(sheet_pages)
        # Hybrid mode is deliberately conservative: every page must have
        # useful native text and no raster/vector content that OCR may recover.
        # Direct native mode remains available for explicit review fixtures.
        if strict_native:
            for page, lines in zip(doc, basic_pages):
                if not reliable_native(page, lines, allow_decorations=review_sheet):
                    raise ValueError("OCR required: ambiguous or non-text page")
        questions = parse_review_sheet_pages(sheet_pages) if review_sheet else parse_pages(basic_pages)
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
