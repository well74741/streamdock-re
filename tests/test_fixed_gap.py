"""固定物理间隙 27 的离线回归（精简版）。

运行：python -B -m unittest discover -s tests -p test_fixed_gap.py -v
"""
from __future__ import annotations

from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[1]


class FixedGapTests(unittest.TestCase):
    def test_gap_is_fixed_27(self):
        core = (ROOT / "app" / "core.py").read_text(encoding="utf-8-sig")
        self.assertRegex(core, r"(?m)^KEY_GAP\s*=\s*27\b")
        appjs = (ROOT / "app" / "ui" / "app.js").read_text(encoding="utf-8-sig")
        self.assertRegex(appjs, r"(?m)^const KEY_GAP\s*=\s*27;")
        clock = (ROOT / "app" / "ui" / "effect-clock.js").read_text(encoding="utf-8-sig")
        self.assertIn("Number.isFinite(M18FX.keyGap) ? M18FX.keyGap : 27", clock)


if __name__ == "__main__":
    unittest.main()
