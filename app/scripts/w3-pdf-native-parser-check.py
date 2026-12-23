"""Focused parser fixtures; run with the same Python/PyMuPDF as the extractor."""
import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("native", Path(__file__).with_name("w3-pdf-native-extractor.py"))
native = importlib.util.module_from_spec(spec)
spec.loader.exec_module(native)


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

    def test_only_description_is_not_question(self):
        self.assertEqual(native.parse_pages([["一、中文与标点", "二、公式：x²"]]), [])


if __name__ == "__main__":
    unittest.main()
