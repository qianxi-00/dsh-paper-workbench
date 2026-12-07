#!/usr/bin/env python
"""Score CLI contract against synthetic PDFs and the real local PyMuPDF bridge."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import fitz

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "scripts" / "quality" / "score-layout.mjs"
TOOL = REPO / "assets" / "pdf_tool.py"
METRICS = ("pdfChars", "layoutChars", "charRatio", "lineCoverage", "charRecall",
           "charMultisetRecall", "duplicateRate")

# Only fault the requested native page extraction. Interpreter probing, PDF
# opening, the real command handler and its JSON error protocol remain intact.
FAULT = '''import os, sys
from pathlib import Path
if Path(sys.argv[0]).name == "pdf_tool.py" and sys.argv[1:2] == ["page_lines"]:
    import fitz
    original = fitz.Page.get_text
    failed = {int(n) for n in os.environ.get("PB_SCORE_FAILED_PAGES", "").split(",") if n}
    def get_text(page, *args, **kwargs):
        if page.number + 1 in failed:
            raise RuntimeError("controlled page extraction failure")
        return original(page, *args, **kwargs)
    fitz.Page.get_text = get_text
'''


class ScoreLayout(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="pb-score-layout-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.paper = self.root / "papers" / "synthetic-score"
        self.paper.mkdir(parents=True)
        (self.paper / "meta.json").write_text(json.dumps({"id": "synthetic-score"}), encoding="utf-8")
        (self.root / "config.json").write_text(json.dumps({"python": sys.executable}), encoding="utf-8")
        self.shim = self.root / "fault"
        self.shim.mkdir()
        (self.shim / "sitecustomize.py").write_text(FAULT, encoding="utf-8")
        self.env = {**os.environ, "DSH_PAPER_WORKBENCH_DATA": str(self.root),
                    "DSH_PAPER_PYTHON": sys.executable, "PYTHONUTF8": "1",
                    "PYTHONIOENCODING": "utf-8", "PADDLE_OCR_TOKEN": ""}

    def document(self, texts=("AlphaPageOne", "BetaPageTwo")):
        with fitz.open() as doc:
            for text in texts:
                page = doc.new_page(width=400, height=400)
                if text:
                    page.insert_text((40, 80), text, fontsize=11)
            doc.save(self.paper / "paper.pdf")
        layout = {"schemaVersion": 2, "revision": "synthetic-revision", "pageCount": len(texts),
                  "blocks": [{"page": n, "text": text} for n, text in enumerate(texts, 1) if text]}
        (self.paper / "layout.json").write_text(json.dumps(layout), encoding="utf-8")

    def score(self, failed=()):
        env = {**self.env}
        if failed:
            env.update(PYTHONPATH=str(self.shim), PB_SCORE_FAILED_PAGES=",".join(map(str, failed)))
        result = subprocess.run(["node", str(CLI), "synthetic-score", "--data=" + str(self.root)],
                                env=env, capture_output=True, text=True, encoding="utf-8", timeout=60)
        print(f"\n{self.id()} failed={list(failed)} exit={result.returncode}\n{result.stdout}", flush=True)
        if result.stderr:
            print(result.stderr, file=sys.stderr, flush=True)
        return result, json.loads(result.stdout)

    def assert_incomplete(self, result, report, failed, page_count=2, blocks=2):
        self.assertNotEqual(result.returncode, 0, "incomplete document must fail; stdout=" + result.stdout)
        self.assertEqual(report["extractionStatus"], "incomplete")
        self.assertEqual(report["failedPages"], failed)
        self.assertEqual(report["scoredPageCount"], page_count - len(failed))
        self.assertEqual(report["pageCount"], page_count)
        self.assertEqual(report["blocks"], blocks)
        for key in METRICS:
            self.assertNotIn(key, report, "incomplete report must not expose unqualified document metrics")
        for n in failed:
            self.assertIn(f"第 {n} 页取文本层失败", result.stderr)

    def test_second_page_failure_rejects_document_score(self):
        self.document()
        result, report = self.score(failed=(2,))
        self.assert_incomplete(result, report, [2])
        self.assertIn("controlled page extraction failure", result.stderr)

    def test_first_page_failure_still_checks_following_page(self):
        self.document()
        result, report = self.score(failed=(1,))
        self.assert_incomplete(result, report, [1])

    def test_multiple_failures_identify_each_page(self):
        self.document(("AlphaPageOne", "BetaPageTwo", "GammaPageThree"))
        result, report = self.score(failed=(1, 3))
        self.assert_incomplete(result, report, [1, 3], page_count=3, blocks=3)

    def test_all_pages_failed_is_not_an_empty_document_score(self):
        self.document()
        result, report = self.score(failed=(1, 2))
        self.assert_incomplete(result, report, [1, 2])

    def test_complete_two_page_control_keeps_existing_metrics(self):
        self.document()
        result, report = self.score()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(report["extractionStatus"], "complete")
        self.assertEqual(report["scoredPageCount"], 2)
        self.assertEqual(report["failedPages"], [])
        self.assertEqual({key: report[key] for key in METRICS}, {
            "pdfChars": 23, "layoutChars": 23, "charRatio": 1, "lineCoverage": 1,
            "charRecall": 1, "charMultisetRecall": 1, "duplicateRate": 0})

    def test_legal_blank_page_has_null_zero_denominators(self):
        self.document(("",))
        result, report = self.score()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(report["extractionStatus"], "complete")
        self.assertEqual(report["scoredPageCount"], 1)
        self.assertEqual(report["failedPages"], [])
        self.assertEqual(report["blocks"], 0)
        self.assertEqual({key: report[key] for key in METRICS}, {
            "pdfChars": 0, "layoutChars": 0, "charRatio": None, "lineCoverage": None,
            "charRecall": None, "charMultisetRecall": None, "duplicateRate": 0})

    def test_blank_page_among_text_pages_is_successful_extraction(self):
        self.document(("AlphaPageOne", ""))
        result, report = self.score()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(report["scoredPageCount"], 2)
        self.assertEqual(report["failedPages"], [])
        self.assertEqual(report["pdfChars"], 12)
        self.assertEqual(report["layoutChars"], 12)
        self.assertEqual(report["charRecall"], 1)

    def test_retry_after_fault_removed_recovers_original_report(self):
        self.document()
        before, control = self.score()
        self.assertEqual(before.returncode, 0, before.stderr)
        failed, incomplete = self.score(failed=(2,))
        self.assert_incomplete(failed, incomplete, [2])
        after, recovered = self.score()
        self.assertEqual(after.returncode, 0, after.stderr)
        self.assertEqual(recovered, control)

    def test_fault_uses_real_bridge_json_error_protocol(self):
        self.document()
        result = subprocess.run([sys.executable, str(TOOL), "page_lines"],
                                input=json.dumps({"path": str(self.paper / "paper.pdf"), "page": 2}),
                                env={**self.env, "PYTHONPATH": str(self.shim), "PB_SCORE_FAILED_PAGES": "2"},
                                capture_output=True, text=True, encoding="utf-8", timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        error = json.loads(result.stdout)
        self.assertFalse(error["ok"])
        self.assertIn("controlled page extraction failure", error["error"])
        self.assertIn("RuntimeError", result.stderr)

    def test_original_bridge_invalid_pdf_error_is_incomplete(self):
        self.document()
        (self.paper / "paper.pdf").write_bytes(b"not a PDF")
        result, report = self.score()
        self.assert_incomplete(result, report, [1, 2])


if __name__ == "__main__":
    unittest.main(verbosity=2)
