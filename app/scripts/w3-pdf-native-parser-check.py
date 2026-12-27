"""Focused parser fixtures; run with the same Python/PyMuPDF as the extractor."""
import importlib.util
from pathlib import Path
import unittest
import tempfile
import fitz

spec = importlib.util.spec_from_file_location("native", Path(__file__).with_name("w3-pdf-native-extractor.py"))
native = importlib.util.module_from_spec(spec)
spec.loader.exec_module(native)

FIXTURES = Path(__file__).resolve().parent.parent / "tests" / "fixtures"


class ParserTest(unittest.TestCase):
    def test_sections_and_detached_answers(self):
        qs = native.parse_pages([["一、公式片段：x²", "二、选择题：求 a₁₀。",
                                 "A. 1 B. 2", "三、答案汇总：", "1. 计算结果 10"]])
        self.assertEqual(len(qs), 1)
        self.assertEqual(qs[0]["sourceAnswers"], [])
        self.assertEqual(len(qs[0]["blocks"]), 2)

    def test_number_and_inline_answer(self):
        qs = native.parse_pages([["第 1 题", "已知⼆次函数 x²，求值。", "答案：2",
                                 "剩余文字", "第 2 题", "如图，求角度。", "证明：由定义。"]])
        self.assertEqual(len(qs), 2)
        self.assertEqual(qs[0]["blocks"][0]["text"], "已知二次函数 x²，求值。")
        self.assertEqual(qs[0]["sourceAnswers"], [{"text": "2"}])
        self.assertIsNone(qs[0]["sourceSolution"])
        self.assertEqual(qs[1]["figureStatus"], "MISSING_CANDIDATE")
        self.assertIn("证明", qs[1]["sourceSolution"]["blocks"][0]["text"])

    def test_hybrid_text_vs_mixed_pdf(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            with fitz.open() as doc:
                p = doc.new_page()
                p.insert_text((50, 50), "1. Calculate the value of x?")
                doc.save(root / "plain.pdf")
                p = doc.new_page()
                # Render an image-only second page to represent a scan.
                pix = fitz.open(root / "plain.pdf")
                p.insert_image(p.rect, pixmap=pix[0].get_pixmap())
                pix.close()
                doc.save(root / "mixed.pdf")
            native.extract(root / "plain.pdf", root / "plain-out", strict_native=True)
            self.assertTrue((root / "plain-out" / "result.json").exists())
            with self.assertRaisesRegex(ValueError, "OCR required"):
                native.extract(root / "mixed.pdf", root / "mixed-out", strict_native=True)
            self.assertFalse((root / "mixed-out").exists())

    def test_only_description_is_not_question(self):
        self.assertEqual(native.parse_pages([["一、中文与标点", "二、公式：x²"]]), [])

    def test_rc2_review_sheets_with_answers_after_each_question_and_at_end(self):
        expected_answer = "合成 T07 公网验收：故意填写错误文本，等待人工判为 INCORRECT。"
        expected_explanation = "合成 T07 公网验收第一轮：人工核对后判错。"
        expected_stem = ("如图，在直角三角形 ABC 中，∠C=90°，AC=3，BC=4，求斜边 AB 的长。\n"
                         "A. 3\nB. 4\nC. 5\nD. 7\n"
                         "[原题插图：66c1afa6-0c65-447a-8102-926de3fe3fe9]")
        for name, pages in (("follow", [1]), ("at-end", [1, 2])):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as root:
                source = FIXTURES / f"review-sheet-{name}.pdf"
                output = Path(root) / "out"
                native.extract(source, output, strict_native=True)
                result = __import__("json").loads((output / "result.json").read_text(encoding="utf-8"))
                self.assertEqual(result["extractor"], "native-text-v1")
                self.assertEqual(len(result["pages"]), len(pages))
                self.assertEqual(len(result["layout"]["questions"]), 1)
                question = result["layout"]["questions"][0]
                self.assertEqual(question["pages"], pages)
                self.assertEqual(question["figureStatus"], "MISSING_CANDIDATE")
                self.assertEqual("\n".join(block["text"] for block in question["blocks"]), expected_stem)
                self.assertEqual(question["sourceAnswers"], [{"text": expected_answer}])
                solution = question["sourceSolution"]["blocks"]
                self.assertEqual(solution[0], {"page": pages[-1], "box": [0, 0, 1, 1],
                                               "text": "答案：" + expected_answer})
                self.assertEqual(solution[1], {"page": pages[-1], "box": [0, 0, 1, 1],
                                               "text": "解析：" + expected_explanation})

    def test_review_sheet_parser_stops_at_notes_and_links_answers_by_number(self):
        pages = [
            [("第 1 题", 12.49), ("求 x 的值。", 11.0), ("求 x 的值。", 10.99),
             ("A. 1", 10.99), ("关联知识点：limits.demo", 8.5), ("作答区", 8.0),
             ("笔记 · 易错点", 11.5), ("笔记正文不能进题干", 11.0),
             ("第 2 题", 12.49), ("如图，求 y。", 11.0),
             ("答案与解析", 10.99), ("答案：", 10.99), ("42", 10.99),
             ("解析：", 10.99), ("过程正确", 10.99), ("下一节点标题", 15.0),
             ("下一节点正文", 11.0)],
            [("参考答案与解析", 16.0), ("第 1 题", 11.5), ("答案与解析", 10.99),
             ("答案：", 10.99), ("7", 10.99), ("解析：", 10.99), ("移项得到 7", 10.99)],
        ]
        self.assertTrue(native.looks_like_review_sheet(pages))
        questions = native.parse_review_sheet_pages(pages)
        self.assertEqual(len(questions), 2)
        first, second = questions
        self.assertEqual(first["pages"], [1, 2])
        self.assertEqual([b["text"] for b in first["blocks"]], ["求 x 的值。", "A. 1"])
        self.assertEqual(first["sourceAnswers"], [{"text": "7"}])
        self.assertEqual(first["sourceSolution"]["blocks"][0]["page"], 2)
        self.assertEqual(first["sourceSolution"]["blocks"][0]["text"], "答案：7")
        self.assertEqual(second["pages"], [1])
        self.assertEqual([b["text"] for b in second["blocks"]], ["如图，求 y。"])
        self.assertEqual(second["figureStatus"], "MISSING_CANDIDATE")
        self.assertEqual(second["sourceAnswers"], [{"text": "42"}])
        self.assertEqual(len(second["sourceSolution"]["blocks"]), 2)
        self.assertNotIn("下一节点标题", "\n".join(b["text"] for b in second["sourceSolution"]["blocks"]))

    def test_review_sheet_strict_rejects_non_neutral_decoration(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            with fitz.open(FIXTURES / "review-sheet-follow.pdf") as doc:
                page = doc[0]
                page.draw_rect(fitz.Rect(60, 60, 90, 90), color=None, fill=(1, 0, 0))
                doc.save(root / "red-decoration.pdf")
            with self.assertRaisesRegex(ValueError, "OCR required"):
                native.extract(root / "red-decoration.pdf", root / "red-out", strict_native=True)
            self.assertFalse((root / "red-out").exists())


if __name__ == "__main__":
    unittest.main()
