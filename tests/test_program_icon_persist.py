"""程序快捷方式图标持久化：图标存进上传目录，重启后按文件名找回；旧配置里丢的图标按程序路径补回。

不导入 server / 不碰真实数据目录；用临时目录 + 假图标文件模拟。
"""
from __future__ import annotations

import ast
import hashlib
import io
import os
from pathlib import Path
import tempfile
import types
import unittest

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]


def load_media(upload_dir, log=None):
    """只执行 app_media.py 里与程序图标相关的纯函数，注入临时目录。"""
    path = ROOT / "app" / "app_media.py"
    tree = ast.parse(path.read_text(encoding="utf-8"))
    wanted = {"_persist_program_icon", "_restore_program_icons", "program_icon", "bind_program", "set_key_image", "clear_key"}
    cls = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == "MediaMixin")
    methods = [n for n in cls.body if isinstance(n, ast.FunctionDef) and n.name in wanted]
    new_cls = ast.ClassDef(name="MediaMixin", bases=[], keywords=[], body=methods, decorator_list=[])
    ns = {"os": os, "hashlib": hashlib, "log": log or (lambda *_: None),
          "UPLOAD_DIR": str(upload_dir), "LIB_THUMB_DIR": str(upload_dir / "thumbs"),
          "KEY_COUNT": 15}
    exec(compile(ast.fix_missing_locations(ast.Module(body=[new_cls], type_ignores=[])), str(path), "exec"), ns)
    Media = ns["MediaMixin"]

    class App(Media):
        def __init__(self):
            self.pages = [{"name": "p", "images": {}, "actions": {}}]
            self.page = 0
            self.key_overrides = self.pages[0]["images"]
            self.key_actions = self.pages[0]["actions"]
            self._saved = 0
            self._loaded = {}
            self.device = types.SimpleNamespace(connected=False, refresh=lambda: None)
            self.in_standby = False
            self._refresh()

        def _apply_key(self, key):
            pass

        def _refresh(self):
            self.key_overrides = self.pages[self.page]["images"]
            self.key_actions = self.pages[self.page]["actions"]

        def _save_config(self):
            self._saved += 1

        def _load_image_source(self, path):
            if path in self._loaded:
                return dict(self._loaded[path])
            if not os.path.isfile(path):
                return None
            with Image.open(path) as im:
                buf = io.BytesIO()
                im.convert("RGB").save(buf, "JPEG", quality=90)
            data = {"type": "image", "file": path, "jpeg": buf.getvalue()}
            self._loaded[path] = data
            return dict(data)

    return App()


class ProgramIconPersistTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="m18-progicon-")
        self.root = Path(self.temp.name)
        self.uploads = self.root / "uploads"
        self.uploads.mkdir()
        self.app_dir = self.root / "fakeapp"
        self.app_dir.mkdir()
        self.exe = self.app_dir / "Demo.exe"
        self.exe.write_bytes(b"MZ fake exe")
        self.png = self.app_dir / "demo_icon.png"
        Image.new("RGB", (64, 64), (230, 120, 40)).save(self.png)

    def tearDown(self):
        self.temp.cleanup()

    def test_icon_is_persisted_in_uploads_and_restored_after_restart(self):
        app = load_media(self.uploads)
        app.set_key_action = lambda k, spec: app.key_actions.__setitem__(k, spec) or True
        app.program_icon = lambda path, size=64: str(self.png) if path == str(self.exe) else None
        r = app.bind_program(2, str(self.exe))
        self.assertTrue(r["ok"] and r["icon"])
        self.assertEqual(app.key_actions[2], {"type": "launch", "path": str(self.exe)})
        saved = app.key_overrides[2]["file"]
        self.assertTrue(saved.startswith(str(self.uploads) + os.sep), saved)
        self.assertTrue(os.path.isfile(saved))
        # 模拟重启：配置里只记着上传目录里的文件名；程序还在，就能按它取回同一张图标
        app2 = load_media(self.uploads)
        app2.pages[0]["actions"]["2"] = {"type": "launch", "path": str(self.exe)}
        app2._refresh()
        app2.program_icon = lambda path, size=64: str(self.png) if path == str(self.exe) else None
        self.assertTrue(app2._restore_program_icons())
        self.assertEqual(app2.key_overrides[2]["file"], saved)
        self.assertEqual(app2.key_overrides[2]["type"], "image")

    def test_old_config_missing_icon_is_recovered_from_program_path(self):
        app = load_media(self.uploads)
        app.pages[0]["actions"][3] = {"type": "launch", "path": str(self.exe)}
        app.pages[0]["actions"][4] = {"type": "launch", "path": str(self.root / "gone.exe")}
        app._refresh()
        app.program_icon = lambda path, size=64: str(self.png) if path == str(self.exe) else None
        self.assertTrue(app._restore_program_icons())
        self.assertIn(3, app.key_overrides)
        self.assertNotIn(4, app.key_overrides)
        self.assertEqual(sorted(os.listdir(self.uploads)), [os.path.basename(app.key_overrides[3]["file"])])
        # 再跑一次不会重复添加
        self.assertFalse(app._restore_program_icons())

    def test_manual_clear_is_not_refilled(self):
        app = load_media(self.uploads)
        app.pages[0]["actions"][5] = {"type": "launch", "path": str(self.exe)}
        app.pages[0]["images"][5] = {"type": "image", "file": str(self.png), "jpeg": b"x"}
        app._refresh()
        app.program_icon = lambda path, size=64: str(self.png)
        self.assertTrue(app.clear_key(5))
        self.assertEqual(app.key_actions[5].get("noIcon"), True)
        self.assertFalse(app._restore_program_icons())
        self.assertNotIn(5, app.key_overrides)


if __name__ == "__main__":
    unittest.main()
