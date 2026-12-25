#!/usr/bin/env python
"""Generated PDFs and hand-written gold expectations at the JSON command boundary."""
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest
import zlib

import fitz

TOOL = Path(__file__).resolve().parents[1] / "assets" / "pdf_tool.py"


class PdfQuality(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="pb-pdf-quality-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.env = {**os.environ, "DSH_PAPER_WORKBENCH_DATA": str(self.root / "data"),
                    "PB_DB_PATH": str(self.root / "test.db"), "PADDLE_OCR_TOKEN": "",
                    "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8"}

    def command(self, command, pdf, **args):
        result = subprocess.run([sys.executable, str(TOOL), command],
                                input=json.dumps({"path": str(pdf), **args}),
                                capture_output=True, text=True, encoding="utf-8",
                                env=self.env, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        payload = json.loads(result.stdout)
        self.assertTrue(payload.get("ok"), payload)
        return payload

    def document(self, name, entries):
        target = self.root / (name + ".pdf")
        with fitz.open() as doc:
            page = doc.new_page(width=600, height=800)
            for x, y, text in entries:
                page.insert_text((x, y), text, fontsize=10, lineheight=1.4)
            doc.save(target)
        return target

    def tokens(self, pdf):
        pages = self.command("text", pdf, pages=[1])["pages"]
        return [block["text"].split()[0] for block in pages[0]["blocks"]]

    def test_columns_without_wide_anchor(self):
        # Sorting by y interleaves these two independent prose columns.
        pdf = self.document("columns", [
            (50, 100, "L1 Left prose fills the column width.\nIts continuation belongs to the same paragraph."),
            (330, 110, "R1 Right prose fills the column width.\nIts continuation belongs to the same paragraph."),
            (50, 210, "L2 Left prose continues below here.\nIts continuation belongs to the same paragraph."),
            (330, 220, "R2 Right prose continues below here.\nIts continuation belongs to the same paragraph."),
        ])
        self.assertEqual(self.tokens(pdf), ["L1", "L2", "R1", "R2"])

    def test_wide_anchor_separates_column_bands(self):
        pdf = self.document("bands", [
            (50, 100, "L1 Left paragraph above the anchor.\nIts continuation belongs to this paragraph."),
            (330, 110, "R1 Right paragraph above the anchor.\nIts continuation belongs to this paragraph."),
            (50, 180, "L2 Another left paragraph above.\nIts continuation belongs to this paragraph."),
            (330, 190, "R2 Another right paragraph above.\nIts continuation belongs to this paragraph."),
            (50, 300, "ANCHOR A full width heading separates the two independent column bands across this page"),
            (50, 400, "L3 Left paragraph below the anchor.\nIts continuation belongs to this paragraph."),
            (330, 410, "R3 Right paragraph below the anchor.\nIts continuation belongs to this paragraph."),
            (50, 480, "L4 Another left paragraph below.\nIts continuation belongs to this paragraph."),
            (330, 490, "R4 Another right paragraph below.\nIts continuation belongs to this paragraph."),
        ])
        self.assertEqual(self.tokens(pdf), ["L1", "L2", "R1", "R2", "ANCHOR", "L3", "L4", "R3", "R4"])

    def test_one_paragraph_per_column_in_each_band(self):
        pdf = self.document("one-per-band", [
            (50, 110, "L1 Left prose occupies most of its column.\nIts continuation belongs to this paragraph."),
            (330, 100, "R1 Right prose occupies most of its column.\nIts continuation belongs to this paragraph."),
            (50, 240, "ANCHOR This full width heading separates the independent column bands on the page."),
            (50, 360, "L2 Left prose occupies most of its column.\nIts continuation belongs to this paragraph."),
            (330, 350, "R2 Right prose occupies most of its column.\nIts continuation belongs to this paragraph."),
        ])
        self.assertEqual(self.tokens(pdf), ["L1", "R1", "ANCHOR", "L2", "R2"])

    def test_table_cells_stay_in_row_order(self):
        # A wide heading must not turn the two columns of short cells into prose.
        pdf = self.document("table", [
            (50, 100, "HEADER This full width line introduces the tabular values underneath it on this page."),
            (50, 200, "A1 Value"), (330, 200, "B1 Score"),
            (50, 260, "A2 Value"), (330, 260, "B2 Score"),
            (50, 320, "A3 Value"), (330, 320, "B3 Score"),
        ])
        self.assertEqual(self.tokens(pdf), ["HEADER", "A1", "B1", "A2", "B2", "A3", "B3"])

    def test_table_without_wide_anchor_keeps_row_order(self):
        # 单栏页里的无表头宽表格：没有全宽标题可当 anchor，也不能按两列读。
        pdf = self.document("table-no-anchor", [
            (50, 100, "A1 Value with a fairly wide cell"), (330, 100, "B1 Score with a fairly wide cell"),
            (50, 160, "A2 Value with a fairly wide cell"), (330, 160, "B2 Score with a fairly wide cell"),
            (50, 220, "A3 Value with a fairly wide cell"), (330, 220, "B3 Score with a fairly wide cell"),
        ])
        self.assertEqual(self.tokens(pdf), ["A1", "B1", "A2", "B2", "A3", "B3"])

    def test_table_band_does_not_inherit_prose_column_order(self):
        pdf = self.document("mixed-bands", [
            (50, 100, "L1 Left prose paragraph occupies this column.\nAnother line continues the same paragraph."),
            (330, 110, "R1 Right prose paragraph occupies this column.\nAnother line continues the same paragraph."),
            (50, 180, "L2 Left prose paragraph occupies this column.\nAnother line continues the same paragraph."),
            (330, 190, "R2 Right prose paragraph occupies this column.\nAnother line continues the same paragraph."),
            (50, 260, "L3 Left prose paragraph occupies this column.\nAnother line continues the same paragraph."),
            (330, 270, "R3 Right prose paragraph occupies this column.\nAnother line continues the same paragraph."),
            (50, 390, "HEADER This full width heading introduces the tabular values underneath it on the page."),
            (50, 470, "A1 Value"), (330, 470, "B1 Score"),
            (50, 530, "A2 Value"), (330, 530, "B2 Score"),
        ])
        self.assertEqual(self.tokens(pdf), ["L1", "L2", "L3", "R1", "R2", "R3", "HEADER", "A1", "B1", "A2", "B2"])

    def test_overlapping_indented_blocks_are_not_columns(self):
        pdf = self.document("indents", [
            (100, 100, "S1 A paragraph with a moderately long line of prose."),
            (230, 140, "S2 An indented paragraph with an overlapping line."),
            (100, 300, "S3 A paragraph with a moderately long line of prose."),
            (230, 340, "S4 An indented paragraph with an overlapping line."),
        ])
        self.assertEqual(self.tokens(pdf), ["S1", "S2", "S3", "S4"])

    def test_rendered_coordinates_rotation_and_crop(self):
        # Hand-transformed rectangle coordinates, independent of production helpers.
        cases = [
            (False, 0, (640, 840), (100, 160, 220, 200)),
            (False, 90, (840, 640), (640, 100, 680, 220)),
            (False, 180, (640, 840), (420, 640, 540, 680)),
            (False, 270, (840, 640), (160, 420, 200, 540)),
            (True, 0, (560, 740), (60, 100, 180, 140)),
            (True, 90, (740, 560), (600, 60, 640, 180)),
            (True, 180, (560, 740), (380, 600, 500, 640)),
            (True, 270, (740, 560), (100, 380, 140, 500)),
        ]
        for cropped, rotation, size, box in cases:
            with self.subTest(cropped=cropped, rotation=rotation):
                pdf = self.root / f"coordinates-{cropped}-{rotation}.pdf"
                with fitz.open() as doc:
                    page = doc.new_page(width=640, height=840)
                    page.draw_rect(fitz.Rect(100, 160, 220, 200), color=None, fill=(1, 0, 0))
                    page.insert_text((110, 180), "TARGET fixed text.", fontsize=10)
                    page.insert_text((350, 500), "CONTROL elsewhere.", fontsize=10)
                    if cropped:
                        page.set_cropbox(fitz.Rect(40, 60, 600, 800))
                    page.set_rotation(rotation)
                    doc.save(pdf)
                lines = self.command("page_lines", pdf, page=1)
                self.assertEqual((lines["width"], lines["height"]), size)
                line = next(row for row in lines["lines"] if row["text"] == "TARGET fixed text.")
                text_page = self.command("text", pdf, pages=[1])["pages"][0]
                self.assertEqual((text_page["w"], text_page["h"]), size)
                block = next(row for row in text_page["blocks"] if row["text"] == "TARGET fixed text.")
                for key in ("x", "y", "x2", "y2"):
                    self.assertAlmostEqual(line[key], block[key], places=2)
                self.assertTrue(box[0] <= line["x"] < line["x2"] <= box[2], line)
                self.assertTrue(box[1] <= line["y"] < line["y2"] <= box[3], line)
                clipped = self.command("clip_text", pdf, page=1, rects=[box])
                self.assertEqual(clipped["texts"], ["TARGET fixed text."])
                image = self.root / "clip.png"
                rendered = self.command("render", pdf, page=1, scale=1,
                                        clip=[box[0], box[1], box[2] - box[0], box[3] - box[1]], out=str(image))
                self.assertEqual((rendered["width"], rendered["height"]),
                                 (box[2] - box[0], box[3] - box[1]))
                pix = fitz.Pixmap(str(image))
                self.assertEqual(pix.pixel(3, 3), (255, 0, 0))
                pixels = pix.samples
                red = sum(pixels[i] > 245 and pixels[i + 1] < 10 and pixels[i + 2] < 10
                          for i in range(0, len(pixels), pix.n))
                self.assertGreater(red / (pix.width * pix.height), 0.8)

    def test_clip_text_preserves_cached_rotated_crop_geometry(self):
        cases = [
            (0, (560, 740), (60, 100, 180, 140)),
            (90, (740, 560), (600, 60, 640, 180)),
            (180, (560, 740), (380, 600, 500, 640)),
            (270, (740, 560), (100, 380, 140, 500)),
        ]
        pdf = self.root / "cached-crops.pdf"
        with fitz.open() as doc:
            for rotation, _size, _box in cases:
                page = doc.new_page(width=640, height=840)
                # Insert the lower line first: extraction must still sort by position.
                page.insert_text((110, 194), "Second sentence.", fontsize=10)
                page.insert_text((110, 180), "TARGET fixed text.", fontsize=10)
                page.insert_text((350, 500), "CONTROL elsewhere.", fontsize=10)
                page.set_cropbox(fitz.Rect(40, 60, 600, 800))
                page.set_rotation(rotation)
            doc.save(pdf)
        source = pdf.read_bytes()
        requests = []
        for number, (_rotation, _size, box) in enumerate(cases, 1):
            clip = [box[0], box[1], box[2] - box[0], box[3] - box[1]]
            image = str(self.root / f"cached-crop-{number}.png")
            for command, args in [
                ("page_lines", {}),
                ("clip_text", {"rects": [box, box, [0, 0, 20, 20]]}),
                ("page_lines", {}),
                ("crop_region", {"clip": clip, "scale": 1, "out": image}),
                ("page_lines", {}),
                ("render", {"clip": clip, "scale": 1, "out": image}),
            ]:
                requests.append({"reqId": len(requests), "command": command,
                                 "payload": {"path": str(pdf), "page": number, **args}})
        worker = subprocess.run([sys.executable, str(TOOL), "--worker"],
                                input="\n".join(json.dumps(req) for req in requests) + "\n",
                                capture_output=True, text=True, encoding="utf-8",
                                env=self.env, timeout=30)
        self.assertEqual(worker.returncode, 0, worker.stderr)
        responses = [json.loads(line) for line in worker.stdout.splitlines()]
        self.assertEqual(len(responses), len(requests), worker.stderr)
        for index, response in enumerate(responses):
            self.assertEqual(response.pop("reqId"), index)
        for index, (rotation, size, box) in enumerate(cases):
            with self.subTest(rotation=rotation):
                before, clipped, after_clip, cropped, after_crop, rendered = responses[index * 6:(index + 1) * 6]
                self.assertTrue(before.get("ok"), before)
                self.assertEqual((before["width"], before["height"]), size)
                self.assertEqual(after_clip, before)
                self.assertEqual(after_crop, before)
                expected = "TARGET fixed text. Second sentence."
                self.assertEqual(clipped.get("texts"), [expected, expected, ""])
                self.assertEqual(cropped.get("text"), expected)
                for result in (cropped, rendered):
                    self.assertTrue(result.get("ok"), result)
                    self.assertEqual((result["width"], result["height"]),
                                     (box[2] - box[0], box[3] - box[1]))
        self.assertEqual(pdf.read_bytes(), source)

    def test_crop_text_same_baseline_mixed_fonts(self):
        for fonts, reverse, offset in [
            (("cour", "helv"), False, 0),
            (("cour", "helv"), True, 0),
            (("helv", "cour"), True, 0),
            (("cour", "helv"), True, -1),
        ]:
            with self.subTest(fonts=fonts, reverse=reverse, offset=offset):
                pdf = self.root / "mixed-fonts.pdf"
                with fitz.open() as doc:
                    page = doc.new_page(width=400, height=300)
                    entries = [(100, 100, "FIRST", fonts[0]),
                               (160, 100 + offset, "second.", fonts[1])]
                    for x, y, text, font in entries[::(-1 if reverse else 1)]:
                        page.insert_text((x, y), text, fontname=font, fontsize=11)
                    doc.save(pdf)
                source = pdf.read_bytes()
                clipped = self.command("clip_text", pdf, page=1,
                                       rects=[[90, 80, 250, 120]])
                self.assertEqual(clipped["texts"], ["FIRST second."])
                cropped = self.command("crop_region", pdf, page=1,
                                       rect={"x0": .225, "y0": 80/300,
                                             "x1": .625, "y1": .4},
                                       scale=1, out=str(self.root / "mixed.png"))
                self.assertEqual(cropped["text"], "FIRST second.")
                self.assertEqual(pdf.read_bytes(), source)

    def test_crop_text_preserves_line_order_whitespace_and_joins(self):
        cases = [
            ([(160, 100, "FIRST", "cour"), (100, 120, "second.", "helv")],
             "FIRST second."),
            ([(100, 100, "FIRST   words", "helv"), (100, 120, "second.", "helv")],
             "FIRST words second."),
            ([(100, 100, "text-", "cour"), (100, 120, "only.", "helv")],
             "text-only."),
            ([(100, 100, "本文", "china-s"), (100, 120, "提出方法", "china-s")],
             "本文提出方法"),
        ]
        for entries, expected in cases:
            with self.subTest(expected=expected):
                pdf = self.root / "line-joins.pdf"
                with fitz.open() as doc:
                    page = doc.new_page(width=400, height=300)
                    # PDF content order deliberately opposes reading order.
                    for x, y, text, font in reversed(entries):
                        page.insert_text((x, y), text, fontname=font, fontsize=11)
                    doc.save(pdf)
                clipped = self.command("clip_text", pdf, page=1,
                                       rects=[[90, 80, 300, 140]])
                self.assertEqual(clipped["texts"], [expected])
                cropped = self.command("crop_region", pdf, page=1,
                                       clip=[90, 80, 210, 60], scale=1,
                                       out=str(self.root / "joins.png"))
                self.assertEqual(cropped["text"], expected)

    def test_single_column_preserves_vertical_order(self):
        pdf = self.document("single", [
            (60, 110, "S1 A short single column paragraph."),
            (75, 180, "S2 An indented paragraph follows."),
            (60, 250, "S3 Another short paragraph ends the page."),
        ])
        self.assertEqual(self.tokens(pdf), ["S1", "S2", "S3"])

    def test_math_control_chars_span_spacing_and_refs_preserved(self):
        sys.path.insert(0, str(TOOL.parent))
        import pdf_tool

        self.assertEqual(pdf_tool._sanitize_span_text("\x10H + E\x11", "TXEX10"), "(H + E)")
        text, _sizes, _bold = pdf_tool._join_spans([
            {"text": "𝐶", "bbox": [10.0, 10.0, 16.0, 20.0], "size": 10.9, "flags": 0},
            {"text": "𝑢", "bbox": [16.1, 12.0, 20.5, 21.0], "size": 7.3, "flags": 0},
            {"text": "and", "bbox": [22.8, 10.0, 42.0, 20.0], "size": 10.9, "flags": 0},
        ])
        self.assertEqual(text, "𝐶𝑢 and")

        ref_pdf = self.root / "refs.pdf"
        with fitz.open() as doc:
            doc.new_page(width=600, height=800).insert_text((60, 80), "Main body paragraph with normal size.", fontsize=11)
            page2 = doc.new_page(width=600, height=800)
            for idx in range(6):
                y = 90 + idx * 24
                page2.insert_text((58, y), f"[{idx + 1}] Left column long citation title number {idx}", fontsize=8)
                page2.insert_text((74, y + 10), "continued hanging line inside the left column.", fontsize=8)
                page2.insert_text((314, y), f"[{idx + 7}] Right column long citation title item {idx}", fontsize=8)
                page2.insert_text((330, y + 10), "continued hanging line inside the right column.", fontsize=8)
            doc.save(ref_pdf)
        res = self.command("text", ref_pdf, pages=[1, 2])
        self.assertGreater(len(res["pages"][1]["blocks"]), 0)

    def test_figure_region_not_clipped_by_large_text_inside_diagram(self):
        # 架构图内部的大字号符号（如 12.6pt 省略号）落在绘图簇内，不能被误当成正文行把图上半截切掉。
        pdf = self.root / "diagram-large-label.pdf"
        with fitz.open() as doc:
            page = doc.new_page(width=600, height=800)
            # 顶部正文（10pt），再下方是架构图（y=120..260），图内含 12.6pt 符号，图下是 Figure 4 图注
            page.insert_text((60, 80), "Body paragraph above the diagram with standard ten point font size.", fontsize=10)
            page.draw_rect(fitz.Rect(70, 120, 530, 260), color=(0.2, 0.2, 0.2), fill=(0.95, 0.95, 0.98), width=1.5)
            page.draw_rect(fitz.Rect(100, 140, 220, 190), color=(0.1, 0.4, 0.8), width=1.0)
            page.insert_text((250, 200), "...", fontsize=12.6)
            page.insert_text((110, 240), "(a) Parallel", fontsize=8.5)
            page.insert_text((70, 285), "Figure 4 | Two forms of task-level recursion across candidate harnesses.", fontsize=9.5)
            page.insert_text((60, 340), "Body paragraph below the caption with standard ten point font size.", fontsize=10)
            doc.save(pdf)
        figs = self.command("figures", pdf)["figures"]
        self.assertEqual(len(figs), 1, figs)
        fig = figs[0]
        # 完整图形上沿应在 120 附近（允许少量 padding），绝不能被 y=200 的 '...' 切到 190+
        self.assertLess(fig["y"], 125.0, fig)
        self.assertGreater(fig["y2"], 255.0, fig)
        self.assertGreater(fig["y2"] - fig["y"], 130.0, fig)

    @staticmethod
    def _solid_png(width, height, rgb):
        def chunk(tag, data):
            return (struct.pack(">I", len(data)) + tag + data
                    + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))
        raw = (b"\x00" + bytes(rgb) * width) * height
        return (b"\x89PNG\r\n\x1a\n"
                + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
                + chunk(b"IDAT", zlib.compress(raw))
                + chunk(b"IEND", b""))

    def test_two_column_single_column_figure_extracted_within_column(self):
        # 标准双栏论文：左栏放图+图注，右栏同高度连续正文（第 2 页反过来测试右栏单栏图）。
        pdf = self.root / "two-col-single-figure.pdf"
        with fitz.open() as doc:
            # 第 1 页：左栏单栏图，右栏同高度满栏正文 + 小矢量装饰
            p1 = doc.new_page(width=600, height=800)
            for y in (95, 112, 129):
                p1.insert_text((50, y), "Left column body text above the figure.", fontsize=10)
            p1.draw_rect(fitz.Rect(55, 165, 275, 315), color=(0.15, 0.25, 0.55), fill=(0.94, 0.96, 1.0), width=1.2)
            p1.draw_rect(fitz.Rect(85, 195, 245, 275), color=(0.2, 0.5, 0.3), width=1.0)
            p1.insert_text((115, 240), "Encoder Block", fontsize=8.5)
            p1.insert_text((55, 336), "Figure 1: Single-column diagram in left column.", fontsize=9.2)
            for y in (368, 385, 402, 419):
                p1.insert_text((50, y), "Left column body text below the caption.", fontsize=10)
            for y in range(95, 440, 16):
                p1.insert_text((325, y), "Right column continuous prose at same height.", fontsize=10)
            # 右栏放一处小装饰线与小号标注，验证不会被并入左栏图的 band_ink
            p1.draw_rect(fitz.Rect(340, 200, 520, 260), color=(0.7, 0.2, 0.2), width=1.0)
            p1.insert_text((350, 235), "Right note", fontsize=8.0)

            # 第 2 页：右栏单栏图，左栏同高度满栏正文
            p2 = doc.new_page(width=600, height=800)
            for y in range(95, 440, 16):
                p2.insert_text((50, y), "Left column continuous prose at same height.", fontsize=10)
            for y in (95, 112, 129):
                p2.insert_text((325, y), "Right column body text above the figure.", fontsize=10)
            p2.draw_rect(fitz.Rect(325, 165, 545, 315), color=(0.15, 0.25, 0.55), fill=(0.95, 0.98, 0.95), width=1.2)
            p2.insert_text((385, 240), "Decoder Block", fontsize=8.5)
            p2.insert_text((325, 336), "Figure 2: Single-column diagram in right column.", fontsize=9.2)
            for y in (368, 385, 402, 419):
                p2.insert_text((325, y), "Right column body text below the caption.", fontsize=10)
            doc.save(pdf)

        figs = self.command("figures", pdf)["figures"]
        p1_figs = [f for f in figs if f["page"] == 1]
        p2_figs = [f for f in figs if f["page"] == 2]
        self.assertEqual(len(p1_figs), 1, figs)
        f1 = p1_figs[0]
        self.assertEqual(f1["label"], 1, f1)
        self.assertIn("Single-column diagram in left column", f1["caption"] or "")
        self.assertLessEqual(f1["y"], 170.0, f1)
        self.assertGreaterEqual(f1["y2"], 310.0, f1)
        self.assertGreaterEqual(f1["x"], 24.0, f1)
        self.assertLessEqual(f1["x2"], 300.0, f1)

        self.assertEqual(len(p2_figs), 1, figs)
        f2 = p2_figs[0]
        self.assertEqual(f2["label"], 2, f2)
        self.assertIn("Single-column diagram in right column", f2["caption"] or "")
        self.assertLessEqual(f2["y"], 170.0, f2)
        self.assertGreaterEqual(f2["y2"], 310.0, f2)
        self.assertGreaterEqual(f2["x"], 300.0, f2)
        self.assertLessEqual(f2["x2"], 576.0, f2)

    def test_rotated_page_bitmaps_not_lost_or_duplicated(self):
        # 90° 与 270° 旋转页含位图：分别验证无图注位图不裁空丢失、有图注位图不重复且渲染坐标准确。
        red_png = self._solid_png(180, 120, (255, 0, 0))
        cases = [
            # (rotation, captionless_expected_rendered_box, captioned_expected_rendered_box)
            (90, (60.0, 80.0, 180.0, 260.0), (580.0, 80.0, 700.0, 260.0)),
            (270, (620.0, 340.0, 740.0, 520.0), (100.0, 340.0, 220.0, 520.0)),
        ]
        for rotation, exp_bare, exp_cap in cases:
            with self.subTest(rotation=rotation, mode="captionless"):
                pdf = self.root / f"rot-{rotation}-bare.pdf"
                with fitz.open() as doc:
                    page = doc.new_page(width=600, height=800)
                    # 放在原生下半页（y=620..740 > 600），未转渲染坐标时会被 & page.rect 裁空
                    page.insert_image(fitz.Rect(80, 620, 260, 740), stream=red_png)
                    page.set_rotation(rotation)
                    doc.save(pdf)
                figs = self.command("figures", pdf)["figures"]
                self.assertEqual(len(figs), 1, figs)
                fig = figs[0]
                self.assertAlmostEqual(fig["x"], exp_bare[0], delta=2.0)
                self.assertAlmostEqual(fig["y"], exp_bare[1], delta=2.0)
                self.assertAlmostEqual(fig["x2"], exp_bare[2], delta=2.0)
                self.assertAlmostEqual(fig["y2"], exp_bare[3], delta=2.0)
                out_png = self.root / f"rot-{rotation}-bare.png"
                self.command("render", pdf, page=1, scale=1,
                             clip=[fig["x"], fig["y"], fig["width"], fig["height"]], out=str(out_png))
                pix = fitz.Pixmap(str(out_png))
                self.assertEqual(pix.pixel(pix.width // 2, pix.height // 2), (255, 0, 0))

            with self.subTest(rotation=rotation, mode="captioned"):
                pdf = self.root / f"rot-{rotation}-cap.pdf"
                with fitz.open() as doc:
                    page = doc.new_page(width=600, height=800)
                    page.insert_text((60, 65), "Introductory body paragraph above the bitmap figure.", fontsize=10)
                    page.insert_image(fitz.Rect(80, 100, 260, 220), stream=red_png)
                    page.insert_text((80, 244), "Figure 2: Rotated bitmap figure with caption.", fontsize=9.5)
                    page.insert_text((60, 300), "Body paragraph below the rotated bitmap caption.", fontsize=10)
                    page.set_rotation(rotation)
                    doc.save(pdf)
                figs = self.command("figures", pdf)["figures"]
                self.assertEqual(len(figs), 1, figs)
                fig = figs[0]
                self.assertEqual(fig["label"], 2, fig)
                self.assertIn("Rotated bitmap figure", fig["caption"] or "")
                self.assertGreaterEqual(fig["x"], 0.0)
                self.assertGreaterEqual(fig["y"], 0.0)
                self.assertLessEqual(fig["x2"], 800.0)
                self.assertLessEqual(fig["y2"], 600.0)
                # 渲染坐标应完整覆盖转换后的位图框
                self.assertLessEqual(fig["x"], exp_cap[0] + 2.0, fig)
                self.assertLessEqual(fig["y"], exp_cap[1] + 2.0, fig)
                self.assertGreaterEqual(fig["x2"], exp_cap[2] - 2.0, fig)
                self.assertGreaterEqual(fig["y2"], exp_cap[3] - 2.0, fig)
                out_png = self.root / f"rot-{rotation}-cap.png"
                self.command("render", pdf, page=1, scale=1,
                             clip=[fig["x"], fig["y"], fig["width"], fig["height"]], out=str(out_png))
                pix = fitz.Pixmap(str(out_png))
                self.assertEqual(pix.pixel(pix.width // 2, pix.height // 2), (255, 0, 0))

            with self.subTest(rotation=rotation, mode="fallback-caption-match"):
                # 构造 _figure_regions 上下带均被正文夹死 (<36pt) 但图注紧邻位图侧边的旋转页，
                # 验证 cmd_figures 兜底 _rect_gap 使用渲染坐标正确配对图注。
                pdf = self.root / f"rot-{rotation}-fallback.pdf"
                with fitz.open() as doc:
                    page = doc.new_page(width=600, height=800)
                    page.insert_image(fitz.Rect(80, 620, 260, 740), stream=red_png)
                    page.insert_text((266, 652), "Upper body text tight above side caption.", fontsize=10)
                    page.insert_text((266, 678), "Figure 3: Side caption on rotated page.", fontsize=9.5)
                    page.insert_text((266, 704), "Lower body text tight below side caption.", fontsize=10)
                    page.set_rotation(rotation)
                    doc.save(pdf)
                figs = self.command("figures", pdf)["figures"]
                self.assertEqual(len(figs), 1, figs)
                fig = figs[0]
                self.assertEqual(fig["label"], 3, fig)
                self.assertIn("Side caption on rotated page", fig["caption"] or "")
                self.assertAlmostEqual(fig["x"], exp_bare[0], delta=2.0)
                self.assertAlmostEqual(fig["y"], exp_bare[1], delta=2.0)
                self.assertAlmostEqual(fig["x2"], exp_bare[2], delta=2.0)
                self.assertAlmostEqual(fig["y2"], exp_bare[3], delta=2.0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
