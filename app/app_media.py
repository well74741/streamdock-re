"""App 的一部分：按键图片 / 素材、旋转、相册、相册场景、图标库相册分类。

由 server.py 拆出（方法体原样搬过来），App 通过多重继承把它们合在一起。
"""
from __future__ import annotations
import hashlib
import io
import json
import random
import os
import shutil
import subprocess
import threading
import time
import tempfile
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from PIL import Image, ImageDraw, ImageOps

from core import (  # noqa: F401
    ALBUM_TRANSITIONS,
    GIF_CACHE,
    GRID_COLS,
    GRID_ROWS,
    IMAGE_EXTS,
    KEY_COUNT,
    KEY_GAP,
    KEY_SIZE,
    LIB_THUMB_DIR,
    SCENE_DIR,
    UPLOAD_DIR,
    WALLPAPER,
    _inside,
    asset_path,
    log,
)


class MediaMixin:

    def _init_media_render_state(self) -> None:
        # 编码与绘制分开：慢编码不占设备锁；所有整版提交共用绘制锁。
        self._paint_lock = threading.RLock()
        self._media_cache_lock = threading.RLock()
        self._image_source_cache = OrderedDict()
        self._render_perf = {}   # 只记录准备/发送调用耗时，不代表设备物理完成

    @staticmethod
    def _file_stamp(path: str) -> tuple:
        st = os.stat(path)
        return (os.path.normcase(os.path.abspath(path)), st.st_mtime_ns, st.st_size)

    @staticmethod
    def _cache_put(cache, key, value, size: int, budget: int, limit: int) -> None:
        """小型 LRU，按真实像素/字节量限制，超大单项不驻留。"""
        if size > budget:
            return
        cache[key] = (value, size)
        cache.move_to_end(key)
        while len(cache) > limit or sum(entry[1] for entry in cache.values()) > budget:
            cache.popitem(last=False)

    @staticmethod
    def _atomic_gif(out: str, frames: list, durations: list) -> None:
        """发布前写独立临时文件，不让 SDK/并发预览读到半个 GIF。"""
        os.makedirs(os.path.dirname(out), exist_ok=True)
        fd, tmp = tempfile.mkstemp(prefix=".gif-", suffix=".tmp", dir=os.path.dirname(out))
        os.close(fd)
        try:
            frames[0].save(tmp, "GIF", save_all=True, append_images=frames[1:],
                           duration=durations, loop=0, disposal=1, optimize=False)
            os.replace(tmp, out)
        finally:
            if os.path.exists(tmp):
                os.remove(tmp)

    # -- 按键素材 ---------------------------------------------------------- #
    @staticmethod
    def _flat_rgb(img):
        """带透明通道的图先铺黑底再转 RGB（直接 convert 会露出透明区域的杂色）。"""
        if img.mode in ("RGBA", "LA", "P") and (img.mode != "P" or "transparency" in img.info):
            rgba = img.convert("RGBA")
            bg = Image.new("RGBA", rgba.size, (0, 0, 0, 255))
            bg.alpha_composite(rgba)
            return bg.convert("RGB")
        return img.convert("RGB")

    def _load_image_source(self, path: str):
        try:
            key = self._file_stamp(path)
            with self._media_cache_lock:
                cached = self._image_source_cache.get(key)
                if cached:
                    self._image_source_cache.move_to_end(key)
                    return dict(cached[0], file=path, idx=0, next=0.0)
                with Image.open(path) as img:
                    n = int(getattr(img, "n_frames", 1) or 1)
                    if n > 1:
                        frames = []
                        for i in range(min(n, 80)):
                            img.seek(i)
                            frame = ImageOps.fit(self._flat_rgb(img), (KEY_SIZE, KEY_SIZE),
                                                 Image.Resampling.LANCZOS)
                            buf = io.BytesIO()
                            frame.save(buf, "JPEG", quality=70, subsampling=2)
                            dur = int(img.info.get("duration", 100) or 100)
                            frames.append((buf.getvalue(), max(40, min(1000, dur))))
                        # 只共享不可变帧；每个键的 idx/next 独立，不能串播放时钟。
                        data = {"type": "anim", "frames": tuple(frames)}
                        size = sum(len(jpeg) for jpeg, _ in frames)
                    else:
                        static = ImageOps.fit(self._flat_rgb(img), (KEY_SIZE, KEY_SIZE),
                                              Image.Resampling.LANCZOS)
                        buf = io.BytesIO()
                        static.save(buf, "JPEG", quality=90, subsampling=0)
                        data = {"type": "image", "jpeg": buf.getvalue()}
                        size = len(data["jpeg"])
                self._cache_put(self._image_source_cache, key, data, size, 32 * 1048576, 96)
                return dict(data, file=path, idx=0, next=0.0)
        except Exception as exc:  # noqa: BLE001
            log(f"图片读取失败 {path}: {exc}")
            return None

    def set_wallpaper_file(self, path: str) -> bool:
        if not os.path.isfile(path):
            return False
        self.wallpaper_file = path
        self._save_config()
        return self.apply_wallpaper()

    def restore_default_wallpaper(self) -> bool:
        """从校准图等临时画面回到我自己的壁纸，并强制清一次屏去掉残留。"""
        self.preview_mode = "wallpaper"
        if os.path.isfile(WALLPAPER):
            self.wallpaper_file = WALLPAPER
        self._save_config()
        self.device.clear_keys()
        self.device.refresh()
        return self.apply_wallpaper()

    def set_key_image(self, key: int, path: str) -> bool:
        if not (1 <= key <= KEY_COUNT) or not os.path.isfile(path) or getattr(self, "_layer_scene_name", lambda: "")():
            return False                # 相册 / 灯效场景的屏幕被整屏画面占用，按键只能设动作
        data = self._load_image_source(path)
        if data is None:
            return False
        self.key_overrides[key] = data
        act = self.key_actions.get(key)
        if isinstance(act, dict):
            act.pop("noIcon", None)     # 重新设了画面：以后允许自动补回程序图标
        self._save_config()
        self._apply_key(key)
        self.device.refresh()
        return True

    def clear_key(self, key: int) -> bool:
        if key not in self.key_overrides:
            return False
        self.key_overrides.pop(key, None)
        # 用户主动清掉程序键的图片：记一下，重启后不要自动补回图标
        act = self.key_actions.get(key)
        if isinstance(act, dict) and act.get("type") == "launch" and not act.get("noIcon"):
            act["noIcon"] = True
        self._save_config()
        # 以前这里会整屏铺壁纸（像进了待机），只重画这一个键就够了
        if self.device.connected and not self.in_standby:
            self._gif_update_key(key)
            self.device.send_image(key, self._render_key(key))
            self.device.refresh()
        return True

    def _apply_key(self, key: int) -> None:
        self._gif_update_key(key)
        if not self.key_overrides.get(key):
            return
        self.device.send_image(key, self._render_key(key))

    def _keepalive_loop(self) -> None:
        """低频巡检（30 秒）。

        注意：这里**不再**周期性发唤醒包。实测每 30 秒 call 一次 wakeup_screen，
        设备过一阵会进入「灯亮着但画面不再更新」的状态（切场景不同步）。
        唤醒只在真正需要时做一次（启动、按亮/灭、长时间没画过）。
        """
        while True:
            time.sleep(30)
            now = time.time()
            gap = now - getattr(self, "_last_tick", now)
            self._last_tick = now
            try:
                # 这一轮本该只睡 30 秒：实际过去很久，说明电脑刚休眠过。
                # 休眠后 SDK 那条连接常常变成「能发不能收」，灯还亮着但按键没反应。
                if gap > 90:
                    log(f"系统休眠了约 {int(gap / 60)} 分钟，正在恢复按键通道")
                    threading.Thread(target=self._after_resume, daemon=True).start()
                    continue
                if not self.device.connected or self.screen_off or self.yielded:
                    continue
                # 输入通道看门狗：15 分钟一个按键都没有，重订阅一次（比整条重连温和）
                if now - self._last_input_seen > 900:
                    self.device.resubscribe_input()
                    self._last_input_seen = now
                    log("输入通道 15 分钟无事件，已重新订阅按键")
                # 很久没画过（设备可能已睡过去）：叫醒一次再补画，别连发
                if now - self._last_paint > 1800 and now - self._last_wake > 600:
                    self._last_wake = now
                    self.wake_panel()
                    log("30 分钟没画过，发一次唤醒并补画")
                    self.apply_keys("keepalive")
            except Exception:  # noqa: BLE001
                pass

    def _after_resume(self) -> None:
        """电脑从休眠里醒过来之后收拾残局。

        休眠后有两个坑：
        1. SDK 连接常常变成「能发不能收」—— 灯效照写（灯还是对的），但按键读不回来，
           界面上看着「已连接」，按了却没反应；
        2. 设备自己那块屏也睡了 —— 再写图会被丢掉，看着就是「屏幕卡在醒之前那一帧」。
        所以先探活，活着就重发 read 拉回输入通道，再把背光关一下开一下强制重新初始化面板，
        然后整版重推一次、1.5 秒后再补推一次（刚醒的头几帧容易被设备丢掉）。
        探不通（半死连接）就整条断开，交给热插拔线程重连并重推。
        """
        try:
            dev = self.device
            if not dev.connected:
                return
            probe = getattr(dev, "probe_alive", None)
            if not dev.check_present() or (probe is not None and not probe()):
                log("休眠恢复：连接没有回应，重新连接设备")
                dev.mark_lost("休眠恢复后连接无回应")
                self.broadcast({"type": "status", "connected": False})
                return
            dev.resubscribe_input()
            if not self.screen_off:
                # 背光 0 → 原亮度：把设备面板从休眠里蹬一脚，否则推过去的图不刷新
                try:
                    dev.wakeup()
                    dev.set_screen_brightness(0)
                    time.sleep(0.12)
                    dev.set_screen_brightness(self.screen_brightness)
                except Exception:  # noqa: BLE001
                    pass
                time.sleep(0.25)
            if self.screen_off:
                self._blanked = False
                self.blank_screen()
            elif getattr(self, "effect_active", lambda: False)():
                self._restore_display()
            elif self.in_standby:
                self.apply_standby()
            else:
                self._restore_display()
            self._frame_hash = None
            self._dirty = True
            self._last_activity = time.time()
            self._last_input_seen = time.time()
            # 补推：设备刚醒时前面的图可能被吞掉，1.5 秒后再来一遍（不动「上一次画」的时间）
            time.sleep(1.5)
            if self.device.connected and not self.screen_off:
                try:
                    if getattr(self, "effect_active", lambda: False)():
                        self._restore_display()
                    elif self.in_standby:
                        self.apply_standby()
                    else:
                        self._restore_display()
                except Exception:  # noqa: BLE001
                    pass
            log("休眠恢复：按键通道已重新订阅，画面和动图已重推")
            if not (getattr(dev, "firmware", "") or "").strip():
                log("设备上报的固件号是空的：这块屏可能处于异常状态（画面卡住时用设备页的「拔插设备」）")
                self.broadcast({"type": "notice",
                                "text": "设备状态看起来不太对：屏幕要是卡住不动，到设备页点「拔插设备（软件）」。",
                                "ms": 6500})
        except Exception as exc:  # noqa: BLE001
            log(f"休眠恢复处理失败：{exc}")

    def device_instance_id(self) -> str:
        """找 Dock 的 USB 复合设备实例 ID（软件拔插要用）。"""
        try:
            out = subprocess.run(["pnputil", "/enum-devices", "/connected"],
                                 capture_output=True, timeout=15,
                                 creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            # pnputil 的输出会跟着系统语言变，所以不认「Instance ID:」这个标签，
            # 直接在文本里找 USB\VID_6603&PID_1012\<序列号> 这串（标签是本地化的时候也稳）
            text = out.stdout.decode("mbcs", "ignore") + out.stderr.decode("mbcs", "ignore")
            import re as _re
            m = _re.search(r"USB\\VID_6603&PID_1012\\[^\\\s\"',]+", text, _re.IGNORECASE)
            if m:
                return m.group(0)
            log(f"软件拔插：枚举设备时没看到 VID_6603（输出 {len(text)} 字节）")
        except Exception as exc:  # noqa: BLE001
            log(f"软件拔插：枚举设备失败：{exc}")
        return ""

    def usb_reset(self) -> dict:
        """软件拔插：让 Windows 重新枚举这块设备，等于把 USB 线拔了再插。

        设备固件偶尔会卡在「命令收得到、画面不刷新」的状态（睡醒后最常见），
        这种情况普通命令救不回来，只有重新枚举能好。
        """
        import ctypes  # 局部导入：只有这条救援路径用得到

        inst = self.device_instance_id()
        if not inst:
            log("软件拔插：没找到 Dock 的 USB 实例 ID（设备可能已经掉了）")
            return {"ok": False, "error": "没找到设备的 USB 实例 ID"}
        try:
            is_admin = bool(ctypes.windll.shell32.IsUserAnAdmin())
        except Exception:  # noqa: BLE001
            is_admin = False
        log(f"软件拔插：{inst}（管理员={is_admin}）")
        cmd = ["pnputil", "/restart-device", inst]
        try:
            out = subprocess.run(cmd, capture_output=True, timeout=40)
            text = (out.stdout + out.stderr).decode("utf-8", "ignore").strip()
        except Exception as exc:  # noqa: BLE001
            log(f"软件拔插失败：{exc}")
            return {"ok": False, "error": f"执行失败：{exc}"}
        if out.returncode != 0:
            log(f"软件拔插：pnputil 返回 {out.returncode}：{text[:300]}")
            low = text.lower()
            if "denied" in low or "拒绝" in text or "privilege" in low or "权限" in text:
                # 不是管理员：弹一次 UAC，用户点「是」之后由系统重启设备
                log("软件拔插：权限不够，弹一次 UAC 让用户确认")
                try:
                    subprocess.run(["powershell", "-NoProfile", "-Command",
                                    "Start-Process pnputil -ArgumentList "
                                    f"'-restart-device' '{inst}' -Verb RunAs -Wait"],
                                   capture_output=True, timeout=90)
                except Exception as exc:  # noqa: BLE001
                    log(f"软件拔插：提权也没成功：{exc}")
                    return {"ok": False, "error": f"需要管理员权限才能拔插设备：{exc}"}
                text = "已通过管理员权限重启设备"
            else:
                return {"ok": False, "error": text or "重启设备失败"}
        log(f"软件拔插：{inst} 已重启，等设备重新枚举")
        # 等它重新接上（热插拔线程会自动接管并重画）
        for _ in range(24):
            time.sleep(0.5)
            if self.device.connected:
                break
        return {"ok": True, "instance": inst, "message": text, "connected": self.device.connected}

    def hard_recover(self, hard: bool = False) -> dict:
        """画面卡住（推过去的图不刷新，但灯效、按键都正常）时的重手恢复。

        按顺序：停动图 → 清掉所有键图（clearAllIcon）→ 背光 0 → 背光还原 →
        整版重推 + 动图重启。还不行就 hard=True：整条 SDK 连接断开重连
        （重连会重新枚举 HID，等于软拔插一次 USB）。
        """
        dev = self.device
        steps: list[str] = []
        if dev is None or not getattr(dev, "connected", False):
            return {"ok": False, "error": "设备没连上", "steps": steps}
        try:
            self._gif_stop_all()
            steps.append("停动图")
            dev.set_screen_brightness(0)
            steps.append("背光 0")
            time.sleep(0.2)
            dev.clear_keys()
            steps.append("清屏")
            time.sleep(0.2)
            dev.set_screen_brightness(self.screen_brightness)
            steps.append(f"背光 {self.screen_brightness}")
            time.sleep(0.3)
        except Exception as exc:  # noqa: BLE001
            steps.append(f"前置出错：{exc}")
        if hard:
            try:
                dev.disconnect()
                steps.append("断开连接")
                time.sleep(1.2)
                if dev.connect():
                    steps.append("重新连接成功")
                    self._restore_all()
                else:
                    steps.append("重新连接失败")
            except Exception as exc:  # noqa: BLE001
                steps.append(f"重连出错：{exc}")
            log(f"强制恢复画面：{' / '.join(steps)}")
            return {"ok": True, "steps": steps}
        try:
            if self.screen_off:
                self._blanked = False
                self.blank_screen()
                steps.append("重新息屏")
            elif self.in_standby:
                self.apply_standby()
                steps.append("重推待机画面")
            else:
                self.apply_keys()
                self._gif_start_all()
                steps.append("重推 15 个键")
            self._frame_hash = None
            self._dirty = True
        except Exception as exc:  # noqa: BLE001
            steps.append(f"重推出错：{exc}")
        log(f"恢复画面：{' / '.join(steps)}")
        return {"ok": True, "steps": steps}

    def _animation_loop(self) -> None:
        """按键动图：主机侧逐帧推送（设备本身不循环播放）。"""
        last_refresh = 0.0
        while True:
            time.sleep(0.012)
            if getattr(self, "effect_active", lambda: False)():
                continue
            if (not self.device.connected or not self.key_overrides
                    or self.in_standby or self.lighting_only
                    or self.quiet or self.writes_paused or self.yielded
                    or self.screen_off or self._pushing
                    or time.time() < getattr(self, "_anim_pause_until", 0)):
                continue
            now = time.time()
            pushed = 0
            # SDK 原生播放的键不归这里管
            host_keys = [k for k, it in list(self.key_overrides.items())
                         if it.get("type") == "anim" and it.get("frames") and k not in self._gif_active]
            if not host_keys:
                continue
            # 能用 SDK 原生播放就别走「主机推图」：推图走的是和灯带同一条通道，
            # 18 张/秒往里塞会把灯珠的帧挤断（灯效看起来一顿一顿）。
            # 原生播放被停掉后（待机/壁纸/息屏/整屏重画都会 stop），这里负责把它恢复回来。
            if self._gif_allowed():
                now_g = time.time()
                if now_g - self._gif_retry_at > 2.0:
                    self._gif_retry_at = now_g
                    self._gif_start_all()
                if self._gif_active:
                    continue
            # SDK 写图没有回执、也没有背压：所有动图合计每秒最多 20 帧，
            # 超出就丢帧而不是排队，否则积压会拖慢之后的灯光 / 换页 / 切场景
            per_key_fps = max(2.0, 20.0 / len(host_keys))
            min_gap = 1.0 / per_key_fps
            for key in host_keys:
                item = self.key_overrides.get(key)
                if not item or now < item.get("next", 0):
                    continue
                item["idx"] = (item["idx"] + 1) % len(item["frames"])
                jpeg, dur = item["frames"][item["idx"]]
                item["next"] = now + max(min_gap, dur / 1000.0)
                self.device.send_image(key, self._styled_frame(key, jpeg))
                pushed += 1
            if pushed and now - last_refresh >= 0.05:
                self.device.refresh()
                last_refresh = now
                self._anim_pushes += pushed      # 诊断：主机侧推了多少张动图（会占通道）

    def _gap(self, gap: int | None = None) -> int:
        """固定物理间隙；保留参数以兼容旧配置与调用，但不再采用其值。"""
        return KEY_GAP

    def _canvas_size(self, gap: int | None = None) -> tuple[int, int]:
        gap = self._gap(gap)
        cols, rows = (GRID_ROWS, GRID_COLS) if self.rotation % 180 else (GRID_COLS, GRID_ROWS)
        return (
            cols * KEY_SIZE + (cols - 1) * gap,
            rows * KEY_SIZE + (rows - 1) * gap,
        )

    def _cell_slot(self, col: int, row: int, rotation: int | None = None) -> tuple[int, int]:
        """把「默认朝向」的键位换算成「旋转后」画面里的位置。"""
        rot = (self.rotation if rotation is None else rotation) % 360
        if rot == 90:
            return GRID_ROWS - 1 - row, col
        if rot == 180:
            return GRID_COLS - 1 - col, GRID_ROWS - 1 - row
        if rot == 270:
            return row, GRID_COLS - 1 - col
        return col, row

    def _calibration_source(self) -> Image.Image:
        """校准图案：斜线连续、圆不扁 = 间隙补偿正确。"""
        gap = self._gap()
        w, h = self._canvas_size()
        pitch = KEY_SIZE + gap
        cols, rows = (GRID_ROWS, GRID_COLS) if self.rotation % 180 else (GRID_COLS, GRID_ROWS)
        img = Image.new("RGB", (w, h), (14, 17, 23))
        d = ImageDraw.Draw(img)
        for c in range(cols):
            for r in range(rows):
                x, y = c * pitch, r * pitch
                d.rectangle([x + 1, y + 1, x + KEY_SIZE - 2, y + KEY_SIZE - 2],
                            outline=(46, 56, 72), width=1)
        d.line([(0, 0), (w, h)], fill=(80, 200, 255), width=2)
        d.line([(w, 0), (0, h)], fill=(255, 120, 90), width=2)
        radius = min(w, h) * 0.36
        cx, cy = w / 2, h / 2
        d.ellipse([cx - radius, cy - radius, cx + radius, cy + radius],
                  outline=(255, 255, 255), width=2)
        d.line([(0, cy), (w, cy)], fill=(120, 255, 170), width=1)
        return img

    def _canvas(self, mode: str | None = None) -> Image.Image | None:
        """当前要显示的画面，尺寸 = 含缝隙的总画布。支持填充方式 / 缩放 / 位移。"""
        w, h = self._canvas_size()
        mode = mode or self.preview_mode
        if mode == "calibration":
            return self._calibration_source()
        try:
            src = Image.open(self.wallpaper_file).convert("RGB")
        except Exception as exc:  # noqa: BLE001
            log(f"壁纸处理失败：{exc}")
            return None
        return self._fit_canvas(src, w, h)

    def _fit_canvas(self, src: Image.Image, w: int, h: int, zoom_offset: bool = True,
                    fit: str | None = None, zoom: float | None = None,
                    dim: int | None = None) -> Image.Image:
        """壁纸和相册共用的铺放：填充 / 完整 / 拉伸 + 缩放（壁纸还有拖动位移）+ 待机亮度。"""
        zoom = max(0.2, min(4.0, float(self.wallpaper_zoom if zoom is None else zoom)))
        tw, th = max(1, int(w * zoom)), max(1, int(h * zoom))
        fit = fit or self.wallpaper_fit
        if fit == "fill":
            scaled = src.resize((tw, th), Image.Resampling.LANCZOS)
        elif fit == "contain":
            base = ImageOps.pad(src, (w, h), color=(0, 0, 0),
                                method=Image.Resampling.LANCZOS)
            scaled = base.resize((tw, th), Image.Resampling.LANCZOS)
        else:
            scaled = ImageOps.fit(src, (tw, th), Image.Resampling.LANCZOS)

        canvas = Image.new("RGB", (w, h), (0, 0, 0))
        x = (w - scaled.width) // 2 + (int(self.wallpaper_ox) if zoom_offset else 0)
        y = (h - scaled.height) // 2 + (int(self.wallpaper_oy) if zoom_offset else 0)
        canvas.paste(scaled, (x, y))
        # 待机画面单独调暗（不影响按键画面的屏幕亮度）
        dim = max(0, min(100, int(self.standby_brightness if dim is None else dim)))
        if dim < 100:
            k = dim / 100.0
            canvas = canvas.point(lambda v: int(v * k))
        return canvas

    def _canvas_key(self):
        try:
            mtime = os.path.getmtime(self.wallpaper_file or "")
        except OSError:
            mtime = 0
        return (
            self.wallpaper_file, mtime, KEY_GAP, self.wallpaper_zoom,
            self.wallpaper_ox, self.wallpaper_oy, self.wallpaper_fit,
            self.wallpaper_flip, self.rotation, "calibration" if self.preview_mode == "calibration" else "wp",
            self.standby_brightness,
        )

    def canvas_png(self) -> bytes | None:
        """壁纸卡片的预览：相册播放时也显示壁纸本身。"""
        key = self._canvas_key()
        cached = getattr(self, "_canvas_cache", None)
        if cached and cached[0] == key:
            return cached[1]
        canvas = self._canvas("calibration" if self.preview_mode == "calibration" else "wallpaper")
        if canvas is None:
            return None
        buf = io.BytesIO()
        canvas.save(buf, "PNG", compress_level=1)
        data = buf.getvalue()
        self._canvas_cache = (key, data)
        return data

    def apply_wallpaper(self) -> bool:
        self.preview_mode = "wallpaper"
        self.in_standby = True
        return self._push_canvas("壁纸")

    def apply_calibration(self) -> bool:
        self.preview_mode = "calibration"
        self._calib_until = time.time() + 60
        threading.Timer(20.0, self._end_calibration).start()
        return self._push_canvas("校准图")

    def _end_calibration(self) -> None:
        """校准图只是临时画面，到点无条件回到壁纸。"""
        if self.preview_mode == "calibration":
            self.preview_mode = "wallpaper"
            self.apply_wallpaper()

    def _push_canvas(self, note: str) -> bool:
        if getattr(self, "effect_active", lambda: False)():
            return False
        with self._paint_lock:
            return self._push_canvas_locked(note)

    def _push_canvas_locked(self, note: str) -> bool:
        """把画布按固定间隙切块，逐键写入设备。"""
        if getattr(self, "effect_active", lambda: False)():
            return False
        if not self.device.connected or self.writes_paused or self.quiet or self.lighting_only or self.yielded:
            return False
        if self.screen_off:
            return False
        try:
            self.device.set_screen_brightness(self.screen_brightness)
            time.sleep(0.06)
        except Exception:  # noqa: BLE001
            pass
        canvas = self._canvas()
        if canvas is None:
            return False
        self._gif_stop_all()
        gap = self._gap()
        pitch = KEY_SIZE + gap
        ok = True
        self._pushing = True          # 图片传输期间暂停灯效写入，避免数据包互相穿插
        try:
            self.device.clear_queue()
            self._clear_screen()
            for key in range(1, KEY_COUNT + 1):
                col = (key - 1) % GRID_COLS
                row_from_bottom = (key - 1) // GRID_COLS
                row_top = row_from_bottom if self.wallpaper_flip else (GRID_ROWS - 1 - row_from_bottom)
                slot_col, slot_row = self._cell_slot(col, row_top)
                left = slot_col * pitch
                top = slot_row * pitch
                tile = canvas.crop((left, top, left + KEY_SIZE, top + KEY_SIZE))
                buf = io.BytesIO()           # 方向由设备层统一转（DeviceWS.image_rotation）
                tile.save(buf, "JPEG", quality=88, subsampling=0)
                if not self.device.send_image(key, buf.getvalue()):
                    ok = False
            self.device.refresh()
        finally:
            self._pushing = False
        self._last_paint = time.time()
        w, h = canvas.size
        log(f"{note}已铺满 {KEY_COUNT} 键（间隙补偿 {gap}px，画布 {w}×{h}，旋转 {self.rotation}°）"
            + ("" if ok else "  ⚠ 有按键写入失败"))
        return ok

    # -- 旋转 ---------------------------------------------------------------- #
    def set_rotation(self, value: int) -> bool:
        rot = value % 360
        self.rotation = rot if rot in (0, 90, 180, 270) else 0
        self.device.image_rotation = self.rotation
        self._num_cache.clear()
        self._gif_active = {}
        self._save_config()
        if getattr(self, "effect_active", lambda: False)():
            self.effect_repaint()  # 差分模式下静止的屏幕也需要按新方向重发
            return True
        if self.preview_mode == "calibration":
            return self.apply_calibration()
        if self.in_standby:
            return self.apply_standby()
        threading.Thread(target=self.apply_keys, daemon=True).start()
        return True

    # -- 相册 ------------------------------------------------------------------ #

    # 相册数据源：在放相册场景时用场景自己的，否则用待机相册（全局设置）









    # -- 相册场景：一个场景 = 一组图片 + 过渡设置，存在场景文件里 --------------- #









    # -- 图标库的「相册」分类 -------------------------------------------- #





    def pick_program(self) -> str:
        """弹一个「选择程序」窗口（服务端在本机弹，浏览器拿不到真实路径）。"""
        script = (
            "Add-Type -AssemblyName System.Windows.Forms;"
            "Add-Type -AssemblyName System.Drawing;"
            "$o=New-Object System.Windows.Forms.Form;"
            "$o.TopMost=$true; $o.ShowInTaskbar=$false; $o.FormBorderStyle='None';"
            "$o.StartPosition='CenterScreen'; $o.Size=New-Object System.Drawing.Size(1,1);"
            "$o.Show();"
            "$d=New-Object System.Windows.Forms.OpenFileDialog;"
            "$d.Title='选择要绑定的程序（.exe / 快捷方式）';"
            "$d.Filter='程序 (*.exe;*.lnk;*.bat;*.cmd)|*.exe;*.lnk;*.bat;*.cmd|所有文件 (*.*)|*.*';"
            "$d.CheckFileExists=$true;"
            "if($d.ShowDialog($o) -eq 'OK'){ $d.FileName };"
            "$o.Close()"
        )
        try:
            out = subprocess.run(["powershell", "-NoProfile", "-STA", "-Command", script],
                                 capture_output=True, text=True, timeout=300)
            return (out.stdout or "").strip()
        except Exception as exc:  # noqa: BLE001
            log(f"打开选择程序窗口失败：{exc}")
            return ""

    def _lnk_target_bytes(self, data: bytes) -> str:
        """从 .lnk 的字节里解析目标程序路径（先按结构读，再退化成字符串扫描）。"""
        if not data or len(data) < 0x4C:
            return ""
        import struct
        cands: list[str] = []
        flags = 0
        try:
            flags = struct.unpack_from("<I", data, 0x14)[0]
            pos = 0x4C
            if flags & 0x1:                         # HasLinkTargetIDList
                idl = struct.unpack_from("<H", data, pos)[0]
                pos += 2 + idl
            if flags & 0x2 and pos + 0x1C <= len(data):   # HasLinkInfo
                _li_size, li_hdr, li_flags = struct.unpack_from("<III", data, pos)
                if li_flags & 0x1:                  # VolumeIDAndLocalBasePath
                    base_off = struct.unpack_from("<I", data, pos + 16)[0]
                    start = pos + base_off
                    end = data.find(b"\x00", start)
                    if 0 < start < len(data) and end > start:
                        try:
                            cands.append(data[start:end].decode("mbcs", "ignore"))
                        except Exception:             # noqa: BLE001
                            pass
                    if li_hdr >= 0x24 and pos + 0x20 <= len(data):
                        uni_off = struct.unpack_from("<I", data, pos + 28)[0]
                        if uni_off:
                            start = pos + uni_off
                            end = start
                            while end + 1 < len(data) and data[end:end + 2] != b"\x00\x00":
                                end += 2
                            if end > start:
                                cands.append(data[start:end].decode("utf-16-le", "ignore"))
        except Exception:                             # noqa: BLE001
            pass
        # 兜底：有些安装器写的快捷方式不规范，直接扫「X:\...\xxx.exe」这种串
        import re as _re
        pat = _re.compile(r"[A-Za-z]:\\[^\x00:*?\"<>|\r\n]{1,240}?\.(?:exe|com|bat|cmd)", _re.I)
        for enc in ("utf-16-le", "mbcs"):
            try:
                blob = data.decode(enc, "ignore")
            except Exception:                         # noqa: BLE001
                continue
            cands.extend(m.group(0) for m in pat.finditer(blob))
        for c in cands:
            p = os.path.expandvars(c.strip().strip('"'))
            if p and os.path.isfile(p):
                return p
        return ""

    def _program_roots(self) -> list[str]:
        roots = []
        for env in ("ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "APPDATA"):
            p = os.environ.get(env)
            if p:
                roots.append(p)
        local = os.environ.get("LOCALAPPDATA")
        if local:
            roots.append(os.path.join(local, "Programs"))
        sysroot = os.environ.get("SystemRoot")
        if sysroot:
            roots.extend([os.path.join(sysroot, "System32"), os.path.join(sysroot, "SysWOW64")])
        home = os.path.expanduser("~")
        for name in ("Desktop", "Downloads", "OneDrive\\Desktop", "OneDrive\\桌面", "桌面"):
            roots.append(os.path.join(home, name))
        out = []
        for r in roots:
            if os.path.isdir(r) and r not in out:
                out.append(r)
        return out

    def _find_program(self, name: str, size: int = 0) -> str:
        """在常见目录里按「文件名（+ 大小）」找程序，找不到再让用户选。"""
        want = os.path.basename(name or "").lower()
        if not want:
            return ""
        deadline = time.time() + 6.0
        skip = {"$recycle.bin", "system volume information", "winsxs", "node_modules",
                "__pycache__", ".git", "temp", "tmp", "cache", "cache2", "crashdumps",
                "installer", "packages"}
        hits: list[str] = []
        for root in self._program_roots():
            if len(hits) >= 8 or time.time() > deadline:
                break
            for dirpath, dirnames, filenames in os.walk(root):
                if len(hits) >= 8 or time.time() > deadline:
                    break
                dirnames[:] = [d for d in dirnames if d.lower() not in skip]
                for fn in filenames:
                    if fn.lower() != want:
                        continue
                    fp = os.path.join(dirpath, fn)
                    try:
                        if size and os.path.getsize(fp) != size:
                            continue
                    except OSError:
                        continue
                    hits.append(fp)
                    if len(hits) >= 8:
                        break
        if not hits:
            return ""
        hits.sort(key=lambda p: (0 if "\\program files" in p.lower() else 1, len(p)))
        return hits[0]

    def resolve_program(self, name: str, size: int = 0, data: bytes | None = None,
                        path: str = "") -> dict:
        """尽量把拖进来的程序 / 快捷方式解析成真实路径，省掉让用户再选一次。"""
        hint = (path or "").strip().strip('"')
        if hint and os.path.isfile(hint):
            return {"ok": True, "path": hint, "how": "drop"}
        base = os.path.basename((name or "").strip())
        is_lnk = base.lower().endswith(".lnk")
        if data and is_lnk:
            tgt = self._lnk_target_bytes(data)
            if tgt:
                return {"ok": True, "path": tgt, "how": "shortcut"}
        if is_lnk:
            for root in self._program_roots():
                cand = os.path.join(root, base)
                if not os.path.isfile(cand):
                    continue
                try:
                    with open(cand, "rb") as fh:
                        tgt = self._lnk_target_bytes(fh.read())
                except OSError:
                    tgt = ""
                if not tgt:
                    tgt = self._lnk_target(cand)      # 退回到 PowerShell 解析
                if tgt and os.path.isfile(tgt):
                    return {"ok": True, "path": tgt, "how": "shortcut"}
        if not is_lnk:
            hit = self._find_program(base, size)
            if hit:
                return {"ok": True, "path": hit, "how": "search"}
        return {"ok": False, "error": "没找到这个程序的位置"}

    def program_icon(self, path: str, size: int = 64) -> str | None:
        """取程序 / 快捷方式的图标，存成 PNG 缓存。"""
        # 网络路径（\\主机\共享）和设备路径（\\?\、\\.\）一律不碰：
        # 访问它们会让 Windows 自动把本机账号的 NTLM 凭据发给对方
        if not path or path.replace("/", "\\").startswith("\\\\") or not os.path.isfile(path):
            return None
        try:
            import ctypes
            from ctypes import wintypes
        except Exception:  # noqa: BLE001
            return None
        try:
            mtime = int(os.path.getmtime(path))
        except OSError:
            mtime = 0
        stem = "".join(ch for ch in os.path.basename(path) if ch.isalnum() or ch in ".-_")[:40]
        os.makedirs(LIB_THUMB_DIR, exist_ok=True)
        dst = os.path.join(LIB_THUMB_DIR, f"icon-{stem}-{mtime}-{size}.png")
        if os.path.isfile(dst):
            return dst

        class SHFILEINFO(ctypes.Structure):
            _fields_ = [("hIcon", ctypes.c_void_p), ("iIcon", ctypes.c_int),
                        ("dwAttributes", wintypes.DWORD),
                        ("szDisplayName", wintypes.WCHAR * 260),
                        ("szTypeName", wintypes.WCHAR * 80)]

        class BITMAPINFOHEADER(ctypes.Structure):
            _fields_ = [("biSize", wintypes.DWORD), ("biWidth", ctypes.c_long),
                        ("biHeight", ctypes.c_long), ("biPlanes", wintypes.WORD),
                        ("biBitCount", wintypes.WORD), ("biCompression", wintypes.DWORD),
                        ("biSizeImage", wintypes.DWORD), ("biXPelsPerMeter", ctypes.c_long),
                        ("biYPelsPerMeter", ctypes.c_long), ("biClrUsed", wintypes.DWORD),
                        ("biClrImportant", wintypes.DWORD)]

        class BITMAPINFO(ctypes.Structure):
            _fields_ = [("bmiHeader", BITMAPINFOHEADER), ("bmiColors", wintypes.DWORD * 3)]

        hicon = None
        try:
            shell32 = ctypes.windll.shell32
            user32 = ctypes.windll.user32
            gdi32 = ctypes.windll.gdi32
            # 64 位 HICON/HDC/HBITMAP 句柄：不声明 argtypes 会被当成有符号 int，部分程序句柄高位为 1 时溢出
            P = ctypes.c_void_p
            shell32.SHGetFileInfoW.argtypes = [ctypes.c_wchar_p, wintypes.DWORD, ctypes.c_void_p,
                                               wintypes.UINT, wintypes.UINT]
            shell32.SHGetFileInfoW.restype = ctypes.c_size_t
            user32.GetDC.argtypes = [P]
            user32.GetDC.restype = P
            user32.ReleaseDC.argtypes = [P, P]
            user32.ReleaseDC.restype = ctypes.c_int
            user32.DrawIconEx.argtypes = [P, ctypes.c_int, ctypes.c_int, P, ctypes.c_int, ctypes.c_int,
                                          wintypes.UINT, P, wintypes.UINT]  # hdc,x,y,hicon,w,h,istep,brush,flags
            user32.DrawIconEx.restype = ctypes.c_int
            user32.DestroyIcon.argtypes = [P]
            user32.DestroyIcon.restype = ctypes.c_int
            gdi32.CreateCompatibleDC.argtypes = [P]
            gdi32.CreateCompatibleDC.restype = P
            gdi32.CreateDIBSection.argtypes = [P, ctypes.c_void_p, wintypes.UINT,
                                               ctypes.c_void_p, P, wintypes.DWORD]
            gdi32.CreateDIBSection.restype = P
            gdi32.SelectObject.argtypes = [P, P]
            gdi32.SelectObject.restype = P
            gdi32.DeleteObject.argtypes = [P]
            gdi32.DeleteObject.restype = ctypes.c_int
            gdi32.DeleteDC.argtypes = [P]
            gdi32.DeleteDC.restype = ctypes.c_int
            info = SHFILEINFO()
            SHGFI_ICON, SHGFI_LARGEICON = 0x100, 0x0
            if not shell32.SHGetFileInfoW(path, 0, ctypes.byref(info),
                                          ctypes.sizeof(info), SHGFI_ICON | SHGFI_LARGEICON):
                return None
            hicon = info.hIcon & 0xFFFFFFFFFFFFFFFF
            if not hicon:
                return None
            bmi = BITMAPINFO()
            bmi.bmiHeader.biSize = ctypes.sizeof(BITMAPINFOHEADER)
            bmi.bmiHeader.biWidth = size
            bmi.bmiHeader.biHeight = -size
            bmi.bmiHeader.biPlanes = 1
            bmi.bmiHeader.biBitCount = 32
            bmi.bmiHeader.biCompression = 0
            hdc = user32.GetDC(None)
            memdc = gdi32.CreateCompatibleDC(hdc)
            bits = ctypes.c_void_p()
            hbmp = gdi32.CreateDIBSection(hdc, ctypes.byref(bmi), 0, ctypes.byref(bits), None, 0)
            old = gdi32.SelectObject(memdc, hbmp)
            ctypes.memset(bits, 0, size * size * 4)
            user32.DrawIconEx(memdc, 0, 0, hicon, size, size, 0, None, 3)
            raw = ctypes.string_at(bits, size * size * 4)
            gdi32.SelectObject(memdc, old)
            gdi32.DeleteObject(hbmp)
            gdi32.DeleteDC(memdc)
            user32.ReleaseDC(None, hdc)
            im = Image.frombuffer("RGBA", (size, size), raw, "raw", "BGRA", 0, 1)
            if im.getchannel("A").getextrema()[1] == 0:
                im = im.convert("RGB").convert("RGBA")
            bg = Image.new("RGBA", (size, size), (0, 0, 0, 255))
            bg.alpha_composite(im)
            bg.convert("RGB").save(dst, "PNG")
            return dst
        except Exception as exc:  # noqa: BLE001
            log(f"取程序图标失败：{exc}")
            return None
        finally:
            try:
                if hicon:
                    user32.DestroyIcon(hicon)
            except Exception:  # noqa: BLE001
                pass

    def _persist_program_icon(self, path: str) -> str | None:
        """把程序图标从临时缓存存进上传目录（按内容哈希命名），重启后还能按文件名找回来。"""
        cached = self.program_icon(path)
        if not cached or not os.path.isfile(cached):
            return None
        try:
            with open(cached, "rb") as fh:
                data = fh.read()
        except OSError:
            return None
        if not data:
            return None
        name = f"prog_{hashlib.sha1(data).hexdigest()[:16]}.png"
        dst = os.path.join(UPLOAD_DIR, name)
        if os.path.isfile(dst):
            return dst
        try:
            os.makedirs(UPLOAD_DIR, exist_ok=True)
            tmp = dst + ".tmp"
            with open(tmp, "wb") as fh:
                fh.write(data)
            os.replace(tmp, dst)
        except OSError as exc:
            log(f"保存程序图标失败：{exc}")
            return None
        return dst

    def _restore_program_icons(self) -> bool:
        """给只有启动动作、没有图片的键补回程序图标。

        旧版本把图标只存在 cache/lib-thumb 里，配置里记的又是临时文件名，
        重启后 _load_config 找不到文件就把图标丢了。这里按动作里的程序路径重新取一次。
        """
        changed = False
        for page in self.pages:
            images = page.get("images")
            actions = page.get("actions")
            if not isinstance(images, dict) or not isinstance(actions, dict):
                continue
            for key, spec in list(actions.items()):
                try:
                    k = int(key)
                except (TypeError, ValueError):
                    continue
                if k in images or not isinstance(spec, dict) or spec.get("type") != "launch" or spec.get("noIcon"):
                    continue
                path = str(spec.get("path") or "")
                if not path or not os.path.isfile(path):
                    continue
                icon = self._persist_program_icon(path)
                if not icon:
                    continue
                data = self._load_image_source(icon)
                if data:
                    images[k] = data
                    changed = True
        return changed

    def bind_program(self, key: int, path: str) -> dict:
        """把程序 / 快捷方式绑到按键上，并尽量用它的图标当按键画面。"""
        p = (path or "").strip().strip('"')
        if not p or not os.path.isfile(p):
            return {"ok": False, "error": "找不到这个文件"}
        if not self.set_key_action(key, {"type": "launch", "path": p}):
            return {"ok": False, "error": "绑定失败"}
        icon = self._persist_program_icon(p)
        if icon:
            self.set_key_image(key, icon)
        self._save_config()
        return {"ok": True, "name": os.path.basename(p), "icon": bool(icon)}
