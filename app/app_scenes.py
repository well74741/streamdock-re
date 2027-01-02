"""App 的一部分：按键输入与动作、开机自启、场景、场景导出导入、官方场景同步与本地备份、前台程序自动切换。

由 server.py 拆出（方法体原样搬过来），App 通过多重继承把它们合在一起。
"""
from __future__ import annotations
import base64
import copy
import hashlib
import io
import json
import zipfile
import os
import shutil
import subprocess
import sys
import threading
import time

import core
from core import (  # noqa: F401
    CONFIG_PATH,
    CONSOLE_LABELS,
    EDITION,
    FROZEN,
    HERE,
    ICON_DIR,
    KEY_COUNT,
    MEDIA_LABELS,
    MOUSE_LABELS,
    SCENE_DIR,
    STARTUP_DIR,
    STARTUP_LNKS,
    UPLOAD_DIR,
    VK_NAMES,
    WINDOW_LABELS,
    _inside,
    close_target,
    data_path,
    foreground_app,
    log,
    media_seek,
    mouse_action,
    hotkey_down,
    hotkey_up,
    parse_hotkey,
    send_hotkey,
    type_text,
    window_action,
)


class ScenesMixin:

    # -- 外部输入 ---------------------------------------------------------- #
    def _on_input(self, key: int, state: int) -> None:
        self._last_input_seen = time.time()
        if state == 1 and self.lighting.get("mode") == "ripple":
            # 涟漪是纯灯光互动：屏蔽按键时也照常亮
            self.add_ripple(key)
            self._dirty = True
        if self.input_muted:
            # 屏蔽按键时，只有设了「控制台 → 屏蔽按键开关」的键还能用，否则关不回来
            acts = [self._key_action(key) or {}]
            acts += [g for g in self._key_gesture(key).values() if isinstance(g, dict)]
            if not any(a.get("type") == "console" and a.get("op") == "mute" for a in acts if isinstance(a, dict)):
                return
        if self.screen_off and state == 1:
            # 息屏时按任何键（含三个导航键）只负责唤醒，不执行动作：
            # 否则「长按 = 屏幕开关」的那个键会在唤醒的同时又把自己关掉。
            self.screen_off = False
            self._wake_swallow.add(key)
            self.broadcast({"type": "status", "screenOff": False})
            log(f"按键 {key}：屏幕是关的，先唤醒")
            threading.Thread(target=self._wake_screen_now, daemon=True).start()
            return
        if state == 0 and key in self._wake_swallow:
            self._wake_swallow.discard(key)
            return
        # 时钟运行时（含启动/重启的一瞬间）：按键交给时钟运行时；
        # 时钟场景自己的按键层默认只有「长按 → 下一场景」，短按/双击留给时钟。
        if getattr(self, "effect_active", lambda: False)() or getattr(self, "preview_mode", "") == "effect":
            self._last_activity = time.time()
            self.effect_input(key, bool(state))
            if self._layer_scene_name():
                self._layer_input(key, state)
            return
        idle = time.time() - self._last_activity
        self._last_activity = time.time()
        was_standby = self.in_standby       # 唤醒线程会马上改掉它，先记下来
        # 只有真的在待机、或很久没操作（设备可能自己睡过去显示开机图）才整屏补画。
        # 以前是「距上次整屏绘制 > 1 秒」就补画，几乎每次按键都会先重写 15 个键、停启动图，
        # 这一大批数据堵在 SDK 队列前面，按键动作和插件画面就跟着延迟。
        if was_standby or idle > 600:
            threading.Thread(target=self._wake_from_standby, daemon=True).start()
        item = {"type": "input", "key": key, "state": state, "t": time.time()}
        self.events.appendleft(item)
        self.broadcast(item)
        log(f"按键事件 key={key} state={state} standby={was_standby}")
        # 待机壁纸状态下的第一次按键只用来唤醒：按下和随后的松开都不触发动作（插件也收不到）
        if state == 1 and was_standby:
            self._wake_swallow.add(key)
            log(f"按键 {key}：待机中，仅唤醒，不执行动作")
            return
        if state == 0 and key in self._wake_swallow:
            self._wake_swallow.discard(key)
            return
        act = self.key_actions.get(key)
        g = self.key_gestures.get(key) or {}
        if isinstance(g.get("long"), dict) and g["long"].get("type") == "hold":
            # 长按 =「按住热键」：按下即生效、松开结束；这个键的短按 / 双击自动屏蔽
            self._hold_input(key, state, g["long"])
            return
        if not (g.get("long") or g.get("double")):
            # 只有短按：按下立即执行，零延迟
            if state == 1:
                if self.repaint_on_press:
                    self._maybe_repaint()
                threading.Thread(target=self._run_action, args=(key,), daemon=True).start()
            return
        # 设了长按 / 双击：一律交给手势判定。以前这里先判断插件就 return，
        # 结果「插件键 + 长按/双击」永远收不到手势，设了也没反应。
        self._gesture(key, state, g)

    def wake_from_console(self, why: str = "") -> bool:
        """息屏时只要在控制台里做了任何操作，就把屏幕点亮并补回画面。"""
        if not self.screen_off:
            return False
        self.screen_off = False
        self._last_activity = time.time()
        self._blanked = False
        self.broadcast({"type": "status", "screenOff": False})
        log(f"控制台操作（{why or 'api'}）→ 屏幕已唤醒")
        threading.Thread(target=self._wake_screen_now, daemon=True).start()
        return True

    def _wake_screen_now(self) -> None:
        """息屏状态下按了键：点亮屏幕并把按键画面补回去。"""
        try:
            self.wake_panel()
            try:
                self.device.resubscribe_input()   # 顺便把按键通道重新订一次，防止它悄悄断掉
            except Exception:  # noqa: BLE001
                pass
            time.sleep(0.12)
            # 唤醒后回到息屏前那个场景，而不是让闲置计时立刻又进待机
            self._last_activity = time.time()
            if self.in_standby:
                self.in_standby = False
                self.preview_mode = "wallpaper"
            self._restore_display()
        except Exception as exc:  # noqa: BLE001
            log(f"唤醒屏幕失败：{exc}")

    def _maybe_repaint(self) -> None:
        """设备空闲会自己息屏，醒过来只显示开机图；按键时补一次画面。"""
        if time.time() - self._last_paint < 6:
            return
        self._last_paint = time.time()
        threading.Thread(target=self._repaint_now, daemon=True).start()

    def _repaint_now(self) -> None:
        try:
            if self.preview_mode == "calibration":
                self.preview_mode = "wallpaper"
            self.apply_keys()
        except Exception as exc:  # noqa: BLE001
            log(f"唤醒重绘失败：{exc}")

    def _run_macro(self, key: int, steps: list) -> None:
        log(f"按键 {key} → 宏（{len(steps)} 步）")
        for step in steps:
            op = step.get("op")
            try:
                if op == "delay":
                    time.sleep(max(0.0, min(60.0, float(step.get("sec", 0)))))
                elif op == "hotkey":
                    send_hotkey(step.get("keys", ""))
                elif op == "text":
                    type_text(step.get("text", ""))
                elif op == "url":
                    if step.get("url"):
                        os.startfile(step["url"])
                elif op == "launch":
                    path = step.get("path") or ""
                    if os.path.exists(path):
                        os.startfile(path)
            except Exception as exc:  # noqa: BLE001
                log(f"宏步骤失败 {op}: {exc}")

    # -- 开机自启：启动文件夹被拦时，退而写当前用户的 Run 项 -------------- #
    RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
    RUN_NAME = "M18Console"

    _lnk_cache: dict = {}

    def set_autostart(self, enabled: bool) -> bool:
        lnk = os.path.join(STARTUP_DIR, STARTUP_LNKS[EDITION])
        bat = sys.executable if FROZEN else os.path.abspath(os.path.join(HERE, "..", "启动 M18 控制台.bat"))
        # 两个版本只留一个开机自启，否则开机会先后启动两次
        others = [os.path.join(STARTUP_DIR, n) for n in STARTUP_LNKS.values() if n != STARTUP_LNKS[EDITION]]
        q = lambda p: p.replace("'", "''")  # noqa: E731
        if enabled:
            ps = "".join(f"Remove-Item -LiteralPath '{q(o)}' -ErrorAction SilentlyContinue;" for o in others) + (
                f"$s=(New-Object -ComObject WScript.Shell).CreateShortcut('{q(lnk)}');"
                f"$s.TargetPath='{q(bat)}';$s.WorkingDirectory='{q(os.path.dirname(bat))}';"
                f"$s.Description='Stream Dock M18 控制台（{EDITION}）';$s.WindowStyle=7;$s.Save()"
            )
        else:
            ps = f"Remove-Item -LiteralPath '{q(lnk)}' -ErrorAction SilentlyContinue"
            if EDITION == "源码版":           # 旧版本建的同名快捷方式（指向 .bat 的）也一起删
                old = os.path.join(STARTUP_DIR, STARTUP_LNKS["绿色版"])
                if os.path.isfile(old) and self._lnk_target(old).lower().endswith(".bat"):
                    ps += f";Remove-Item -LiteralPath '{q(old)}' -ErrorAction SilentlyContinue"
        try:
            subprocess.run(
                ["powershell", "-NoProfile", "-Command", ps],
                capture_output=True, timeout=20,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except Exception as exc:  # noqa: BLE001
            log(f"设置开机自启失败：{exc}")
            return False
        if enabled:
            ok = os.path.isfile(lnk)
            if ok:
                self._set_run(False)          # 启动文件夹成功了，清掉旧的注册表项
            else:
                # 「启动」文件夹常被安全软件的勒索防护拦写（火绒等）：
                # 退而写当前用户的 Run 项，效果一样，且不触发受保护文件夹
                ok = self._set_run(True, f'"{bat}"')
                log("启动文件夹写不进去，已改用注册表自启" if ok
                    else "开机自启没设置成功：启动文件夹和注册表都写不进去")
            if not ok:
                self.autostart = self.autostart_state()["this"]
                self._save_config()
                return False
        else:
            self._set_run(False)
        self.autostart = self.autostart_state()["this"]
        self._save_config()
        log(f"开机自启（{EDITION}）：{'开' if enabled else '关'}")
        return True

    def export_config(self) -> dict:
        try:
            return self._read_config_file()
        except (OSError, ValueError):
            return {}

    def import_config(self, data: dict) -> bool:
        if not isinstance(data, dict) or "pages" not in data:
            return False
        try:
            with self._save_lock:
                tmp = CONFIG_PATH + ".tmp"
                with open(tmp, "w", encoding="utf-8") as fh:
                    json.dump(data, fh, ensure_ascii=False, indent=2)
                os.replace(tmp, CONFIG_PATH)
        except OSError as exc:
            log(f"导入配置失败：{exc}")
            return False
        self._suspend_snapshot = True
        try:
            self._load_config()
            if self._restore_program_icons():
                self._save_config()
            self._bind_page()
        finally:
            self._suspend_snapshot = False
        self._dirty = True
        if self.device.connected and not self.yielded:
            if not self.screen_off:
                self.device.set_screen_brightness(self.screen_brightness)
            self.apply_keys()
        return True

    def _scene_path(self, name: str) -> str:
        if name == self.custom_scene_name:
            return os.path.join(SCENE_DIR, "__custom__.json")
        safe = "".join(ch if ch.isalnum() or ch in "-_ " else "_" for ch in (name or ""))[:40]
        return os.path.join(SCENE_DIR, safe.strip() + ".json")

    ALBUM_SCENE = "幻灯片"        # 待机幻灯片的显示名（它只是待机画面，不再占场景列表）

    def _scene_flags(self) -> dict:
        """场景的界面属性（停用等），存在场景目录的 .scene-flags.json 里；自定义 / 相册场景也能设。"""
        try:
            with open(os.path.join(SCENE_DIR, ".scene-flags.json"), encoding="utf-8") as fh:
                data = json.load(fh)
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def set_scene_muted(self, name: str, muted: bool) -> bool:
        name = self._canonical_scene(name)
        flags = self._scene_flags()
        item = flags.setdefault(name, {})
        if muted:
            item["muted"] = True
        else:
            item.pop("muted", None)
            if not item:
                flags.pop(name, None)
        try:
            os.makedirs(SCENE_DIR, exist_ok=True)
            with open(os.path.join(SCENE_DIR, ".scene-flags.json"), "w", encoding="utf-8") as fh:
                json.dump(flags, fh, ensure_ascii=False, indent=1)
        except OSError:
            return False
        self._links_cache = None
        log(f"场景「{name}」已{'停用（切换时跳过）' if muted else '启用'}")
        return True

    def _scene_order_path(self) -> str:
        return os.path.join(SCENE_DIR, ".scene-order.json")

    def _scene_order(self) -> list:
        """用户拖出来的场景顺序（名字列表），文件不存在就是空。"""
        try:
            with open(self._scene_order_path(), encoding="utf-8") as fh:
                data = json.load(fh)
            return [str(n) for n in data] if isinstance(data, list) else []
        except (OSError, ValueError):
            return []

    def set_scene_order(self, names: list) -> bool:
        exist = [it["name"] for it in self.list_scenes()]
        order = []
        for n in names or []:
            n = str(n)
            if n in exist and n not in order:
                order.append(n)
        order += [n for n in exist if n not in order]
        try:
            os.makedirs(SCENE_DIR, exist_ok=True)
            with open(self._scene_order_path(), "w", encoding="utf-8") as fh:
                json.dump(order, fh, ensure_ascii=False, indent=1)
        except OSError:
            return False
        self._links_cache = None
        log("场景顺序已保存：" + " / ".join(order))
        return True

    def list_scenes(self) -> list:
        flags = self._scene_flags()
        cur = self.current_scene()
        items = [{"name": self.custom_scene_name, "custom": True, "sceneType": "normal",
                  "active": cur == self.custom_scene_name}]
        try:
            files = sorted(os.listdir(SCENE_DIR))
        except OSError:
            files = []
        for f in files:
            if not f.lower().endswith(".json") or f.startswith(("__", ".")):
                continue
            name = os.path.splitext(f)[0]
            path = os.path.join(SCENE_DIR, f)
            data = {}
            try:
                with open(path, encoding="utf-8-sig") as fh:
                    loaded = json.load(fh)
                data = loaded if isinstance(loaded, dict) else {}
            except (OSError, ValueError, AttributeError):
                data = {}
            if data.get("sceneType") == "effect":
                eff = data.get("effect") if isinstance(data.get("effect"), dict) else {}
                items.append({"name": name, "custom": False, "sceneType": "effect",
                              "effect": True, "clock": True,
                              "description": str(eff.get("description") or "整板数字时钟（内置）"),
                              "count": 1,
                              "apps": data.get("apps") or [], "active": cur == name})
                continue
            if data.get("sceneType") == "album":
                continue          # 精简版没有相册场景：旧数据跳过不显示
            items.append({"name": name, "custom": False, "sceneType": "normal",
                          "apps": data.get("apps") or [],
                          "active": cur == name})
        for it in items:
            it["muted"] = bool(flags.get(it["name"], {}).get("muted"))
        order = self._scene_order()
        if order:
            rank = {n: i for i, n in enumerate(order)}
            items.sort(key=lambda it: rank.get(it["name"], len(order)))
        return items

    def current_scene(self) -> str:
        """当前在用的场景名。"""
        return self.active_scene or self.custom_scene_name

    @staticmethod
    def _fresh_contexts(data: dict) -> dict:
        """兼容旧配置里的字段清理（精简版没有插件动作）。"""
        return data

    def save_scene(self, name: str) -> bool:
        name = (name or "").strip()[:40]
        if not name:
            return False
        try:
            os.makedirs(SCENE_DIR, exist_ok=True)
            with open(self._scene_path(name), "w", encoding="utf-8") as fh:
                json.dump(self._fresh_contexts(self.export_config()), fh, ensure_ascii=False, indent=2)
        except OSError as exc:
            log(f"保存场景失败：{exc}")
            return False
        # 新建只是保存一份，不切换当前场景
        log(f"已保存场景：{name}")
        return True

    def create_scene(self, name: str, kind: str = "normal") -> dict:
        """新建场景：普通场景（把当前画面存一份）或时钟场景（内置数字时钟）。"""
        if kind not in ("normal", "effect"):
            return {"ok": False, "reason": "未知场景类型"}
        if kind == "effect":
            result = self.create_effect_scene(name)
            return {**result, "reason": result.get("error", "")}
        name = (name or "").strip()[:40]
        if not name:
            return {"ok": False, "reason": "场景名不能为空"}
        name = self._canonical_scene(name)
        if name == self.custom_scene_name or os.path.isfile(self._scene_path(name)):
            return {"ok": False, "reason": f"「{name}」已经有一个同名场景了"}
        try:
            os.makedirs(SCENE_DIR, exist_ok=True)
            with open(self._scene_path(name), "w", encoding="utf-8") as fh:
                json.dump(self._fresh_contexts(self.export_config()), fh, ensure_ascii=False, indent=2)
        except OSError as exc:
            log(f"新建场景失败：{exc}")
            return {"ok": False, "reason": f"新建失败：{exc}"}
        log(f"已新建普通场景：{name}")
        return {"ok": True, "name": name, "kind": "normal"}

    def rename_scene(self, old: str, new: str) -> bool:
        new = (new or "").strip()[:40]
        if not new or old == self.custom_scene_name:
            return False
        src = self._scene_path(old)
        new = self._canonical_scene(new)
        if not os.path.isfile(src) or new == self.custom_scene_name or os.path.isfile(self._scene_path(new)):
            return False
        try:
            os.replace(src, self._scene_path(new))
        except OSError:
            return False
        if self.active_scene == old:
            self.active_scene = new
            self._layer_reload()          # 时钟场景的按键层按新名字重新读
            self._save_config()
        return True

    def duplicate_scene(self, name: str) -> bool:
        src = self._scene_path(name)
        if not os.path.isfile(src):
            return False
        base = f"{name} 副本"
        target = base
        i = 2
        while os.path.isfile(self._scene_path(target)):
            target = f"{base} {i}"
            i += 1
        try:
            with open(src, encoding="utf-8-sig") as fh:
                data = self._fresh_contexts(json.load(fh))
            with open(self._scene_path(target), "w", encoding="utf-8") as fh:
                json.dump(data, fh, ensure_ascii=False, indent=2)
        except (OSError, ValueError):
            return False
        return True

    def rename_custom_scene(self, name: str) -> bool:
        name = (name or "").strip()[:40]
        if not name:
            return False
        self.custom_scene_name = name
        self._save_config()
        return True

    # 场景只负责「按键内容」：页面、图片、动作、标题样式、当前页。
    # 待机时间、亮度、壁纸、间隙、灯带等是全局设置，切场景时保持不变。
    SCENE_KEYS = ("pages", "page")

    def _apply_scene_file(self, path: str) -> bool:
        if not os.path.isfile(path):
            return False
        try:
            with open(path, encoding="utf-8-sig") as fh:
                data = json.load(fh)
        except (OSError, ValueError):
            return False
        if not isinstance(data, dict) or not isinstance(data.get("pages"), list):
            return False
        merged = self.export_config()
        if not merged:
            log("读取当前配置失败，取消切换场景（避免全局设置被清空）")
            return False
        for k in self.SCENE_KEYS:
            if k in data:
                merged[k] = data[k]
        return self.import_config(merged)

    # -- 单个场景导出 / 导入（.m18scene = zip：scene.json + 图片 + 用到的自制插件） ----------- #
    SCENE_PKG_VERSION = 1

    def _scene_data(self, name: str) -> dict | None:
        if name == self.custom_scene_name or not name:
            if self.active_scene in ("", self.custom_scene_name):
                return self.export_config()
            path = os.path.join(SCENE_DIR, "__custom__.json")
        else:
            path = self._scene_path(name)
        try:
            with open(path, encoding="utf-8-sig") as fh:
                data = json.load(fh)
            return data if isinstance(data, dict) else None
        except (OSError, ValueError):
            return None

    def export_scene(self, name: str) -> dict:
        """打包一个场景：只含按键内容（页面、图片、动作、样式、关联程序），不含全局设置。"""
        if name == self.active_scene and name != self.custom_scene_name:
            self._snapshot_custom_scene()
        data = self._scene_data(name)
        if not data or not isinstance(data.get("pages"), list):
            return {"ok": False, "error": "读取场景失败"}
        scene = {k: data[k] for k in ("sceneType", "effect", "pages", "page", "apps") if k in data}
        buf = io.BytesIO()
        images = set()
        for p in scene["pages"]:
            images.update(str(v) for v in (p.get("images") or {}).values() if v)
        missing = []
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("scene.json", json.dumps({"format": "m18scene", "version": self.SCENE_PKG_VERSION,
                                                  "name": name, "app": "M18 Console",
                                                  "scene": scene}, ensure_ascii=False, indent=1))
            for img in sorted(images):
                src = os.path.join(UPLOAD_DIR, os.path.basename(img))
                if not os.path.isfile(src):
                    src = os.path.join(ICON_DIR, os.path.basename(img))
                if os.path.isfile(src):
                    zf.write(src, f"images/{os.path.basename(img)}")
                else:
                    missing.append(img)
        log(f"已导出场景「{name}」：{len(images) - len(missing)} 张图片")
        return {"ok": True, "name": name, "filename": f"{name}.m18scene",
                "data": base64.b64encode(buf.getvalue()).decode("ascii"),
                "images": len(images) - len(missing)}

    def import_scene_package(self, b64: str, name: str = "") -> dict:
        try:
            raw = base64.b64decode(b64.split(",", 1)[-1])
            zf = zipfile.ZipFile(io.BytesIO(raw))
            meta = json.loads(zf.read("scene.json").decode("utf-8"))
        except Exception:  # noqa: BLE001
            return {"ok": False, "error": "不是有效的场景文件（.m18scene）"}
        if meta.get("format") != "m18scene" or not isinstance((meta.get("scene") or {}).get("pages"), list):
            return {"ok": False, "error": "不是有效的场景文件（.m18scene）"}
        total = sum(i.file_size for i in zf.infolist())
        if total > 300 * 1024 * 1024 or len(zf.infolist()) > 5000:
            return {"ok": False, "error": "场景文件过大"}
        scene = meta["scene"]
        # 图片：按内容哈希改名放进上传目录，同一张图重复导入不会堆副本
        renamed = {}
        os.makedirs(UPLOAD_DIR, exist_ok=True)
        for info in zf.infolist():
            if not info.filename.startswith("images/") or info.is_dir():
                continue
            base = os.path.basename(info.filename)
            ext = os.path.splitext(base)[1].lower()
            if ext not in (".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp") or not base:
                continue
            data = zf.read(info)
            new = f"scn_{hashlib.sha1(data).hexdigest()[:16]}{ext}"
            dst = os.path.join(UPLOAD_DIR, new)
            if not os.path.isfile(dst):
                with open(dst, "wb") as fh:
                    fh.write(data)
            renamed[base] = new
        for p in scene["pages"]:
            p["images"] = {k: renamed.get(os.path.basename(str(v)), os.path.basename(str(v)))
                           for k, v in (p.get("images") or {}).items() if v}
        scene.pop("album", None)
        if scene.get("sceneType") == "effect":
            scene["effect"] = {"items": ["时钟"], "index": 0, "description": "整板数字时钟（内置）"}
        elif scene.get("sceneType") == "album":
            scene["sceneType"] = "normal"        # 精简版没有相册场景：旧的相册场景包按普通场景导入
        self._fresh_contexts(scene)
        # 场景名：重名自动加序号
        base_name = ((name or meta.get("name") or "导入的场景").strip() or "导入的场景")[:36]
        if base_name == self.custom_scene_name:
            base_name += " 导入"
        target, i = base_name, 2
        while os.path.isfile(self._scene_path(target)):
            target = f"{base_name} {i}"
            i += 1
        try:
            os.makedirs(SCENE_DIR, exist_ok=True)
            with open(self._scene_path(target), "w", encoding="utf-8") as fh:
                json.dump(scene, fh, ensure_ascii=False, indent=2)
        except OSError as exc:
            return {"ok": False, "error": f"保存失败：{exc}"}
        target = self._canonical_scene(target)
        log(f"已导入场景「{target}」：{len(renamed)} 张图片")
        return {"ok": True, "name": target, "images": len(renamed)}

    def _canonical_scene(self, name: str) -> str:
        """场景名统一成文件名对应的写法（全角括号等会被换成 _），避免同一场景两种名字。"""
        if not name or name == self.custom_scene_name:
            return name
        return os.path.splitext(os.path.basename(self._scene_path(name)))[0]

    @staticmethod
    def _scene_has_content(data) -> bool:
        """场景里到底有没有内容：时钟场景始终可用，普通场景看图片和非导航动作。"""
        if not isinstance(data, dict):
            return False
        if data.get("sceneType") == "effect":
            return True
        for page in data.get("pages") or []:
            if not isinstance(page, dict):
                continue
            if page.get("images"):
                return True
            for act in (page.get("actions") or {}).values():
                if not (isinstance(act, dict) and act.get("type") == "nav"):
                    return True
        return False

    def _scene_file_data(self, path: str) -> dict | None:
        try:
            with open(path, encoding="utf-8-sig") as fh:
                data = json.load(fh)
        except (OSError, ValueError):
            return None
        return data if isinstance(data, dict) else None

    def scene_hint(self, name: str) -> str:
        """场景切不了时给界面看的原因；返回空串表示可以切。"""
        name = self._canonical_scene(name)
        if name not in {it["name"] for it in self.list_scenes()}:
            return f"没有叫「{name}」的场景"
        target = (os.path.join(SCENE_DIR, "__custom__.json")
                  if name == self.custom_scene_name else self._scene_path(name))
        data = self._scene_file_data(target)
        # 自定义场景可以切回去（哪怕还是空的——精简版刚装好就是空的，切到时钟场景后要能回来）
        if data is not None and not self._scene_has_content(data) and name != self.custom_scene_name:
            return f"场景「{name}」里没有任何图片和动作，先给它加内容再切换"
        return ""

    def apply_scene(self, name: str) -> bool:
        name = self._canonical_scene(name)
        if not name:
            return False
        self._release_all_held()
        # 无效目标不停止当前灯效，不把旧按键配置临时写回灯效场景。
        target_data = self._scene_file_data(os.path.join(SCENE_DIR, "__custom__.json")
                                           if name == self.custom_scene_name else self._scene_path(name))
        if target_data is None:
            return False
        if self.is_effect_scene(name):
            self.scene_rev += 1
            if self.screen_off:
                self.screen_off = False
                self._blanked = False
            return self._apply_effect_scene(name)
        # 空场景一切换就会把刚摆好的画面清空，宁可不切（要在停灯效之前判断，免得白停）
        # 「自定义」例外：它是根基场景，哪怕空的也要能切回去（不然从时钟场景就回不来了）
        if name != self.custom_scene_name and not self._scene_has_content(target_data):
            log(f"场景「{name}」里没有内容（图片和动作都是空的），不切换，免得把当前画面清掉")
            return False
        if getattr(self, "effect_active", lambda: False)():
            self._stop_effect_runtime()
            self._effect_return = None
            self.preview_mode = "wallpaper"
            self.in_standby = False
        self.scene_rev += 1
        # 息屏状态下从控制台换场景：先亮屏，再切过去（否则会先补画旧场景、再被切走）
        if self.screen_off:
            self.screen_off = False
            self._blanked = False
            self.in_standby = False
            self._last_activity = time.time()
            try:
                self.wake_panel()
            except Exception:  # noqa: BLE001
                pass
            self.broadcast({"type": "status", "screenOff": False})
            log("换场景时屏幕是关的，先亮屏")
        if not self._auto_applying:
            self._auto_scene = None
        # 切走之前先把「自定义」里正在改的内容存一下，免得切回来少东西
        if (self.active_scene or self.custom_scene_name) == self.custom_scene_name:
            self._snapshot_custom_scene()
        self._applying_scene = True
        try:
            if name == self.custom_scene_name:
                path = os.path.join(SCENE_DIR, "__custom__.json")
                ok = self._apply_scene_file(path)
                if ok:
                    self.active_scene = self.custom_scene_name
                    self._save_config()
                    log("已切换到自定义场景")
                return ok
            ok = self._apply_scene_file(self._scene_path(name))
            if ok:
                self.active_scene = name
                self._save_config()
                log(f"已切换到场景：{name}")
            return ok
        finally:
            self._applying_scene = False

    def delete_scene(self, name: str) -> bool:
        if name == self.custom_scene_name:
            return False
        path = self._scene_path(name)
        if not os.path.isfile(path):
            return False
        if self.active_scene == name:
            if self.is_effect_scene(name) and getattr(self, "effect_active", lambda: False)():
                self.stop_effect_scene()
            else:
                self.apply_scene(self.custom_scene_name)
        try:
            os.remove(path)
        except OSError:
            return False
        return True

    def _snapshot_custom_scene(self) -> None:
        """每次保存配置，把当前按键内容写回「正在使用的场景」——各场景各记各的改动。"""
        if getattr(self, "_suspend_snapshot", False) or getattr(self, "_applying_scene", False):
            return
        name = self.active_scene or self.custom_scene_name
        if self.is_effect_scene(name):
            return  # 时钟场景单独保存，不能把底层普通页写进它的定义
        custom = name == self.custom_scene_name
        path = os.path.join(SCENE_DIR, "__custom__.json") if custom else self._scene_path(name)
        if not custom and not os.path.isfile(path):
            return                      # 场景文件已被删掉，不要再凭空建回来
        cfg = self.export_config()
        if not self._scene_has_content(cfg):
            # 当前画面是空的——多半是刚切场景失败 / 配置丢了。
            # 这时候写进快照会把原来存好的内容一起抹掉，所以只在快照本来就是空的时候才写。
            if os.path.isfile(path) and self._scene_has_content(self._scene_file_data(path)):
                log(f"当前画面是空的，没有写进场景「{name}」（避免覆盖已有内容）")
                return
        try:
            with open(path, encoding="utf-8-sig") as fh:
                data = json.load(fh)
            if not isinstance(data, dict):
                data = {}
        except (OSError, ValueError):
            data = {}
        for k in self.SCENE_KEYS:
            if k in cfg:
                data[k] = cfg[k]
        try:
            os.makedirs(SCENE_DIR, exist_ok=True)
            tmp = path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(data, fh, ensure_ascii=False, indent=2)
            os.replace(tmp, path)
        except OSError as exc:
            log(f"保存场景「{name}」失败：{exc}")

    def _ensure_custom_snapshot(self) -> None:
        path = os.path.join(SCENE_DIR, "__custom__.json")
        if os.path.isfile(path):
            return
        try:
            os.makedirs(SCENE_DIR, exist_ok=True)
            with open(path, "w", encoding="utf-8") as fh:
                json.dump(self.export_config(), fh, ensure_ascii=False, indent=2)
            log("已创建自定义场景快照")
        except OSError:
            pass

    def key_image_info(self, key: int) -> dict:
        """按键图标的本地副本和原始位置。"""
        item = self.key_overrides.get(key) or {}
        copy = item.get("file") or ""
        if not copy or not os.path.isfile(copy):
            return {"ok": False}
        return {"ok": True, "copy": copy, "source": copy,
                "sourceExists": True, "sameFile": True, "encrypted": False}

    def export_key_image(self, key: int) -> str | None:
        """把按键图标（已解密）复制到「图片 › M18 图标」，起个看得懂的名字。"""
        info = self.key_image_info(key)
        if not info.get("ok"):
            return None
        pictures = os.path.join(os.environ.get("USERPROFILE") or HERE, "Pictures", "M18 图标")
        scene = self.active_scene or self.custom_scene_name
        page = self.pages[self.page].get("name", "") if 0 <= self.page < len(self.pages) else ""
        stem = f"{scene}-{page}-键{key}" if page and page != scene else f"{scene}-键{key}"
        stem = "".join(ch if ch.isalnum() or ch in "-_ " else "_" for ch in stem).strip()
        ext = os.path.splitext(info["copy"])[1].lower() or ".png"
        try:
            os.makedirs(pictures, exist_ok=True)
            dst = os.path.join(pictures, stem + ext)
            shutil.copyfile(info["copy"], dst)
            return dst
        except OSError as exc:
            log(f"导出图标失败：{exc}")
            return None

    @staticmethod
    def reveal_in_explorer(path: str) -> bool:
        """在资源管理器里打开所在文件夹并选中该文件。"""
        path = os.path.normpath(path or "")
        if not path or not os.path.exists(path):
            return False
        try:
            subprocess.Popen(f'explorer /select,"{path}"')
            return True
        except OSError as exc:
            log(f"打开文件位置失败：{exc}")
            return False


    # -- 官方资源本地备份 ---------------------------------------------------- #
    def _seed_presets(self) -> None:
        """首次运行（场景目录里一个场景都没有）时种下唯一的默认场景：时钟。"""
        try:
            names = ([n for n in os.listdir(SCENE_DIR)
                      if n.endswith(".json") and not n.startswith(".") and n != "__custom__.json"]
                     if os.path.isdir(SCENE_DIR) else [])
            if names:
                return
            os.makedirs(SCENE_DIR, exist_ok=True)
            actions, gestures = self._layer_defaults("effect")
            scene = {
                "sceneType": "effect",
                "effect": {"items": ["时钟"], "index": 0, "description": "整板数字时钟（内置）"},
                "pages": [{"name": "时钟", "images": {}, "keyLayer": 2,
                           "actions": {str(k): v for k, v in actions.items()}, "gestures": gestures}],
                "page": 0,
            }
            with open(os.path.join(SCENE_DIR, "时钟.json"), "w", encoding="utf-8") as fh:
                json.dump(scene, fh, ensure_ascii=False, indent=2)
            log("已载入默认场景：时钟")
        except OSError as exc:
            log(f"载入默认场景失败：{exc}")

    def _scene_usable(self, it: dict) -> bool:
        """这个场景现在切得过去吗：停用的跳过，空场景也跳过。"""
        if it.get("muted"):
            return False
        path = (os.path.join(SCENE_DIR, "__custom__.json")
                if it.get("custom") else self._scene_path(it["name"]))
        data = self._scene_file_data(path)
        return data is None or self._scene_has_content(data)

    def _step_scene(self, step: int) -> bool:
        items = self.list_scenes()
        names = [it["name"] for it in items]
        cur = self.current_scene()
        usable = {it["name"] for it in items if self._scene_usable(it)}
        idx = names.index(cur) if cur in names else -1
        target = None
        for hop in range(1, len(names) + 1):
            cand = names[(idx + step * hop) % len(names)]
            if cand in usable and cand != cur:
                target = cand
                break
        if not target:
            log("没有可切换的场景（其他场景都停用了或是空的）")
            return False
        if cur != target:
            self._scene_history.append(cur)
            del self._scene_history[:-20]
        ok = self.apply_scene(target)
        self.broadcast({"type": "scene", "name": target, "ok": ok})
        return ok

    def next_scene(self) -> bool:
        """官方「场景切换」键：按场景列表顺序切到下一个。"""
        return self._step_scene(1)

    def swap_keys(self, a: int, b: int) -> bool:
        top = KEY_COUNT + 3
        if a == b or not (1 <= a <= top) or not (1 <= b <= top):
            return False
        self._release_all_held()
        for store in (self.key_overrides, self.key_actions, self.key_styles, self.key_gestures):
            va, vb = store.get(a), store.get(b)
            if vb is None:
                store.pop(a, None)
            else:
                store[a] = vb
            if va is None:
                store.pop(b, None)
            else:
                store[b] = va
        self._save_config()
        self._dirty = True
        if self.device.connected:
            self.apply_keys()
        return True

    def copy_key(self, key: int) -> bool:
        if not (1 <= key <= KEY_COUNT + 3):      # 16/17/18 是三个导航键，也要能复制
            return False
        self.clipboard = {
            "image": copy.deepcopy(self.key_overrides.get(key)),
            "action": copy.deepcopy(self.key_actions.get(key)),
            "style": copy.deepcopy(self.key_styles.get(key)),
            "gestures": copy.deepcopy(self.key_gestures.get(key)),
        }
        return any(self.clipboard.values())

    def paste_key(self, key: int) -> bool:
        if not self.clipboard or not (1 <= key <= KEY_COUNT + 3):
            return False
        if getattr(self, "_held_hotkeys", None) and key in self._held_hotkeys:
            self._release_held(key)
        for name, store in (("image", self.key_overrides),
                            ("action", self.key_actions),
                            ("style", self.key_styles),
                            ("gestures", self.key_gestures)):
            val = self.clipboard.get(name)
            if val:
                store[key] = copy.deepcopy(val)
            else:
                store.pop(key, None)
        self._save_config()
        self._dirty = True
        if self.device.connected:
            self.apply_keys()
        return True

    def clear_key_all(self, key: int) -> bool:
        if not (1 <= key <= KEY_COUNT + 3):
            return False
        if getattr(self, "_held_hotkeys", None) and key in self._held_hotkeys:
            self._release_held(key)
        self.key_overrides.pop(key, None)
        self.key_actions.pop(key, None)
        self.key_styles.pop(key, None)
        self.key_gestures.pop(key, None)
        if self._drop_orphan_folders():
            self._bind_page()
        self._save_config()
        self._dirty = True
        if self.device.connected:
            self.apply_keys()
        return True

    LONG_PRESS_SEC = 0.5
    DOUBLE_GAP_SEC = 0.3

    def _hold_input(self, key: int, state: int, act: dict) -> None:
        """「按住热键」（长按专用，按住生效、松开结束）：
        单段 `w`  —— 按下时把热键按下不放，松开时抬起（例如长按油门、按住说话）；
        两段 `a | b` —— 按下时打一次 a、松开时打一次 b（例如系统麦克风静音切换热键）。
        """
        raw = str(act.get("keys") or "").strip()
        parts = [p.strip() for p in raw.split("|") if p.strip()]
        if not parts:
            return
        held = getattr(self, "_held_hotkeys", None)
        if held is None:
            held = self._held_hotkeys = {}
        if len(parts) > 1:
            combo = parts[0] if state == 1 else parts[1]
            ok = send_hotkey(combo)
            log(f"按键 {key} → 按住热键 {combo}（{'按下' if state == 1 else '松开'}）" + ("✓" if ok else "✗ 组合键无法识别"))
            return
        combo = parts[0]
        if state == 1:
            if key in held:                       # 没收到上次的松开，先把旧键抬起来
                self._release_held(key)
            ok = hotkey_down(combo)
            if ok:
                held[key] = combo
            log(f"按键 {key} → 按住热键 {combo}（按下）" + ("✓" if ok else "✗ 组合键无法识别"))
        else:
            if held.pop(key, None) is None:
                return
            ok = hotkey_up(combo)
            log(f"按键 {key} → 松开热键 {combo}（抬起）" + ("✓" if ok else "✗ 组合键无法识别"))

    def _release_held(self, key: int) -> None:
        held = getattr(self, "_held_hotkeys", None)
        if not held:
            return
        combo = held.pop(key, None)
        if combo:
            hotkey_up(combo)

    def _release_all_held(self) -> None:
        """场景 / 页码 / 动作变了或程序要退出：把还按着的热键全部抬起来，免得系统里卡键。"""
        held = getattr(self, "_held_hotkeys", None)
        if not held:
            return
        for k in list(held):
            self._release_held(k)

    def _gesture(self, key: int, state: int, g: dict) -> None:
        """设了长按 / 双击的键：长按 ≥0.5 秒触发长按；两次点击间隔 <0.3 秒触发双击；否则是短按。"""
        st = self._press.setdefault(key, {})
        run = lambda act: threading.Thread(target=self._run_action, args=(key, act), daemon=True).start()  # noqa: E731

        def short() -> None:
            run(None)
        if state == 1:
            st["down"] = time.time()
            st["long_fired"] = False
            if g.get("long"):
                down = st["down"]

                def fire_long():
                    if st.get("down") == down and not st.get("released"):
                        st["long_fired"] = True
                        log(f"按键 {key} → 长按")
                        run(g["long"])
                st["released"] = False
                st["long_timer"] = threading.Timer(self.LONG_PRESS_SEC, fire_long)
                st["long_timer"].start()
            return
        st["released"] = True
        down = st.get("down")
        if down:
            held = (time.time() - down) * 1000
            log(f"按键 {key} 松开，按住 {held:.0f}ms（长按阈值 {self.LONG_PRESS_SEC * 1000:.0f}ms）")
        if st.get("long_timer"):
            st["long_timer"].cancel()
        if st.get("long_fired"):
            return
        if g.get("double"):
            pending = st.get("single_timer")
            if pending and pending.is_alive():
                pending.cancel()
                st["single_timer"] = None
                log(f"按键 {key} → 双击")
                run(g["double"])
                return
            st["single_timer"] = threading.Timer(self.DOUBLE_GAP_SEC, short)
            st["single_timer"].start()
        else:
            short()

    def _run_action(self, key: int, act: dict | None = None) -> None:
        act = act if act is not None else self._key_action(key)
        if not act:
            return
        kind = act.get("type") or "launch"

        if kind == "hold":
            # 直接进 _run_action（模拟按键，或把 hold 设成了长按 / 双击）：当作按一下第一段热键
            combo = str(act.get("keys") or "").split("|")[0].strip()
            ok = send_hotkey(combo) if combo else False
            log(f"按键 {key} → 热键 {combo}（单次）" + ("✓" if ok else "✗ 组合键无法识别"))
            return

        if kind == "console":
            msg = self.console_action(str(act.get("op") or ""))
            log(f"按键 {key} → 控制台：{msg}")
            return

        if kind == "folder":
            ok = self.open_folder(str(act.get("page") or ""))
            log(f"按键 {key} → 打开文件夹「{act.get('name')}」" + ("" if ok else "（子页不存在）"))
            return

        if kind == "nav":
            name = act.get("name") or ""
            if name in ("上一灯效页", "下一灯效页"):
                self.effect_page_step(-1 if name == "上一灯效页" else 1)
            elif name in ("上一页", "下一页", "主页", "返回上级"):
                self.add_nav_pages(name)
            elif name == "下一场景":
                self.next_scene()
            elif name == "返回上一场景":
                self.back_scene()
            elif name.startswith("跳到第"):
                digits = "".join(ch for ch in name if ch.isdigit())
                mains = self._main_pages()
                if digits and 0 < int(digits) <= len(mains):
                    self.goto_page(mains[int(digits) - 1])
            else:
                self.broadcast({"type": "nav", "key": key, "name": name})
            log(f"按键 {key} → 导航：{name}")
            return

        if kind == "macro":
            steps = act.get("steps") or []
            threading.Thread(target=self._run_macro, args=(key, steps), daemon=True).start()
            return

        if kind == "media" and act.get("action") in ("brightup", "brightdown"):
            step = 10 if act.get("action") == "brightup" else -10
            self.screen_brightness = max(0, min(100, int(self.screen_brightness) + step))
            self.device.set_screen_brightness(self.screen_brightness)
            self.broadcast({"type": "status", "screenBrightness": self.screen_brightness})
            log(f"按键 {key} → 屏幕亮度 {self.screen_brightness}")
            return

        if kind == "media":
            action = act.get("action", "")
            if action in ("ff", "rw"):
                ok, detail = media_seek(15 if action == "ff" else -15)
                log(f"按键 {key} → 媒体键 {MEDIA_LABELS.get(action, ('', action))[1]} "
                    f"{'✓ ' + detail if ok else '✗ ' + detail}")
                return
            vk = MEDIA_LABELS.get(action, ("", ""))[0]
            ok = bool(vk) and send_hotkey(vk)
            log(f"按键 {key} → 媒体键 {MEDIA_LABELS.get(action, ('', action))[1]} {'✓' if ok else '✗'}")
            return

        if kind == "hotkey":
            combo = act.get("keys", "")
            ok = send_hotkey(combo)
            log(f"按键 {key} → 热键 {combo} {'✓' if ok else '✗ 组合键无法识别'}")
            return

        if kind == "toggle":
            keys = act.get("keys") or []
            if not keys:
                return
            st = int(act.get("state") or 0) % len(keys)
            ok = send_hotkey(keys[st])
            act["state"] = (st + 1) % len(keys)
            log(f"按键 {key} → 双状态热键 {keys[st]}（切到状态 {act['state'] + 1}）{'✓' if ok else '✗'}")
            self._save_config()
            if self.device.connected and 1 <= key <= KEY_COUNT and not self.in_standby:
                self.device.send_image(key, self._render_key(key))
                self.device.refresh()
            self.broadcast({"type": "page", "page": self.page, "pageCount": len(self.pages)})
            return

        if kind == "text":
            ok = type_text(act.get("text", ""), bool(act.get("enter")))
            log(f"按键 {key} → 输入{'密码' if act.get('secret') else '文本'} {'✓' if ok else '✗'}")
            return

        if kind == "mouse":
            ok = mouse_action(act.get("button", "click"), act.get("pos", ""))
            log(f"按键 {key} → {MOUSE_LABELS.get(act.get('button', ''), '鼠标')} {'✓' if ok else '✗'}")
            return

        if kind == "window":
            ok = window_action(act.get("op", ""))
            log(f"按键 {key} → {WINDOW_LABELS.get(act.get('op', ''), '窗口操作')} {'✓' if ok else '✗'}")
            return

        if kind == "close":
            ok = close_target(act.get("target", ""))
            log(f"按键 {key} → 关闭 {act.get('target') or '前台窗口'} {'✓' if ok else '✗'}")
            return

        if kind == "scene":
            name = act.get("scene", "")
            self._scene_history.append(self.current_scene())
            del self._scene_history[:-20]
            ok = self.apply_scene(name)
            self.broadcast({"type": "scene", "name": name, "ok": ok})
            log(f"按键 {key} → 切换场景 {name} {'✓' if ok else '✗'}")
            return

        if kind == "sound":
            path = act.get("path", "")
            if path and os.path.isfile(path):
                self.sound.play(path)
                log(f"按键 {key} → 播放音效 {os.path.basename(path)}")
            else:
                self.sound.stop()
                log(f"按键 {key} → 停止音效")
            return

        if kind == "url":
            url = act.get("url", "")
            if not url:
                return
            try:
                os.startfile(url)
                log(f"按键 {key} → 网页 {url}")
            except Exception as exc:  # noqa: BLE001
                log(f"打开网页失败：{exc}")
            return

        path = act.get("path") or ""
        if not os.path.exists(path):
            log(f"动作路径不存在：{path}")
            return
        try:
            os.startfile(path)  # exe / lnk / 文件夹 / 文档
            log(f"按键 {key} → {os.path.basename(path)}")
        except Exception as exc:  # noqa: BLE001
            log(f"执行失败 {path}: {exc}")

    @staticmethod
    def _parse_macro(raw: str) -> list:
        steps = []
        for line in raw.splitlines():
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            parts = line.split(None, 1)
            op = parts[0].lower()
            val = parts[1].strip() if len(parts) > 1 else ""
            if op in ("delay", "wait"):
                try:
                    steps.append({"op": "delay", "sec": float(val)})
                except ValueError:
                    pass
            elif op in ("hotkey", "key"):
                if val:
                    steps.append({"op": "hotkey", "keys": val})
            elif op == "url":
                if val:
                    steps.append({"op": "url", "url": val})
            elif op in ("text", "type"):
                if val:
                    steps.append({"op": "text", "text": val})
            elif op in ("launch", "open", "run"):
                path = data_path(val)
                if val and os.path.exists(path):
                    steps.append({"op": "launch", "path": path})
        return steps

    def _build_action(self, spec: dict) -> dict | None:
        """界面提交的动作 → 存储格式；内容不合法返回 None。"""
        kind = spec.get("type") or "launch"
        if kind == "nav":
            name = str(spec.get("name") or "")
            return {"type": "nav", "name": name} if name else None
        if kind == "hotkey":
            keys = str(spec.get("keys") or "").strip()
            return {"type": "hotkey", "keys": keys} if keys else None
        if kind == "hold":
            parts = [k.strip() for k in str(spec.get("keys") or "").split("|") if k.strip()]
            if not parts or len(parts) > 2:
                return None
            # 单段：按下不放、松开抬起，允许只有修饰键（ctrl+win 这类）
            if len(parts) == 1:
                if parse_hotkey(parts[0], allow_mod_only=True) is None:
                    return None
            # 两段：按下 / 松开各打一次完整组合键，必须有一个非修饰键
            elif any(parse_hotkey(p) is None for p in parts):
                return None
            return {"type": "hold", "keys": " | ".join(parts)}
        if kind == "toggle":
            keys = [k.strip() for k in str(spec.get("keys") or "").split("|") if k.strip()]
            return {"type": "toggle", "keys": keys[:2], "state": 0} if len(keys) >= 2 else None
        if kind == "media":
            action = str(spec.get("action") or "")
            return {"type": "media", "action": action} if action in MEDIA_LABELS else None
        if kind == "macro":
            raw = str(spec.get("macro") or "")
            steps = self._parse_macro(raw)
            return {"type": "macro", "steps": steps, "macro": raw} if steps else None
        if kind == "url":
            url = str(spec.get("url") or "").strip()
            return {"type": "url", "url": url} if url else None
        if kind == "text":
            text = str(spec.get("text") or "")
            return {"type": "text", "text": text, "enter": bool(spec.get("enter")),
                    "secret": bool(spec.get("secret"))} if text else None
        if kind == "mouse":
            button = str(spec.get("button") or "click")
            return {"type": "mouse", "button": button, "pos": str(spec.get("pos") or "").strip()} \
                if button in MOUSE_LABELS else None
        if kind == "close":
            return {"type": "close", "target": str(spec.get("target") or "").strip()}
        if kind == "window":
            op = str(spec.get("op") or "")
            return {"type": "window", "op": op} if op in WINDOW_LABELS else None
        if kind == "scene":
            name = str(spec.get("scene") or "").strip()
            return {"type": "scene", "scene": name} if name else None
        if kind == "sound":
            path = str(spec.get("path") or "").strip()
            if path and not os.path.isfile(path):
                return None
            return {"type": "sound", "path": path}
        if kind == "console":
            op = str(spec.get("op") or "")
            return {"type": "console", "op": op} if op in CONSOLE_LABELS else None
        raw = str(spec.get("path") or "")
        path = data_path(raw)
        if not raw or not os.path.exists(path):
            return None
        return {"type": "launch", "path": path}

    NAV_DEFAULTS = {16: "上一页", 17: "主页", 18: "下一页"}

    def reset_nav_key(self, key: int) -> bool:
        """把 16/17/18 还原成默认：只保留短按（上一页 / 主页 / 下一页）。"""
        if key not in self.NAV_DEFAULTS:
            return False
        if getattr(self, "_held_hotkeys", None) and key in self._held_hotkeys:
            self._release_held(key)
        spec = {"type": "nav", "name": self.NAV_DEFAULTS[key]}
        layer = self._layer()
        if layer:
            # 时钟场景：还原成该场景类型的默认值
            acts, gs = self._layer_defaults(layer["kind"])
            self._layer_set(key, acts.get(key), "")
            for g in ("long", "double"):
                self._layer_set(key, (gs.get(key) or {}).get(g), g)
            log(f"按键 {key} 已还原为时钟场景默认")
            return True
        self.key_gestures.pop(key, None)
        self.key_actions[key] = dict(spec)
        self._save_config()
        if self.device.connected and not self.in_standby:
            self.device.send_image(key, self._render_key(key))
            self.device.refresh()
        log(f"按键 {key} 已还原默认：{spec['name']}")
        return True

    def set_key_action(self, key: int, spec: dict) -> bool:
        if not (1 <= key <= KEY_COUNT + 3):
            return False
        if spec.get("type") == "folder":
            gesture = spec.get("gesture") if spec.get("gesture") in ("long", "double") else ""
            cur = (self.key_gestures.get(key) or {}).get(gesture) if gesture else self.key_actions.get(key)
            name = str(spec.get("name") or "").strip()[:20] or "文件夹"
            if isinstance(cur, dict) and cur.get("type") == "folder" and self._page_index(cur.get("page", "")) >= 0:
                cur["name"] = name                      # 已经是文件夹：改名
                self.pages[self._page_index(cur["page"])]["name"] = name
                self._save_config()
                return True
            ok = self.create_folder(key, name, gesture).get("ok", False)
            if ok and self._drop_orphan_folders():
                self._bind_page()
            return ok
        action = self._build_action(spec)
        if action is None:
            return False
        gesture = spec.get("gesture")
        if action.get("type") == "hold" and gesture != "long":
            return False                    # 「按住热键」只能设在长按上
        if getattr(self, "_held_hotkeys", None) and key in self._held_hotkeys:
            self._release_held(key)
        if self._layer():
            # 相册 / 灯效场景的按键动作存在场景文件里，不碰底层普通场景
            return self._layer_set(key, action, gesture if gesture in ("long", "double") else "")
        if gesture in ("long", "double"):
            self.key_gestures.setdefault(key, {})[gesture] = action
        else:
            self.key_actions[key] = action
        if self._drop_orphan_folders():           # 原来是文件夹、被换成别的动作：子页一并回收
            self._bind_page()
        self._save_config()
        if self.device.connected and 1 <= key <= KEY_COUNT and not self.in_standby:
            self.device.send_image(key, self._render_key(key))
            self.device.refresh()
        return True

    def clear_key_gesture(self, key: int, gesture: str) -> bool:
        if self._layer():
            return gesture in self._key_gesture(key) and self._layer_set(key, None, gesture)
        g = self.key_gestures.get(key) or {}
        if gesture not in g:
            return False
        g.pop(gesture, None)
        if not g:
            self.key_gestures.pop(key, None)
        if self._drop_orphan_folders():
            self._bind_page()
        self._save_config()
        return True

    def back_scene(self) -> bool:
        while self._scene_history:
            name = self._scene_history.pop()
            if name != self.current_scene():
                ok = self.apply_scene(name)
                self.broadcast({"type": "scene", "name": name, "ok": ok})
                return ok
        return False

    # -- 前台程序自动切换场景 ---------------------------------------------- #
    def _scene_links(self) -> dict:
        """exe 名（小写）→ 场景名。5 秒缓存。"""
        cache = getattr(self, "_links_cache", None)
        if cache and time.time() - cache[0] < 5:
            return cache[1]
        links = {}
        for item in self.list_scenes():
            if item.get("muted"):
                continue
            for app in item.get("apps") or []:
                links.setdefault(app.lower(), item["name"])
        self._links_cache = (time.time(), links)
        return links

    def set_scene_apps(self, name: str, apps) -> bool:
        if name == self.custom_scene_name:
            return False
        path = self._scene_path(name)
        try:
            with open(path, encoding="utf-8-sig") as fh:
                data = json.load(fh)
        except (OSError, ValueError):
            return False
        cleaned = []
        for a in apps or []:
            a = os.path.basename(str(a).strip().strip('"')).lower()
            if a and not a.endswith(".exe"):
                a += ".exe"
            if a and a not in cleaned:
                cleaned.append(a)
        data["apps"] = cleaned
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2)
        self._links_cache = None
        log(f"场景「{name}」关联程序：{', '.join(cleaned) or '（无）'}")
        return True

    def _app_watch_loop(self) -> None:
        """前台切到关联了场景的程序 → 自动切过去；离开 → 切回原来的场景。"""
        while True:
            time.sleep(0.8)
            try:
                self._app_watch_tick(*foreground_app())
            except Exception as exc:  # noqa: BLE001
                log(f"前台程序监测异常：{exc}")
                time.sleep(5)

    def _app_watch_tick(self, exe: str, title: str) -> None:
        if not exe or "M18 控制台" in title:
            return            # 正在用控制台窗口本身，不来回切
        if exe in self.recent_apps:
            self.recent_apps.remove(exe)
        self.recent_apps.appendleft(exe)
        links = self._scene_links()
        target = links.get(exe)
        active = self._canonical_scene(self.active_scene or self.custom_scene_name)
        if target:
            if active != target:
                if not self._auto_scene:
                    self._auto_return = active
                self._auto_scene = target
                self._auto_apply(target, f"前台程序 {exe}")
        elif self._auto_scene and active == self._auto_scene:
            back = self._auto_return or self.custom_scene_name
            self._auto_scene = None
            self._auto_apply(back, "离开关联程序")

    def _auto_apply(self, name: str, why: str) -> None:
        self._auto_applying = True
        try:
            ok = self.apply_scene(name)
        finally:
            self._auto_applying = False
        log(f"自动切换场景 → {name}（{why}）{'✓' if ok else '✗'}")
        self.broadcast({"type": "scene", "name": name, "ok": ok})

    def clear_key_action(self, key: int, gesture: str = "") -> bool:
        if getattr(self, "_held_hotkeys", None) and key in self._held_hotkeys:
            self._release_held(key)
        if gesture in ("long", "double"):
            return self.clear_key_gesture(key, gesture)
        if self._layer():
            return self._key_action(key) is not None and self._layer_set(key, None, "")
        if key not in self.key_actions:
            return False
        self.key_actions.pop(key, None)
        if self._drop_orphan_folders():
            self._bind_page()
        self._save_config()
        return True

    def key_raw_path(self, key: int) -> str | None:
        """返回原始上传文件路径（动图用它做预览，能真正动起来）。"""
        item = self.key_overrides.get(key)
        if not item:
            return None
        path = item.get("file") or ""
        return path if path and os.path.isfile(path) else None

    def key_thumb(self, key: int) -> bytes | None:
        item = self.key_overrides.get(key)
        if not item:
            return None
        jpeg = item["jpeg"] if item["type"] == "image" else item["frames"][item["idx"]][0]
        return jpeg
