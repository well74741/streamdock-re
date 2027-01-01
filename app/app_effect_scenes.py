"""精简版：唯一的灯效场景是内置的「时钟」场景（整板数字时钟 + 外圈灯光）。

不再有灯效库、自制灯效编辑器和灯效页切换：版本里只随包一个 effect-clock.js，
所有 sceneType=effect 的场景都运行它。用户的面板照旧是右侧「灯光」设置区。
"""
from __future__ import annotations

import json
import os
import tempfile
import time

from core import UI_DIR, log


def _write_json(path: str, data) -> None:
    folder = os.path.dirname(path)
    os.makedirs(folder, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".clock-", suffix=".tmp", dir=folder)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


class EffectScenesMixin:
    # -- 内置时钟 ------------------------------------------------------------ #
    @staticmethod
    def default_effect_code() -> str:
        try:
            with open(os.path.join(UI_DIR, "effect-clock.js"), encoding="utf-8-sig") as fh:
                return fh.read()
        except OSError:
            return ""

    # -- 场景识别 ------------------------------------------------------------ #
    def is_effect_scene(self, name: str) -> bool:
        data = self._scene_file_data(self._scene_path(name)) if name else None
        return bool(data and data.get("sceneType") == "effect")

    def _effect_scene_names(self) -> list:
        from core import SCENE_DIR
        if not os.path.isdir(SCENE_DIR):
            return []
        out = []
        for fn in os.listdir(SCENE_DIR):
            if not fn.endswith(".json") or fn.startswith((".", "__")):
                continue
            data = self._scene_file_data(os.path.join(SCENE_DIR, fn))
            if data and data.get("sceneType") == "effect":
                out.append(self._canonical_scene(fn[:-5]))
        return out

    def _effect_scene_items(self, name: str) -> list:
        data = self._scene_file_data(self._scene_path(name)) if name else None
        eff = (data or {}).get("effect") if isinstance(data, dict) else None
        return [str(n) for n in (eff or {}).get("items") or [] if str(n)] if isinstance(eff, dict) else []

    def create_effect_scene(self, name: str = "") -> dict:
        name = self._canonical_scene(str(name or "").strip()[:40])
        if not name:
            i = 1
            while os.path.isfile(self._scene_path(f"时钟 {i}")):
                i += 1
            name = f"时钟 {i}"
        if name == self.custom_scene_name or os.path.isfile(self._scene_path(name)):
            return {"ok": False, "error": "已有同名场景", "kind": "effect"}
        acts, gs = self._layer_defaults("effect")
        data = {"sceneType": "effect",
                "effect": {"items": ["时钟"], "index": 0, "description": "整板数字时钟（内置）"},
                "pages": [{"name": name, "images": {}, "keyLayer": 2,
                           "actions": {str(k): v for k, v in acts.items()},
                           "gestures": {str(k): v for k, v in gs.items()}}], "page": 0}
        try:
            _write_json(self._scene_path(name), data)
        except OSError as exc:
            return {"ok": False, "error": f"新建失败：{exc}", "kind": "effect"}
        log(f"已新建时钟场景：{name}")
        return {"ok": True, "name": name, "kind": "effect", "sceneType": "effect"}

    # -- 运行时钟 ------------------------------------------------------------ #
    def _apply_effect_scene(self, name: str) -> bool:
        if not self.is_effect_scene(name):
            return False
        self._enter_effect_mode()
        self._effect_trial = False
        self.active_scene = name
        self._layer_reload()
        self._save_config()
        try:
            return bool(self.load_effect({"name": "时钟"}))
        except Exception:
            log("启动时钟场景失败")
            return False

    def _enter_effect_mode(self) -> None:
        old = self.active_scene or self.custom_scene_name
        if old == self.custom_scene_name:
            self._snapshot_custom_scene()
        if not getattr(self, "effect_active", lambda: False)():
            self._effect_return = old
        self.preview_mode = "effect"
        self.in_standby = False
        self.key_previews.clear()
        self._last_activity = time.time()

    def effect_page_step(self, delta: int) -> bool:
        """精简版只有一个时钟页，没有上一页 / 下一页。"""
        return False

    def stop_effect_scene(self) -> dict:
        if not getattr(self, "effect_active", lambda: False)():
            return {"ok": True, "active": False}
        trial = bool(getattr(self, "_effect_trial", False))
        target = getattr(self, "_effect_return", None) or self.custom_scene_name
        self._stop_effect_runtime()
        self._effect_return = None
        self._effect_trial = False
        self._layer_reload()
        self.preview_mode = "wallpaper"
        self.in_standby = False
        if trial and not self.is_effect_scene(self.active_scene):
            target = self.active_scene or self.custom_scene_name
        elif target == self.active_scene or self.is_effect_scene(target):
            target = self.custom_scene_name
        ok = self.apply_scene(target)
        if not ok:
            self.active_scene = self.custom_scene_name
            self._save_config()
            self.apply_keys()
        self.broadcast({"type": "scene", "name": self.current_scene(), "ok": True})
        return {"ok": True, "active": False, "scene": self.current_scene()}

    def _effect_runtime_failed(self, reason: str) -> None:
        """时钟运行出错时恢复原场景，不让启动/重连反复跑坏代码。"""
        target = getattr(self, "_effect_return", None) or self.custom_scene_name
        self._effect_return = None
        self._effect_trial = False
        self._layer_reload()
        self.preview_mode = "wallpaper"
        self.in_standby = False
        if self.is_effect_scene(target):
            target = self.custom_scene_name
        self.active_scene = target
        if not self.apply_scene(target):
            self.active_scene = self.custom_scene_name
            self._save_config()
            self.apply_keys()
        self.broadcast({"type": "scene", "name": self.current_scene(), "ok": True, "quiet": True})
        self.broadcast({"type": "notice", "text": "时钟运行出错，已退出并恢复原场景"})

    def _restore_display(self) -> bool:
        """启动/重连/唤醒遵循当前场景类型，不把时钟场景盖回普通按键。"""
        if self.is_effect_scene(self.active_scene):
            if getattr(self, "effect_active", lambda: False)():
                self.effect_repaint()  # 息屏后同 session 也需清空差分缓存重新提交
                return True
            return self._apply_effect_scene(self.active_scene)
        if getattr(self, "effect_active", lambda: False)() and getattr(self, "_effect_trial", False):
            self.effect_repaint()
            return True
        return self.apply_keys()
