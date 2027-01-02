const $ = (sel, root = document) => root.querySelector(sel);
const KEY_GAP = 27; // 壁纸和待机画面共用的固定物理间隙补偿

const MODE_NAMES = {
  solid: "常亮", rainbow: "彩虹", breathe: "呼吸",
  chase: "流光", ripple: "涟漪", custom: "自定义", off: "关闭",
};

const MODE_DESC = {
  solid: "整圈灯珠显示同一颜色，颜色取自下方色板。",
  rainbow: "色相沿灯圈循环流动，速度由「速度」控制。",
  breathe: "当前颜色整体明暗呼吸。",
  chase: "单点亮光沿灯圈追逐移动。",
  ripple: "按下按键时，从按键位置向四周扩散一圈涟漪光。",
  custom: "在灯圈上按住拖动逐颗上色，再涂一次覆盖。",
  off: "关闭灯带。",
};

const SWATCHES = [
  "#ff3b30", "#ff9500", "#ffcc00", "#34c759",
  "#00c7be", "#00aaff", "#5e5ce6", "#af52de",
  "#ff2d55", "#ffffff", "#8e8e93", "#0a84ff",
];

const NAV_PRESETS = [
  "上一页", "下一页", "主页", "下一场景",
  "左选", "确认", "右选",
  "参数-", "参数+", "音量-", "音量+", "无",
];

/* ------------------------------------------------------------------ 几何 */
const RING_W = 1000;
const RING_H = 740;

function ringPositions() {
  // 矩形环：左右各 6 颗（含四角）、上下各 5 颗，共 22
  const L = 70, R = 930, T = 70, B = 690;
  const pitchX = (R - L) / 6;
  const spanY = B - T;
  const pts = [];
  for (let i = 0; i < 6; i++) pts.push([L, T + (spanY * i) / 5]);
  for (let i = 1; i <= 5; i++) pts.push([L + pitchX * i, B]);
  for (let i = 0; i < 6; i++) pts.push([R, B - (spanY * i) / 5]);
  for (let i = 1; i <= 5; i++) pts.push([R - pitchX * i, T]);
  // 正面两颗与导航键：跟 5 号灯珠同一高度，横向间隔与环上一致
  pts.push([213, 566]);
  pts.push([787, 566]);
  return pts.map(([x, y]) => [(x / RING_W) * 100, (y / RING_H) * 100]);
}

const RING_POSITIONS = ringPositions();
const BUTTON_POSITIONS = [[350, 566], [500, 566], [650, 566]];

let state = null;
let currentColor = "#00aaff";
let ledBrightness = 100;
let painting = false;
let localCustom = Array.from({ length: 24 }, () => [0, 0, 0]);
let segments = [];
let lastFrame = null;
let selectedKey = null;
let pickMode = null;

/* ------------------------------------------------------------------ 工具 */
async function post(url, body) {
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
  } catch (err) {
    // 服务没响应（刚退出 / 重启中）：给个提示，别让一堆 await 静默挂掉
    if (!post._warned) {
      post._warned = true;
      setTimeout(() => { post._warned = false; }, 5000);
      try { toast("连不上控制台服务，稍后再试", 2200); } catch (_) { /* ignore */ }
    }
    return { ok: false, error: String(err) };
  }
  return res.json().catch(() => ({ ok: res.ok }));
}

/* 用户正在操作的输入框 / 滑杆：服务器推过来的状态不要把它改回旧值
   （以前拖滑杆会来回跳、输入标题会丢字，中文输入法组字时也会被打断） */
const busyUntil = new WeakMap();
function markBusy(el, ms = 800) {
  if (el) busyUntil.set(el, Date.now() + ms);
}
function isBusy(el) {
  if (!el) return false;
  if (document.activeElement === el && (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && el.type !== "range"))) {
    return true;                                  // 文本框正在输入
  }
  return (busyUntil.get(el) || 0) > Date.now();   // 刚拖过 / 刚改过
}
function setVal(el, v) {
  if (el && !isBusy(el) && String(el.value) !== String(v)) el.value = v;
}
document.addEventListener("input", (e) => markBusy(e.target), true);
document.addEventListener("pointerdown", (e) => { if (e.target?.type === "range") markBusy(e.target, 3000); }, true);
document.addEventListener("pointerup", (e) => { if (e.target?.type === "range") markBusy(e.target, 600); }, true);

/* KeyboardEvent.code → 后端 send_hotkey 认识的键名；修饰键本身返回 null */
const CODE_NAMES = {
  Space: "space", Enter: "enter", NumpadEnter: "enter", Tab: "tab", Backspace: "backspace",
  Delete: "delete", Insert: "insert", Home: "home", End: "end",
  PageUp: "pageup", PageDown: "pagedown",
  ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right",
  Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Backslash: "\\",
  Semicolon: ";", Quote: "'", Comma: ",", Period: ".", Slash: "/", Backquote: "`",
  PrintScreen: "printscreen", Pause: "pause", CapsLock: "capslock",
  ContextMenu: "apps", NumLock: "numlock", ScrollLock: "scrolllock",
  NumpadMultiply: "num*", NumpadAdd: "num+", NumpadSubtract: "num-",
  NumpadDecimal: "num.", NumpadDivide: "num/",
};

function codeToKeyName(code) {
  if (!code) return null;
  if (CODE_NAMES[code]) return CODE_NAMES[code];
  let m;
  if ((m = code.match(/^Key([A-Z])$/))) return m[1].toLowerCase();
  if ((m = code.match(/^Digit(\d)$/))) return m[1];
  if ((m = code.match(/^Numpad(\d)$/))) return `num${m[1]}`;
  if ((m = code.match(/^F(\d{1,2})$/)) && Number(m[1]) <= 24) return `f${m[1]}`;
  return null;   // Control/Shift/Alt/Meta 等修饰键，或不支持的键
}

function throttle(fn, wait = 60) {
  let last = 0, timer = null, pending = null;
  return (...args) => {
    pending = args;
    const now = Date.now();
    if (now - last >= wait) { last = now; fn(...args); }
    else if (!timer) {
      timer = setTimeout(() => {
        timer = null; last = Date.now(); fn(...pending);
      }, wait - (now - last));
    }
  };
}

// 灯光设置区在灯效场景里也照常可用：外圈灯珠的灯效（如数字时钟）会沿用这里的设置。
const pushLighting = throttle((patch) => { post("/api/lighting", patch); }, 70);
const sendCustom = throttle(() => { post("/api/lighting/custom", { colors: localCustom }); }, 140);

function hexToRgb(hex) {
  const h = String(hex || "").replace("#", "");
  if (h.length !== 6) return [0, 0, 0];
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function readAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = reject;
    fr.readAsDataURL(file);
  });
}

async function upload(file, rel) {
  const dataUrl = await readAsDataURL(file);
  const r = await post("/api/upload", { name: file.name, dataUrl, rel: rel || "" });
  if (!r.ok) throw new Error(r.error || "上传失败");
  return r;
}

function toast(msg, ms = 2200) {
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.classList.add("show"), 10);
  setTimeout(() => {
    el.classList.remove("show");
    setTimeout(() => el.remove(), 300);
  }, ms);
}

/* ------------------------------------------------------------------ 浏览器硬化 */
function hardenBrowser() {
  const noDefault = (e) => { e.preventDefault(); return false; };
  const isEl = (t) => t instanceof Element;
  const noMouseButton = (e) => { if (e.button !== 0) e.preventDefault(); };

  document.addEventListener("contextmenu", (e) => {
    if (isEl(e.target) && e.target.closest(".ring-board .cell, .ring-btn, .key-menu, #sel-thumb, .lib-menu")) return;
    e.preventDefault();
  }, { capture: true });
  document.addEventListener("selectstart", (e) => {
    // 输入框里要能正常用鼠标拖选 / Ctrl+A 全选，否则快捷键和路径改起来很别扭
    if (isEl(e.target) && e.target.closest("input, textarea")) return;
    e.preventDefault();
    return false;
  }, { capture: true });
  document.addEventListener("dragstart", (e) => {
    // 右键按住时不启动任何原生拖动；其余只允许显式标记 draggable 的元素
    if (rightHeld || (e.buttons & 2)) { e.preventDefault(); return; }
    if (!(isEl(e.target) && e.target.closest("[draggable='true']"))) e.preventDefault();
  }, { capture: true });
  document.addEventListener("drag", (e) => {
    if (rightHeld || (e.buttons & 2)) e.preventDefault();
  }, { capture: true });
  document.addEventListener("auxclick", noDefault, { capture: true });
  ["pointerdown", "pointerup", "mousedown", "mouseup"].forEach((type) => {
    document.addEventListener(type, noMouseButton, { capture: true });
  });
  // 右键按住拖动：不给浏览器留任何「拖动 / 选区 / 自动滚动 / 拖放搜索」的机会
  let rightHeld = false;
  document.addEventListener("pointerdown", (e) => {
    if (e.button !== 2) return;
    rightHeld = true;
    e.preventDefault();
    document.body.classList.add("no-select");
  }, { capture: true });
  document.addEventListener("mousedown", (e) => {
    if (e.button !== 2) return;
    e.preventDefault();
    document.body.classList.add("no-select");
  }, { capture: true });
  const releaseRight = (e) => {
    if (e && e.type === "pointerup" && e.button !== 2 && e.buttons !== 0) return;
    rightHeld = false;
    document.body.classList.remove("no-select");
  };
  document.addEventListener("pointerup", releaseRight, { capture: true });
  document.addEventListener("pointercancel", releaseRight, { capture: true });
  document.addEventListener("blur", releaseRight);
  window.addEventListener("blur", releaseRight);
  ["pointermove", "mousemove", "pointerrawupdate"].forEach((type) => {
    document.addEventListener(type, (e) => {
      // 已经没有右键按下了（pointerup 可能丢在窗口外）：顺手复位
      if (rightHeld && (e.buttons & 2) === 0) { rightHeld = false; document.body.classList.remove("no-select"); }
      if (rightHeld || (e.buttons & 2)) e.preventDefault();
    }, { passive: false, capture: true });
  });
  document.addEventListener("wheel", (e) => {
    if (e.ctrlKey) e.preventDefault();
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) e.preventDefault();
    if (e.buttons & 2) e.preventDefault();
  }, { passive: false, capture: true });
  document.addEventListener("keydown", (e) => {
    if (e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) e.preventDefault();
    const tag = document.activeElement?.tagName;
    if (e.key === "Backspace" && tag !== "INPUT" && tag !== "TEXTAREA") e.preventDefault();
  });
}

/* ------------------------------------------------------------------ 控制台底图 */
function buildBoard() {
  const board = document.querySelector(".ring-board");
  if (!board) return;
  board.innerHTML = "";
  const order = [11, 12, 13, 14, 15, 6, 7, 8, 9, 10, 1, 2, 3, 4, 5];
  order.forEach((n) => {
    const cell = document.createElement("div");
    cell.className = "cell";
    cell.dataset.key = n;
    cell.innerHTML = `<img class="cell-img" alt="" hidden />
      <span class="cell-num">${n}</span>
      <span class="cell-label" hidden></span>
      <span class="badge" hidden>图</span>
      <span class="cell-act" hidden></span>`;
    cell.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      // 时钟场景接管时点按键只交给时钟的按键动作，不选中普通按键编辑
      if (state?.effect?.active) return;
      selectKey(n);
    });
    cell.addEventListener("dragover", (e) => {
      e.preventDefault();
      cell.classList.add("dropping");
    });
    cell.addEventListener("dragleave", () => cell.classList.remove("dropping"));
    cell.addEventListener("drop", (e) => {
      e.preventDefault();
      cell.classList.remove("dropping");
      dropOnKey(n, e.dataTransfer);
    });
    board.appendChild(cell);
  });
}

function layoutBoard() {
  const board = document.querySelector(".ring-board");
  const wrap = $("#ring-wrap");
  if (!board || !wrap) return;
  const WW = wrap.clientWidth;
  const WH = wrap.clientHeight;
  if (!WW || !WH) return;
  // 主控制台按真实外观缩放；图片切块统一按固定 27px 间隙补偿
  const g = 0.12;
  const cell = Math.max(6, Math.floor(Math.min(
    (WW * 0.74) / (5 + 4 * g),
    (WH * 0.50) / (3 + 2 * g),
  )));
  const gapPx = cell * g;
  const w = 5 * cell + 4 * gapPx;
  const h = 3 * cell + 2 * gapPx;
  board.style.width = `${w}px`;
  board.style.height = `${h}px`;
  board.style.gridTemplateColumns = `repeat(5, ${cell}px)`;
  board.style.gridTemplateRows = `repeat(3, ${cell}px)`;
  board.style.columnGap = `${gapPx}px`;
  board.style.rowGap = `${gapPx}px`;
  board.style.backgroundSize = `${w}px ${h}px`;
}

function renderWpGrid() {
  const grid = $("#wp-grid");
  if (!grid) return;
  const gap = KEY_GAP;
  const side = (state?.rotation ?? 0) % 180 !== 0;     // 竖放：画布是 3 列 × 5 行
  const cols = side ? 3 : 5, rows = side ? 5 : 3;
  const W = cols * 64 + (cols - 1) * gap;
  const H = rows * 64 + (rows - 1) * gap;
  let html = "";
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const left = ((c * (64 + gap)) / W) * 100;
      const top = ((r * (64 + gap)) / H) * 100;
      html += `<div class="g" style="left:${left}%;top:${top}%;width:${(64 / W) * 100}%;height:${(64 / H) * 100}%"></div>`;
    }
  }
  grid.innerHTML = html;
}

/* 切场景后强制下一次刷新重拉所有按键图（同名文件也能换过来） */
function forceBoardReload() {
  document.querySelectorAll(".ring-board .cell-img").forEach((el) => { el.dataset.v = ""; });
}

function refreshBoard() {
  const stamp = Date.now();
  const img = $("#wp-preview");
  if (img) {
    // 新图加载完成后再清掉拖动时的临时位移，避免松手瞬间回弹一下
    img.onload = () => {
      img.style.transition = "none";
      img.style.transform = "";
      img.dataset.retry = "0";
    };
    const url = `/api/wallpaper/canvas.png?v=${stamp}`;
    img.onerror = () => {
      const tries = Number(img.dataset.retry || 0);
      if (tries < 4) {
        img.dataset.retry = String(tries + 1);
        setTimeout(() => { img.src = `${url}&r=${tries}`; }, 500);
      }
    };
    img.src = url;
  }
  layoutBoard();
  refreshCells();
  renderWpGrid();
}

function splitLabel(text, size = 20) {
  const t = String(text || "");
  const width = (ch) => (/[\x00-\xff]/.test(ch) ? size * 0.55 : size);
  const total = [...t].reduce((sum, ch) => sum + width(ch), 0);
  if (total <= 58) return [t];
  const mid = Math.ceil(t.length / 2);
  return [t.slice(0, mid), t.slice(mid)];
}

function refreshCells() {
  const imgs = state?.keyImages || {};
  const acts = state?.keyActions || {};
  const styles = state?.keyStyles || {};
  const stamp = Date.now();
  document.querySelectorAll(".ring-board .cell").forEach((cell) => {
    const n = cell.dataset.key;
    const hasImg = !!imgs[n];
    const st = styles[n] || {};
    const act = acts[n];
    const imgEl = $(".cell-img", cell);
    // 刚放上去、还没写入的图标：先按这个样子显示（点保存才真正写进按键）
    const pend = pendingIconOf(Number(n)) || pendingIconOf(Number(n), "press");
    cell.classList.toggle("pending-icon", !!pend);
    if (imgEl) {
      if (pend && pend.src) {
        const pv = `pend-${pend.src}`;
        if (imgEl.dataset.v !== pv) {
          imgEl.src = pend.src;
          imgEl.dataset.v = pv;
        }
        imgEl.hidden = false;
      } else if (hasImg) {
        // 用原始文件（GIF 会实时播放），和控制台"所见即所得"
        // 按图片版本判断：切场景 / 翻页后同一个键换了图，也要重新加载
        // 按图片版本判断：切场景 / 翻页后同一个键换了图，也要重新加载
        const rev = `${state?.sceneRev || 0}-${state?.page || 0}-${n}-${state?.keyImageRev?.[n] || imgs[n]}`;
        if (imgEl.dataset.v !== rev) {
          imgEl.src = `/api/key/${n}/raw?v=${stamp}`;
          imgEl.dataset.v = rev;
        }
        imgEl.hidden = false;
      } else {
        imgEl.hidden = true;
        imgEl.removeAttribute("src");
        imgEl.dataset.v = "";
      }
    }
    cell.style.backgroundImage = "";
    cell.style.backgroundColor = hasImg ? "" : (st.bg || "#000");
    const label = $(".cell-label", cell);
    if (label) {
      label.innerHTML = splitLabel(st.text, st.size ?? 20).map(escHtml).join("<br>");
      label.style.color = st.color || "#e8eefc";
      label.style.opacity = `${(st.opacity ?? 100) / 100}`;
      // 与设备一致：设备是 64×64、字号 = st.size，这里按实际格子大小等比缩放
      const px = cell.clientWidth || 64;
      label.style.fontSize = `${Math.max(5, (st.size ?? 20) * (px / 64))}px`;
      label.style.lineHeight = "1.15";
      label.style.padding = `${Math.max(1, (3 * px) / 64)}px`;
      label.style.alignItems = st.pos === "top" ? "flex-start" : (st.pos === "bottom" ? "flex-end" : "center");
      label.hidden = !st.text;
    }
    const badge = $(".badge", cell);
    if (badge) badge.hidden = !hasImg;
    const actEl = $(".cell-act", cell);
    if (actEl) {
      // 标题已经在底部时不再叠一行动作名（文件夹 / 返回键就是这样）
      actEl.hidden = !act || (!!st.text && st.pos === "bottom" && hasImg);
      actEl.textContent = act || "";
    }
    cell.classList.toggle("has-action", !!act);
    cell.classList.toggle("selected", selectedKey === Number(n));
  });
  document.querySelectorAll(".ring-btn").forEach((b) => {
    b.classList.toggle("selected", selectedKey === Number(b.dataset.key));
  });
}

/* ------------------------------------------------------------------ 灯圈 */
function buildRing() {
  const ring = $("#ring");
  ring.innerHTML = "";
  segments = [];
  RING_POSITIONS.forEach(([x, y], i) => {
    const dot = document.createElement("div");
    dot.className = "dot";
    dot.dataset.index = i;
    dot.dataset.key = i + 1;
    dot.style.left = x + "%";
    dot.style.top = y + "%";
    dot.title = `灯珠 ${i + 1}`;
    dot.innerHTML = `<span class="idx">${i + 1}</span>`;
    ring.appendChild(dot);
    segments.push(dot);
  });
  BUTTON_POSITIONS.forEach(([x, y], i) => {
    const btn = document.createElement("div");
    btn.className = "ring-btn";
    btn.dataset.key = 16 + i;
    btn.title = `导航键 ${i + 1}`;
    btn.style.left = (x / RING_W) * 100 + "%";
    btn.style.top = (y / RING_H) * 100 + "%";
    btn.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      // 灯效接管时导航键同样只交给灯效互动，不进入普通按键编辑
      if (state?.effect?.active) return;
      selectKey(16 + i);
    });
    btn.addEventListener("dragover", (e) => {
      e.preventDefault();
      btn.classList.add("dropping");
    });
    btn.addEventListener("dragleave", () => btn.classList.remove("dropping"));
    btn.addEventListener("drop", (e) => {
      e.preventDefault();
      btn.classList.remove("dropping");
      dropOnKey(16 + i, e.dataTransfer);
    });
    ring.appendChild(btn);
  });
  // 若此前已经收到过灯效帧（先拿到状态、后建环），补画一次
  if (lastFrame) paintDots(lastFrame);
}

function paintDotColor(i, rgb) {
  const dot = segments[i];
  if (!dot) return;
  const k = Math.max(0, Math.min(100, ledBrightness)) / 100;
  const r = Math.round(rgb[0] * k);
  const g = Math.round(rgb[1] * k);
  const b = Math.round(rgb[2] * k);
  dot.style.background = `rgb(${r},${g},${b})`;
  const lum = (r * 0.299 + g * 0.587 + b * 0.114) / 255;
  dot.style.boxShadow = lum > 0.12 ? `0 0 12px rgba(${r},${g},${b},0.55)` : "none";
}

function paintDots(colors) {
  if (!colors) return;
  lastFrame = colors;
  // 24 颗灯珠按设备实际颜色逐颗显示（与设备一致，不再把 23/24 改成跟随 5/12 号）
  for (let i = 0; i < segments.length && i < colors.length; i++) {
    paintDotColor(i, colors[i]);
  }
}

function paintAtIndex(i) {
  const rgb = hexToRgb(currentColor);
  localCustom[i] = rgb;
  paintDotColor(i, rgb);
  if (state?.lighting) state.lighting.mode = "custom";
  applyMode("custom");
  sendCustom();
}

function fillAll(rgb) {
  localCustom = Array.from({ length: 24 }, () => [...rgb]);
  localCustom.forEach((c, i) => paintDotColor(i, c));
  applyMode("custom");
  sendCustom();
}

function bindRingPainting() {
  const ring = $("#ring");
  const idxOf = (el) => {
    const dot = el?.closest?.(".dot");
    return dot ? Number(dot.dataset.index) : -1;
  };
  const block = (e) => e.preventDefault();

  ring.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || state?.effect?.active) return; // 灯效里的可见灯珠是状态指示，不改全局灯色
    const i = idxOf(e.target);
    if (i < 0) return;
    painting = true;
    document.body.classList.add("no-select");
    document.addEventListener("contextmenu", block, true);
    document.addEventListener("selectstart", block, true);
    try { window.getSelection()?.removeAllRanges(); } catch (_) { /* ignore */ }
    ring.setPointerCapture(e.pointerId);
    paintAtIndex(i);
    e.preventDefault();
  });

  ring.addEventListener("pointermove", (e) => {
    if (!painting) return;
    const i = idxOf(document.elementFromPoint(e.clientX, e.clientY));
    if (i >= 0) paintAtIndex(i);
  });

  const stop = () => {
    if (!painting) return;
    painting = false;
    document.body.classList.remove("no-select");
    document.removeEventListener("contextmenu", block, true);
    document.removeEventListener("selectstart", block, true);
  };
  window.addEventListener("pointerup", stop);
  window.addEventListener("pointercancel", stop);
  window.addEventListener("blur", stop);
}

/* ------------------------------------------------------------------ 选中与编辑 */
/* 侧栏分区折叠状态（记在 localStorage） */
const SIDE_STATE_KEY = "m18.sidebar.v2";
const sideState = (() => {
  try { return JSON.parse(localStorage.getItem(SIDE_STATE_KEY) || "{}"); } catch { return {}; }
})();
sideState.collapsed ||= {};          // 侧栏分区：scenes
sideState.openPacks ||= [];          // 展开着的图标包
function saveSideState() {
  try { localStorage.setItem(SIDE_STATE_KEY, JSON.stringify(sideState)); } catch { /* ignore */ }
}

const escHtml = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function bindSidebar() {
  document.querySelectorAll(".side-sec[data-sec]").forEach((sec) => {
    const id = sec.dataset.sec;
    sec.classList.toggle("collapsed", !!sideState.collapsed[id]);
    sec.querySelector(".sec-toggle")?.addEventListener("click", () => {
      const now = !sec.classList.contains("collapsed");
      sec.classList.toggle("collapsed", now);
      sideState.collapsed[id] = now;
      saveSideState();
    });
  });
}

/* ------------------------------------------------------- 拖拽幽灵（通用） */
let ghostEl = null;
function startGhost(srcEl, x, y, cls) {
  endGhost();
  const copy = srcEl.cloneNode(true);
  ghostEl = copy;
  ghostEl.classList.add("drag-ghost");
  if (cls) ghostEl.classList.add(cls);
  ghostEl.style.left = `${x}px`;
  ghostEl.style.top = `${y}px`;
  document.body.appendChild(ghostEl);
}
function moveGhost(x, y) {
  if (ghostEl) {
    ghostEl.style.left = `${x}px`;
    ghostEl.style.top = `${y}px`;
  }
}
function endGhost() {
  if (ghostEl) ghostEl.remove();
  ghostEl = null;
}
function clearDropHover() {
  document.querySelectorAll(".drop-hover").forEach((n) => n.classList.remove("drop-hover"));
  document.querySelectorAll(".lib-drop-hot").forEach((n) => n.classList.remove("lib-drop-hot"));
}

/* ---------------------------------------------------------- 按键长按/右键 */
let keyMenuEl = null;
let swapSource = null;
let swapHover = null;
let swapTimer = null;

function ensureKeyMenu() {
  if (keyMenuEl) return keyMenuEl;
  keyMenuEl = document.createElement("div");
  keyMenuEl.className = "key-menu";
  keyMenuEl.hidden = true;
  keyMenuEl.innerHTML = `
    <button data-act="copy">复制</button>
    <button data-act="paste">粘贴</button>
    <button data-act="del">删除</button>`;
  document.body.appendChild(keyMenuEl);
  keyMenuEl.addEventListener("pointerdown", (e) => e.stopPropagation());
  keyMenuEl.addEventListener("click", async (e) => {
    const act = e.target.closest("button")?.dataset.act;
    const key = Number(keyMenuEl.dataset.key || 0);
    if (!act || !key) return;
    hideKeyMenu();
    if (act === "copy") {
      const r = await post("/api/key/copy", { key });
      toast(r.ok ? "已复制该按键" : "这个按键是空的", 1400);
    } else if (act === "paste") {
      const r = await post("/api/key/paste", { key });
      toast(r.ok ? "已粘贴" : "剪贴板是空的", 1400);
      if (r.ok) await refreshState();
    } else if (act === "del") {
      dropPendingForKey(key);
      await post("/api/key/clear-all", { key });
      toast("已清除该按键", 1200);
      await refreshState();
    }
  });
  return keyMenuEl;
}

function showKeyMenu(x, y, key) {
  const menu = ensureKeyMenu();
  menu.dataset.key = String(key);
  menu.hidden = false;
  const w = 96, h = 108;
  menu.style.left = `${Math.min(x, window.innerWidth - w - 8)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - h - 8)}px`;
}

function hideKeyMenu() {
  if (keyMenuEl) keyMenuEl.hidden = true;
  if (thumbMenuEl) thumbMenuEl.hidden = true;
}

/* 按键图标右键菜单：打开图标位置 / 导出到图片文件夹 */
let thumbMenuEl = null;
async function showThumbMenu(x, y) {
  if (!selectedKey) {
    toast("先选一个按键", 1200);
    return;
  }
  const info = await post("/api/key/image-info", { key: selectedKey });
  if (!info.ok) {
    toast("这个按键没有设置图标", 1400);
    return;
  }
  if (!thumbMenuEl) {
    thumbMenuEl = document.createElement("div");
    thumbMenuEl.className = "key-menu";
    document.body.appendChild(thumbMenuEl);
    thumbMenuEl.addEventListener("pointerdown", (e) => e.stopPropagation());
    thumbMenuEl.addEventListener("click", async (e) => {
      const btn = e.target.closest("button");
      if (!btn || btn.disabled) return;
      thumbMenuEl.hidden = true;
      const r = await post("/api/key/reveal", { key: Number(thumbMenuEl.dataset.key), target: btn.dataset.target });
      if (!r.ok) toast("打不开这个位置（文件可能已被移动或删除）", 1800);
      else if (btn.dataset.target === "export") toast(`已导出：${r.path}`, 2600);
    });
  }
  const items = [];
  items.push(`<button data-target="source" title="${escHtml(info.source)}">打开图标位置</button>`);
  items.push(`<button data-target="export" title="复制到「图片 › M18 图标」，按场景和键号命名">导出到图片文件夹</button>`);
  thumbMenuEl.innerHTML = items.join("");
  thumbMenuEl.dataset.key = String(selectedKey);
  thumbMenuEl.hidden = false;
  const w = 230, h = 30 * items.length + 10;
  thumbMenuEl.style.left = `${Math.min(x, window.innerWidth - w - 8)}px`;
  thumbMenuEl.style.top = `${Math.min(y, window.innerHeight - h - 8)}px`;
}

let lastPointer = { x: 0, y: 0 };
document.addEventListener("pointermove", (e) => {
  lastPointer = { x: e.clientX, y: e.clientY };
}, true);

function cleanupSwap() {
  clearTimeout(swapTimer);
  endGhost();
  clearDropHover();
  document.querySelectorAll(".cell.drag-source, .cell.drag-target, .cell.lifting")
    .forEach((c) => c.classList.remove("drag-source", "drag-target", "lifting"));
  swapSource = null;
  swapHover = null;
}

function bindKeyGestures() {
  const targets = [
    ...document.querySelectorAll(".ring-board .cell"),
    ...document.querySelectorAll(".ring-btn"),
  ];
  targets.forEach((el) => {
    const key = Number(el.dataset.key);
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      showKeyMenu(e.clientX, e.clientY, key);
    });
    if (!el.classList.contains("cell")) return;
    el.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      clearTimeout(swapTimer);
      if (keyLayerKind()) return;
      swapTimer = setTimeout(() => {
        swapSource = key;
        el.classList.add("lifting");
        const r = el.getBoundingClientRect();
        startGhost(el, lastPointer.x, lastPointer.y);
        if (ghostEl) {
          ghostEl.style.width = `${r.width}px`;
          ghostEl.style.height = `${r.height}px`;
          ghostEl.style.margin = `-${r.height / 2}px 0 0 -${r.width / 2}px`;
        }
        toast("拖到另一个按键上交换", 1400);
      }, 420);
    });
  });
}

document.addEventListener("pointermove", (e) => {
  if (!swapSource) return;
  moveGhost(e.clientX, e.clientY);
  const el = document.elementFromPoint(e.clientX, e.clientY)?.closest?.(".cell");
  document.querySelectorAll(".cell.drag-target").forEach((c) => c.classList.remove("drag-target"));
  swapHover = el ? Number(el.dataset.key) : null;
  if (el) el.classList.add("drag-target");
}, true);

document.addEventListener("pointerup", async (e) => {
  clearTimeout(swapTimer);
  if (swapSource) {
    const a = swapSource;
    const el = document.elementFromPoint(e.clientX, e.clientY)?.closest?.(".cell");
    const b = el ? Number(el.dataset.key) : swapHover;
    cleanupSwap();
    if (b && b !== a) {
      await post("/api/key/swap", { a, b });
      toast(`已交换 ${a} ↔ ${b}`, 1400);
      selectKey(b);
      await refreshState();
    }
    return;
  }
  hideKeyMenu();
});

document.addEventListener("pointerdown", (e) => {
  if (!e.target.closest?.(".key-menu")) hideKeyMenu();
}, true);

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    closeImageMenu();
    if (pendingIconOf()) clearPendingIcon();      // Esc 也撤销临时预览
  }
});

function confirmDialog(message) {
  return new Promise((resolve) => {
    const box = document.createElement("div");
    box.className = "modal confirm-modal";
    box.innerHTML = `<div class="modal-card confirm-card">
      <div class="confirm-body">${message}</div>
      <div class="confirm-actions">
        <button class="seg" data-act="no">取消</button>
        <button class="seg on" data-act="yes">确定</button>
      </div>
    </div>`;
    document.body.appendChild(box);
    const done = (v) => {
      box.remove();
      resolve(v);
    };
    box.addEventListener("pointerdown", (e) => {
      if (e.target === box) done(false);
    });
    box.querySelector('[data-act="yes"]').addEventListener("click", () => done(true));
    box.querySelector('[data-act="no"]').addEventListener("click", () => done(false));
  });
}

/* 新建场景：先选类型（普通 / 时钟），再填名字 */
function newSceneDialog() {
  return new Promise((resolve) => {
    const box = document.createElement("div");
    box.className = "modal confirm-modal";
    box.innerHTML = `<div class="modal-card confirm-card">
      <div class="confirm-body">
        <p class="scene-new-title">新建场景</p>
        <div class="scene-new-row"><span>名称</span>
          <input id="scene-new-name" maxlength="30" placeholder="例如：工作 / 时钟" />
        </div>
        <div class="scene-new-row"><span>类型</span>
          <span class="seg-group compact" id="scene-new-kind">
            <button class="seg on" data-kind="normal">普通场景</button>
            <button class="seg" data-kind="effect">时钟场景</button>
          </span>
        </div>
        <p class="muted small" id="scene-new-hint">普通场景：自己摆 15 个按键的画面和动作。</p>
      </div>
      <div class="confirm-actions">
        <button class="seg" data-act="no">取消</button>
        <button class="seg on" data-act="yes">创建</button>
      </div>
    </div>`;
    document.body.appendChild(box);
    const nameEl = box.querySelector("#scene-new-name");
    const hint = box.querySelector("#scene-new-hint");
    const hints = {
      normal: "普通场景：自己摆 15 个按键的画面和动作。",
      effect: "时钟场景：整板显示数字时钟（日期、星期、秒数都显示），外圈灯带沿用右侧灯光设置。",
    };
    let kind = "normal";
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      box.remove();
      resolve(v);
    };
    const submit = () => {
      const name = (nameEl.value || "").trim();
      if (!name) {
        nameEl.focus();
        return toast("先给场景起个名字", 1600);
      }
      finish({ name, kind });
    };
    const dateName = `场景 ${new Date().toLocaleDateString().replace(/\//g, "-")}`;
    nameEl.value = dateName;
    box.querySelectorAll("#scene-new-kind [data-kind]").forEach((b) => b.addEventListener("click", () => {
      kind = b.dataset.kind;
      box.querySelectorAll("#scene-new-kind [data-kind]").forEach((x) => x.classList.toggle("on", x === b));
      if (kind === "effect") {
        const used = new Set(sceneItems.map((i) => i.name));
        let n = 1; while (used.has(`时钟 ${n}`)) n++;
        nameEl.value = `时钟 ${n}`;
      } else nameEl.value = dateName;
      hint.textContent = hints[kind] || hints.normal;
    }));
    nameEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); submit(); }
      if (e.key === "Escape") { e.preventDefault(); finish(null); }
    });
    box.querySelector('[data-act="yes"]').addEventListener("click", submit);
    box.querySelector('[data-act="no"]').addEventListener("click", () => finish(null));
    box.addEventListener("pointerdown", (e) => { if (e.target === box) finish(null); });
    setTimeout(() => { nameEl.focus(); nameEl.select(); }, 30);
  });
}

function choiceDialog(message, choices) {
  return new Promise((resolve) => {
    const box = document.createElement("div");
    box.className = "modal confirm-modal";
    box.innerHTML = `<div class="modal-card confirm-card">
      <div class="confirm-body">${message}</div>
      <div class="confirm-actions choice-actions${choices.length > 2 ? " choice-vertical" : ""}">
        ${choices.map((c) => `<button class="seg${c.primary ? " on" : ""}" data-v="${escHtml(c.value)}">${c.label}</button>`).join("")}
        <button class="seg" data-v="">取消</button>
      </div>
    </div>`;
    document.body.appendChild(box);
    const done = (v) => { box.remove(); resolve(v || null); };
    box.addEventListener("pointerdown", (e) => { if (e.target === box) done(null); });
    box.querySelectorAll("[data-v]").forEach((b) => b.addEventListener("click", () => done(b.dataset.v)));
  });
}

/* 场景关联程序：前台切到这些程序时自动切到该场景 */
async function appsDialog(name, current) {
  const recent = ((await post("/api/apps/recent", {})).items || []).filter((a) => !/msedge|explorer|python/.test(a));
  return new Promise((resolve) => {
    const box = document.createElement("div");
    box.className = "modal confirm-modal";
    box.innerHTML = `<div class="modal-card confirm-card apps-card">
      <div class="confirm-body"><b>场景「${escHtml(name)}」关联程序</b><br>
        <span class="muted">前台切到这些程序时自动切到该场景，离开后切回原来的场景。多个用逗号隔开，留空取消关联。</span>
        <input class="sel-input apps-input" value="${escHtml((current || []).join(", "))}" placeholder="例如 Photoshop.exe, Adobe Premiere Pro.exe" />
        ${recent.length ? `<div class="apps-recent"><span class="muted">最近用过：</span>${recent.map((a) => `<button class="seg tiny" data-app="${escHtml(a)}">${escHtml(a)}</button>`).join("")}</div>` : ""}
      </div>
      <div class="confirm-actions">
        <button class="seg" data-v="cancel">取消</button>
        <button class="seg on" data-v="ok">保存</button>
      </div>
    </div>`;
    document.body.appendChild(box);
    const input = box.querySelector(".apps-input");
    box.querySelectorAll("[data-app]").forEach((b) => b.addEventListener("click", () => {
      const list = input.value.split(/[,，]/).map((x) => x.trim()).filter(Boolean);
      if (!list.includes(b.dataset.app)) list.push(b.dataset.app);
      input.value = list.join(", ");
    }));
    const done = (v) => { box.remove(); resolve(v); };
    box.querySelector('[data-v="ok"]').addEventListener("click", () => done(input.value));
    box.querySelector('[data-v="cancel"]').addEventListener("click", () => done(null));
    box.addEventListener("pointerdown", (e) => { if (e.target === box) done(null); });
    input.focus();
  });
}

/* 有未保存的草稿 / 图标预览时切场景，先问一次（预保存模式的最后一道闸） */
async function pendingDraftsPrompt() {
  pruneUnchangedDrafts();
  const keys = [...new Set([...Object.keys(draftsAll).filter((k) => Object.keys(draftsAll[k]).length),
    ...Object.entries(pendingStore).filter(([, value]) => !!value).map(([id]) => id.split("|")[0])])];
  if (!keys.length) return true;
  const one = keys.length === 1 ? `键 ${keys[0]}` : `${keys.length} 个键`;
  return new Promise((resolve) => {
    choiceDialog(`有 ${one} 的改动还没保存。切换场景会丢弃这些未保存的改动，确定吗？`, [
      { label: "丢弃并切换", value: "ok" },
      { label: "回去保存", value: "", primary: true },
    ]).then((v) => {
      if (v === "ok") {
        for (const k of keys) { delete draftsAll[k]; }
        for (const id of Object.keys(pendingStore)) delete pendingStore[id];
        hideDockPreview();
      }
      resolve(v === "ok");
    });
  });
}

function selectKey(n) {
  /* 预保存：换键不清未保存的草稿和预览（每个键各存各的），回来还在 */
  if (n !== selectedKey) {
    // 换键时回到「短按」；如果这个键的长按是「按住热键」，短按/双击已被屏蔽，直接看长按
    editGesture = longIsHold(n) ? "long" : "press";
  }
  selectedKey = n;
  refreshCells();
  renderEditor();
  // 设备上对应按键亮起内边缘；同时在控制台里操作也算"活跃"
  post("/api/key/select", { key: n || 0 }).catch(() => {});
  post("/api/activity", { wake: true }).catch(() => {});
}

let editGesture = "press";
// 三个触发方式的「草稿」：切页签不丢、点保存才一起提交
/* 每个键一份表单草稿（按 key 存，换键不清）：{key: {press/long/double: draft}}。
   读旧名 formDrafts 的地方统一改成 draftsFor(键)。 */
const draftsAll = {};
const draftsFor = (k, create = false) => {
  if (!k) return {};
  if (create && !draftsAll[k]) draftsAll[k] = {};
  return draftsAll[k] || {};
};
const draftsCount = (k) => Object.keys(draftsFor(k)).length;
let sceneNames = [];
let sceneItems = [];          // 场景列表原始数据（含 sceneType）
let sceneDragEndedAt = 0;     // 拖动排序刚结束，别把这一下当成单击
let selectedScene = null;     // 列表里选中的场景
/* 未保存的图标 / 程序 / 图片预览，按「键|触发方式」存（预保存）：
   放上去立即显示在键上和 Dock 上，点「保存」才写进服务端；
   换键、点空白都不丢，回来还在。 */
const pendingStore = {};
const pendId = (k, g) => `${k}|${g}`;
const pendingIconOf = (k = selectedKey, g = editGesture) => pendingStore[pendId(k, g)] || null;
const pendingIconAnyFor = (k) => Object.entries(pendingStore).filter(([id]) => id.startsWith(`${k}|`));

/* Dock 同步预览：拖到按键上悬停、放下后还没保存时，设备上也显示这张图（服务端只画不存） */
let dockPreview = { key: 0, src: "" };
const sendDockPreview = throttle((key, src) => {
  post("/api/key/preview", src ? { key, src } : { key: 0 }).catch(() => {});
}, 90);
function dockPreviewSrc(info) {
  // 界面里的预览 → 服务端认识的来源（不接受任意路径）
  if (!info) return "";
  if (info.kind === "image" && info.name) return `asset:${info.name}`;
  if (info.kind === "program" && info.path) return `program:${info.path}`;
  return "";
}
function showDockPreview(key, src) {
  if (!key || key > 15 || !src) return hideDockPreview();
  if (dockPreview.key === key && dockPreview.src === src) return;
  dockPreview = { key, src };
  sendDockPreview(key, src);
}
function hideDockPreview() {
  if (!dockPreview.key) return;
  dockPreview = { key: 0, src: "" };
  sendDockPreview(0, "");
}

function clearPendingIcon(key = 0, gesture = "") {
  // 撤销未保存的预览；不传参 = 当前键当前触发方式
  const k = key || selectedKey;
  const g = gesture || editGesture;
  if (pendingIconOf(k, g)) delete pendingStore[pendId(k, g)];
  if (!pendingIconAnyFor(selectedKey).length) hideDockPreview();
  refreshCells();
  renderEditor();
}

/* 清掉某个键上所有还没保存的预览（清除按键时用；不传 key 就全清） */
function dropPendingForKey(key) {
  for (const id of Object.keys(pendingStore)) {
    const [k] = id.split("|");
    if (!key || Number(k) === Number(key)) delete pendingStore[id];
  }
  if (!key || Number(key) === Number(selectedKey)) hideDockPreview();
}

function setPendingIcon(key, gesture, info) {
  if (selectedKey !== key) selectKey(key);          // 先把编辑区切到这个键
  pendingStore[pendId(key, gesture)] = { key, gesture, ...info };
  showDockPreview(key, dockPreviewSrc(pendingStore[pendId(key, gesture)]));
  paintPendingIcon();
}

/* 点空白处不再撤销未保存的预览（预保存）：草稿留着，点「保存」才写进服务端 */

function paintPendingIcon() {
  if (!pendingIconAnyFor(selectedKey).length && !pendingIconAnyFor(selectedKey, ).length) {
    // 只看当前键：没预览也要重画一次（撤销路径）
  }
  refreshCells();     // 按键格子直接按「放上去以后」的样子显示
  renderEditor();     // 编辑区的缩略图、功能行也跟着显示，可以继续改标题 / 颜色
}
const VALUE_TYPES = {
  launch: "程序 / 文件 / 文件夹路径（可点「选择文件…」）",
  url: "网址，如 https://example.com",
  hotkey: "组合键，如 ctrl+shift+s（可点「录制热键」）",
  toggle: "两个组合键用 | 隔开，如 ctrl+m | ctrl+shift+m（录制两次）",
  hold: "按住生效、松开还原：f9、ctrl+win（纯修饰键混搭都行）；可直接手填",
  text: "要输入的文字，\\n 表示换行",
  mouse: "坐标 x,y（可空：在当前鼠标位置操作）",
  close: "进程名，如 notepad.exe；留空 = 关闭当前前台窗口",
  sound: "音频文件路径（wav / mp3）；留空 = 停止所有音效",
  folder: "文件夹名称，如：常用工具（按下进入子页，子页左上角是返回键）",
};

function gestureLabel(g) {
  return g === "press" ? "短按" : g === "long" ? "长按" : "双击";
}

const CONSOLE_LABELS = {
  screen: "屏幕开关",
  mute: "屏蔽按键开关",
  light: "灯光开关",
  lightfx: "灯光效果切换",
};

// 把服务端返回的「某个触发方式」转成和表单一样的结构，便于统一填充
function viewToDraft(view) {
  const spec = view?.spec || {};
  const t = view ? view.type : "none";
  const val = view?.value || "";
  return {
    type: t,
    value: ["nav", "media", "macro", "scene", "window"].includes(t) ? "" : val,
    nav: t === "nav" ? val : "",
    media: t === "media" ? (spec.action || val) : "",
    macro: t === "macro" ? val : "",
    mouse: t === "mouse" ? (spec.button || "click") : "click",
    window: t === "window" ? (spec.op || "minimize") : "minimize",
    scene: t === "scene" ? val : "",
    console: t === "console" ? (spec.op || "screen") : "screen",
    enter: !!spec.enter,
    secret: !!spec.secret,
  };
}

// 读当前表单（不改服务端）
function readFormDraft() {
  return {
    type: $("#sel-type").value,
    value: $("#sel-value").value,
    nav: $("#sel-nav").value,
    media: $("#sel-media").value,
    macro: $("#sel-macro").value,
    mouse: $("#sel-mouse").value,
    window: $("#sel-window").value,
    scene: $("#sel-scene").value,
    console: $("#sel-console")?.value || "screen",
    enter: !!$("#sel-enter")?.checked,
    secret: !!$("#sel-secret")?.checked,
  };
}

// 草稿 → 提交用的 spec；「未绑定」返回 null
function specFromDraft(d, key, gesture) {
  const t = d.type;
  if (t === "none") return null;
  const spec = { key, type: t, gesture };
  const val = (d.value || "").trim();
  if (t === "folder") spec.name = val || "文件夹";
  else if (t === "nav") spec.name = d.nav;
  else if (t === "hotkey" || t === "toggle" || t === "hold") spec.keys = val;
  else if (t === "media") spec.action = d.media;
  else if (t === "macro") spec.macro = d.macro;
  else if (t === "url") spec.url = val;
  else if (t === "text") {
    spec.text = (d.value || "").replace(/\\n/g, "\n");
    spec.enter = !!d.enter;
    spec.secret = !!d.secret;
  } else if (t === "mouse") {
    spec.button = d.mouse;
    spec.pos = val;
  } else if (t === "close") spec.target = val;
  else if (t === "window") spec.op = d.window;
  else if (t === "scene") spec.scene = d.scene;
  else if (t === "console") spec.op = d.console || "screen";
  else if (t === "sound") spec.path = val;
  else spec.path = val;
  return spec;
}

// 草稿的简短说明，用在「键 X：长按：…（未保存）」那一行
function draftLabel(d) {
  const t = d.type;
  const val = (d.value || "").trim();
  if (t === "none") return "未设置";
  if (t === "nav") return `导航：${d.nav}`;
  if (t === "scene") return `场景：${d.scene}`;
  if (t === "console") return `控制台：${CONSOLE_LABELS[d.console] || d.console}`;
  if (t === "folder") return `文件夹：${val || "文件夹"}`;
  if (t === "hotkey" || t === "toggle") return val;
  if (t === "hold") return `按住 ${val}`;
  if (t === "text") return val;
  if (t === "mouse") return `鼠标：${d.mouse}`;
  if (t === "window") return `窗口：${d.window}`;
  if (t === "media") {
    const opt = document.querySelector(`#sel-media option[value="${d.media}"]`);
    return `媒体键：${opt ? opt.textContent.trim() : d.media}`;
  }
  if (t === "macro") return "宏";
  return val ? `打开：${val}` : t;
}

// 草稿状态即时反馈：保存按钮、页签小条、标题行
// 切换页签时判断：表单里填的和已存的到底一不一样（一样就别当成「未保存」）
function draftDiffersFromSaved(n, g, draft = readFormDraft()) {
  if (!n || !draft || !Object.keys(draft).length) return false;
  const normalized = (d) => specFromDraft(d, n, g) || { type: d.type || "none" };
  const now = normalized(draft);
  const was = normalized(viewToDraft(gestureView(n, g)));
  return JSON.stringify(now) !== JSON.stringify(was);
}

function rememberFormDraft(n, g) {
  if (!n) return;
  const draft = readFormDraft();
  if (draftDiffersFromSaved(n, g, draft)) draftsFor(n, true)[g] = draft;
  else if (draftsAll[n]) {
    delete draftsAll[n][g];
    if (!Object.keys(draftsAll[n]).length) delete draftsAll[n];
  }
}

function pruneUnchangedDrafts() {
  for (const [key, gestures] of Object.entries(draftsAll)) {
    for (const [gesture, draft] of Object.entries(gestures || {})) {
      if (!draft || !draftDiffersFromSaved(Number(key), gesture, draft)) delete gestures[gesture];
    }
    if (!gestures || !Object.keys(gestures).length) delete draftsAll[key];
  }
}

function paintDraftMarks() {
  const dirtyBtn = $("#sel-save-top");
  if (dirtyBtn) dirtyBtn.classList.toggle("dirty", draftsCount(selectedKey) > 0);
  document.querySelectorAll("#sel-gesture button").forEach((b) => {
    b.classList.toggle("dirty", !!draftsFor(selectedKey)[b.dataset.g]);
  });
  const n = selectedKey;
  const d = n ? draftsFor(n)[editGesture] : null;
  if (!d) return;
  const line = $("#sel-action");
  if (line) {
    line.textContent = editGesture === "press"
      ? "短按：未保存的改动"
      : `${gestureLabel(editGesture)}：${draftLabel(d)}（未保存）`;
  }
  const h = $("#sel-hint");
  if (h && !h.textContent.startsWith("有未保存的改动")) {
    h.textContent = "有未保存的改动 —— 三种触发方式改完一起点右上角「保存」生效。" + h.textContent;
  }
}

function gestureView(n, g) {
  if (g === "press") {
    const act = state?.keyActions?.[n];
    if (!act) return null;
    return {
      type: state.keyActionTypes?.[n] || "launch", label: act,
      value: state.keyActionValues?.[n] || "", spec: state.keyActionSpecs?.[n] || {},
    };
  }
  return state?.keyGestures?.[n]?.[g] || null;
}

// 这个键的长按是不是「按住热键」（按住生效、松开结束）—— 是的话短按 / 双击自动屏蔽
function longIsHold(n) {
  if (!n) return false;
  const d = draftsFor(n).long;
  if (d) return d.type === "hold";
  const v = gestureView(n, "long");
  return !!v && v.type === "hold";
}

// 长按 =「按住热键」时，短按 / 双击两个页签置灰屏蔽
function syncGestureTabs(n) {
  const holdMask = longIsHold(n);
  document.querySelectorAll("#sel-gesture button").forEach((b) => {
    const g = b.dataset.g;
    const blocked = holdMask && g !== "long";
    b.disabled = blocked;
    b.classList.toggle("masked", blocked);
    b.title = blocked ? "长按已设为「按住热键」，短按和双击自动屏蔽"
      : g === "press" ? "按一下"
        : g === "long" ? (holdMask ? "按住生效，松开结束" : "按住 0.5 秒") : "快速按两下";
  });
}

function applyTypeVisibility(t) {
  const show = (sel, on) => { const el = $(sel); if (el) el.hidden = !on; };
  show("#row-value", t in VALUE_TYPES);
  const v = $("#sel-value");
  if (v) {
    v.placeholder = VALUE_TYPES[t] || "";
    v.disabled = !(t in VALUE_TYPES);
    v.type = t === "text" && $("#sel-secret")?.checked ? "password" : "text";
  }
  show("#sel-nav", t === "nav");
  show("#sel-media", t === "media");
  show("#sel-mouse", t === "mouse");
  show("#sel-scene", t === "scene");
  show("#sel-console", t === "console");
  show("#sel-window", t === "window");
  show("#sel-record", t === "hotkey" || t === "toggle" || t === "hold");
  show("#row-hk", t === "hotkey" || t === "toggle" || t === "hold");
  show("#sel-pick", t === "launch" || t === "sound");
  const fv = selectedKey ? gestureView(selectedKey, editGesture) : null;
  show("#sel-open-folder", t === "folder" && fv?.type === "folder");
  show("#row-macro", t === "macro");
  show("#row-text-opts", t === "text");
  show("#editor-actions-row", ["media", "nav", "mouse", "scene", "console", "launch", "sound", "window", "folder"].includes(t));
  if (t !== "hotkey" && t !== "toggle" && t !== "hold") $("#sel-record")?.classList.remove("on");
  // 「按住热键」只出现在长按菜单里
  const holdOpt = document.querySelector('#sel-type option[value="hold"]');
  const holdAllowed = editGesture === "long";
  if (holdOpt) {
    holdOpt.hidden = !holdAllowed;
    holdOpt.disabled = !holdAllowed;
  }
  syncHkFromValue();
}

/* ------------------------------------------------------------------ 快捷键构造器（鼠标点选，不用键盘录入） */
let hkMods = new Set();
let hkMain = "";
let hkSeg = 0;
const HK_MODS = ["ctrl", "shift", "alt", "win"];
const HK_KEY_GROUPS = [
  ["功能键", Array.from({ length: 24 }, (_, i) => `f${i + 1}`)],
  ["字母", Array.from({ length: 26 }, (_, i) => String.fromCharCode(97 + i))],
  ["数字", Array.from({ length: 10 }, (_, i) => String(i))],
  ["方向 / 控制键", ["space", "enter", "tab", "esc", "backspace", "delete", "insert", "home", "end", "pageup", "pagedown", "up", "down", "left", "right"]],
  ["符号键", ["-", "=", "[", "]", "\\", ";", "'", ",", ".", "/", "`"]],
];
const HK_MAIN_LABEL = {
  space: "空格 Space", enter: "回车 Enter", tab: "Tab", esc: "Esc", backspace: "退格 Backspace",
  delete: "Delete", insert: "Insert", home: "Home", end: "End", pageup: "PageUp", pagedown: "PageDown",
  up: "↑", down: "↓", left: "←", right: "→",
};

function fillHkMainOptions() {
  const sel = $("#hk-main");
  if (!sel || sel.dataset.filled) return;
  sel.dataset.filled = "1";
  let html = `<option value="">（不加主键 · 仅修饰键）</option>`;
  for (const [label, keys] of HK_KEY_GROUPS) {
    html += `<optgroup label="${label}">`
      + keys.map((k) => `<option value="${escHtml(k)}">${escHtml(HK_MAIN_LABEL[k] || k.toUpperCase())}</option>`).join("")
      + `</optgroup>`;
  }
  sel.innerHTML = html;
}

function parseComboParts(combo) {
  const raw = String(combo || "").replace(/\s+/g, "").toLowerCase();
  const mods = [];
  let main = "";
  if (!raw) return { mods, main };
  for (const p of raw.split("+")) {
    if (!p) continue;
    const m = p === "control" ? "ctrl" : (p === "meta" || p === "cmd" || p === "windows" || p === "os") ? "win" : p;
    if (HK_MODS.includes(m) && !main && !mods.includes(m)) mods.push(m);
    else main = main ? `${main}+${p}` : p;
  }
  return { mods, main };
}

function hkComboValid(type, segs) {
  for (const s of segs) {
    const { mods, main } = parseComboParts(s);
    if (!mods.length && !main) return false;
    if (type === "hold") continue;                       // 按住热键：只按修饰键也行
    if (mods.length && main) continue;                   // 修饰键 + 主键
    if (!mods.length && /^f\d{1,2}$/.test(main)) continue;   // 单独的 F 键
    return false;
  }
  return true;
}

function syncHkFromValue() {
  const t = $("#sel-type")?.value || "none";
  const showHk = t === "hotkey" || t === "toggle" || t === "hold";
  const row = $("#row-hk");
  if (row) row.hidden = !showHk;
  if (!showHk) return;
  fillHkMainOptions();
  const raw = $("#sel-value").value || "";
  let segs = t === "toggle" ? raw.split("|").map((x) => x.trim()) : [raw.trim()];
  if (t === "toggle") {
    while (segs.length < 2) segs.push("");
    hkSeg = Math.max(0, Math.min(1, hkSeg));
  } else hkSeg = 0;
  const cur = segs[hkSeg] || "";
  const { mods, main } = parseComboParts(cur);
  hkMods = new Set(mods);
  hkMain = main || "";
  document.querySelectorAll("#hk-mods button").forEach((b) => {
    b.classList.toggle("on", hkMods.has(b.dataset.mod));
  });
  const sel = $("#hk-main");
  let extra = sel.querySelector("option[data-extra]");
  if (main && !Array.from(sel.options).some((o) => o.value === main)) {
    if (!extra) {
      extra = document.createElement("option");
      extra.dataset.extra = "1";
      sel.appendChild(extra);
    }
    extra.value = main;
    extra.textContent = main;
  } else if (extra) extra.remove();
  sel.value = hkMain;
  const segBox = $("#hk-seg");
  if (segBox) {
    segBox.hidden = t !== "toggle";
    segBox.querySelectorAll("button").forEach((b) => b.classList.toggle("on", Number(b.dataset.seg) === hkSeg));
  }
  const warn = $("#hk-warn");
  if (warn) {
    let msg = "";
    if (t === "toggle") {
      if (segs[0] || segs[1]) {
        if (!hkComboValid("toggle", [segs[0] || "", segs[1] || ""])) {
          msg = "双状态热键要两段都填：每段都要有修饰键 + 主键（或单独的 F 键）";
        }
      }
    } else if (cur && !hkComboValid(t, [cur])) {
      msg = t === "hold"
        ? "只按修饰键也行（如 Ctrl + Win）；或者再选一个主键"
        : "除了修饰键还要选一个主键（字母 / 数字 / 功能键 / 其他键）";
    }
    warn.textContent = msg;
    warn.hidden = !msg;
  }
}

function hkCurrentCombo() {
  return [...HK_MODS.filter((m) => hkMods.has(m)), ...(hkMain ? [hkMain] : [])].join("+");
}

function writeHkValue() {
  const t = $("#sel-type").value;
  const el = $("#sel-value");
  const combo = hkCurrentCombo();
  if (t === "toggle") {
    const segs = el.value.split("|").map((x) => x.trim());
    while (segs.length < 2) segs.push("");
    segs[hkSeg] = combo;
    const a = segs[0] || "";
    const b = segs[1] || "";
    el.value = (!a && !b) ? "" : (hkSeg === 1 || b) ? `${a} | ${b}` : a;
  } else {
    el.value = combo;
  }
  if (selectedKey) rememberFormDraft(selectedKey, editGesture);
  paintDraftMarks();
  syncHkFromValue();
}

/* 录制 / 手填后统一从这里写「值」：补发 input 事件，草稿立刻记住，不会被状态刷新冲掉 */
function setComboInput(v) {
  const el = $("#sel-value");
  if (!el) return;
  el.value = v;
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function fillSceneSelect(selected) {
  const sel = $("#sel-scene");
  if (!sel) return;
  sel.innerHTML = sceneNames.map((n) => `<option value="${escHtml(n)}"${n === selected ? " selected" : ""}>${escHtml(n)}</option>`).join("");
}

function fillActionForm(n) {
  const draft = draftsFor(selectedKey)[editGesture];
  const view = gestureView(n, editGesture);
  const d = draft || viewToDraft(view);
  let t = d.type;
  if (t === "hold" && editGesture !== "long") t = "hotkey";   // 1.0.23 的旧配置：按住热键只在长按里
  $("#sel-type").value = t;
  $("#sel-value").value = ["nav", "media", "macro", "scene", "window"].includes(t) ? "" : (d.value || "");
  $("#sel-macro").value = t === "macro" ? (d.macro || "") : "";
  if (t === "media" && d.media) $("#sel-media").value = d.media;
  if (t === "mouse" && d.mouse) $("#sel-mouse").value = d.mouse;
  if (t === "window" && d.window) $("#sel-window").value = d.window;
  if (t === "console") $("#sel-console").value = d.console || "screen";
  $("#sel-enter").checked = !!d.enter;
  $("#sel-secret").checked = !!d.secret;
  const nav = $("#sel-nav");
  const jumps = Array.from({ length: (state?.mainPages || [0]).length }, (_, i) => `跳到第 ${i + 1} 页`);
  // 灯效场景多一组：上一 / 下一灯效页（默认绑在 ◀ ▶ 的长按上）
  const fxNav = keyLayerKind() === "effect" ? ["上一灯效页", "下一灯效页"] : [];
  const opts = [...NAV_PRESETS.slice(0, 4), ...fxNav, "返回上级", "返回上一场景", ...jumps, ...NAV_PRESETS.slice(4)];
  nav.innerHTML = opts.map((p) => `<option value="${p}">${p}</option>`).join("");
  if (t === "nav" && d.nav) nav.value = d.nav;
  fillSceneSelect(t === "scene" ? (d.scene || "") : "");
  // 触发方式标签：当前 / 已设置 / 有未保存草稿
  document.querySelectorAll("#sel-gesture button").forEach((b) => {
    const g = b.dataset.g;
    b.classList.toggle("on", g === editGesture);
    b.classList.toggle("has", !!gestureView(n, g) && g !== "press");
    b.classList.toggle("dirty", !!draftsFor(selectedKey)[g]);
  });
  syncGestureTabs(n);
  applyTypeVisibility(t);
  const dirtyBtn = $("#sel-save-top");
  if (dirtyBtn) dirtyBtn.classList.toggle("dirty", draftsCount(selectedKey) > 0);
  return t;
}

/* 时钟场景：按键只能设动作（存在场景自己的按键层里），不能放图片或图标 */
function keyLayerKind() {
  return state?.keyLayer?.kind || "";
}
function refuseLayerImage() {
  if (!keyLayerKind()) return false;
  toast("时钟场景的屏幕被整屏画面占用：按键只能设动作，不能放图片或图标", 2200);
  return true;
}

function renderEditor() {
  const n = selectedKey;
  const label = $("#sel-label");
  document.body.classList.toggle("key-layer", !!keyLayerKind());
  const saveTop = $("#sel-save-top");
  const clearTop = $("#sel-clear-top");
  const resetTop = $("#sel-reset-top");
  if (saveTop) saveTop.hidden = false;
  if (clearTop) clearTop.hidden = false;
  // 「还原」只给三个导航键：一键回到 上一页 / 主页 / 下一页，且只保留短按
  if (resetTop) resetTop.hidden = !(n === 16 || n === 17 || n === 18);
  if (!n) {
    label.textContent = "未选中按键";
    $("#sel-action").textContent = "未绑定";
    $("#sel-image").textContent = "无（标题 / 编号）";
    $("#sel-nav").hidden = true;
    $("#sel-thumb").style.backgroundImage = "";
    $("#sel-thumb").innerHTML = "<span>拖入图片 / 程序 / 文件夹</span>";
    $("#sel-hint").textContent = "先点一下上面的按键。";
    const rec0 = $("#sel-record");
    if (rec0) {
      rec0.hidden = true;
      rec0.classList.remove("on");
    }
    const row0 = $("#editor-actions-row");
    if (row0) row0.hidden = true;
    const vrow0 = $("#row-value");
    if (vrow0) vrow0.hidden = true;
    applyTypeVisibility("none");
    return;
  }

  const isNav = n > 15;
  const layerName = state?.keyLayer?.scene || "";
  label.textContent = layerName
    ? `时钟场景「${layerName}」· 按键 ${n}${isNav ? "（导航键）" : ""} · 只能设动作`
    : `按键 ${n}${isNav ? "（导航键）" : ""}`;
  const st = state?.keyStyles?.[n] || {};
  const img = state?.keyImages?.[n];
  const act = state?.keyActions?.[n];
  const type = state?.keyActionTypes?.[n] || "launch";
  // 刚拖进来、还没点保存的图标 / 程序：编辑区按「已经放上去了」的样子显示
  const pend = pendingIconOf(n) || pendingIconOf(n, "press");
  const thumb = $("#sel-thumb");
  if (thumb) {
    thumb.classList.add("as-key");
    thumb.style.background = st.bg || "#000";
    if (isNav) {
      thumb.innerHTML = `<span class="thumb-hint">导航键无屏幕</span>`;
    } else {
      const parts = [];
      if (pend && pend.src) parts.push(`<img class="thumb-img" src="${pend.src}" alt="" />`);
      else if (img) parts.push(`<img class="thumb-img" src="/api/key/${n}/raw?v=${Date.now()}" alt="" />`);
      const label = st.text || (img || pend ? "" : String(n));
      if (label) {
        const tw = thumb.clientWidth || 96;
        const fs = Math.max(6, (st.size ?? 20) * (tw / 64));
        const align = st.pos === "top" ? "flex-start" : (st.pos === "bottom" ? "flex-end" : "center");
        parts.push(`<span class="thumb-label" style="color:${st.color || "#e8eefc"};`
          + `opacity:${(st.opacity ?? 100) / 100};font-size:${fs}px;line-height:1.15;`
          + `padding:${Math.max(1, (3 * tw) / 64)}px;align-items:${align}">`
          + `${splitLabel(label, st.size ?? 20).map(escHtml).join("<br>")}</span>`);
      }
      thumb.innerHTML = parts.join("");
    }
  }
  // 同一个键还在编辑中：服务器推回来的是上一拍的值，别覆盖用户正在打的字（换了键才整体回填）
  const sameKey = renderEditor._key === n;
  renderEditor._key = n;
  const fill = (sel, v) => (sameKey ? setVal($(sel), v) : ($(sel).value = v));
  fill("#sel-text", st.text || "");
  fill("#sel-fg", st.color || "#e8eefc");
  fill("#sel-bg", st.bg || "#000000");
  fill("#sel-opacity", st.opacity ?? 100);
  if (!sameKey || !isBusy($("#sel-opacity"))) $("#sel-opacity-val").textContent = `${st.opacity ?? 100}%`;
  fill("#sel-size", st.size ?? 20);
  if (!sameKey || !isBusy($("#sel-size"))) $("#sel-size-val").textContent = `${st.size ?? 20}`;
  fill("#sel-pos", st.pos || "center");

  $("#sel-action").textContent = !act ? "未绑定"
    : type === "nav" ? `导航：${act}` : type === "hold" ? `${act}` : `打开：${act}`;
  $("#sel-image").textContent = isNav ? "导航键无屏幕"
    : ((img || pend?.src) ? "单独图片 / 动图" : "无（标题 / 编号）");

  const actType = fillActionForm(n);
  const curDraft = draftsFor(selectedKey)[editGesture];
  if (editGesture !== "press") {
    const shown = curDraft ? { label: draftLabel(curDraft) } : gestureView(n, editGesture);
    $("#sel-action").textContent = `${gestureLabel(editGesture)}：${shown?.label || "未设置"}${curDraft ? "（未保存）" : ""}`;
  } else if (curDraft) {
    $("#sel-action").textContent = "短按：未保存的改动";
  }
  // 拖进来的程序：功能行直接显示它，保存后就变成这个行为
  if (pend && pend.kind === "program") $("#sel-action").textContent = `打开：${pend.name}`;

  let hint = editGesture !== "press"
    ? `${gestureLabel(editGesture)}（${editGesture === "long" ? "按住 0.5 秒" : "0.3 秒内按两下"}）时执行。设置后，短按会在松开${editGesture === "double" ? "约 0.3 秒" : ""}后才触发。`
    : isNav
      ? "导航键默认：左=上一页，中=主页，右=下一页；也可以改成打开程序、网页或热键。"
      : "拖图片换画面；拖程序 / 快捷方式 / 脚本 / 文件夹绑定动作，按下即打开。";
  if (draftsCount(selectedKey)) hint = "有未保存的改动 —— 点右上角「保存」生效。" + hint;
  if (pend) hint = "已经放到这个键上了：标题 / 颜色可以直接改，点右上角「保存」写进按键（点空白处或换键就撤销）。" + hint;
  if (longIsHold(selectedKey)) {
    hint = "长按 =「按住热键」：按下即生效（不用等 0.5 秒），松开结束；这个键的短按和双击已自动屏蔽。可以只填修饰键组合，如 ctrl+win（按住说话 / 长按油门）。不用键盘录入也行：在「快速选」里点 Ctrl、Win 两个按钮，主键选「不加主键」即可；「值」也能直接手填。"
      + (draftsCount(selectedKey) ? " 有未保存的改动，点右上角「保存」生效。" : "");
  }
  const curType = $("#sel-type").value;
  if ((curType === "hotkey" || curType === "toggle") && !hint.includes("快速选")) {
    hint += " 快捷键不用键盘录入：在「快速选」里点修饰键按钮 + 选主键，自动填进「值」。";
  }
  $("#sel-hint").textContent = hint;
}

/* ------------------------------------------------------------------ 拖放绑定 */
async function uploadTree(entry, prefix, budget) {
  if (budget.count > 400 || budget.bytes > 200 * 1024 * 1024) return;
  if (entry.isFile) {
    const file = await new Promise((res, rej) => entry.file(res, rej));
    budget.count += 1;
    budget.bytes += file.size;
    await upload(file, prefix + file.name);
    return;
  }
  if (entry.isDirectory) {
    const reader = entry.createReader();
    let all = [];
    for (;;) {
      const batch = await new Promise((res) => reader.readEntries(res));
      if (!batch.length) break;
      all = all.concat(batch);
    }
    for (const child of all) {
      await uploadTree(child, prefix + entry.name + "/", budget);
    }
  }
}

/* 从拖放数据里捞真实路径：Edge 从资源管理器拖文件时会带上 file:/// 形式的地址 */
function filePathFromDt(dt) {
  if (!dt) return "";
  let raw = "";
  try { raw = dt.getData("text/uri-list") || ""; } catch (_) { /* 有的浏览器不给读 */ }
  if (!raw) {
    try { raw = dt.getData("text/plain") || ""; } catch (_) { /* 同上 */ }
  }
  for (const line of String(raw).split(/\r?\n/)) {
    let s = line.trim();
    if (!s || s.startsWith("#")) continue;
    if (/^file:\/\//i.test(s)) {
      try { s = decodeURIComponent(s.replace(/^file:\/\/\//i, "")); } catch (_) { continue; }
    }
    if (/^\/[A-Za-z]:\//.test(s)) s = s.slice(1);
    s = s.replace(/\//g, "\\");
    if (/^[A-Za-z]:\\/.test(s)) return s;
  }
  return "";
}

function fileToBase64(file) {
  return new Promise((resolve) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result || "").replace(/^data:[^,]*,/, ""));
    fr.onerror = () => resolve("");
    fr.readAsDataURL(file);
  });
}

/* 先把「拖进来的程序」解析成真实路径，解析不出来才弹选择窗口 */
async function resolveProgram(file, pathHint) {
  const body = { name: file.name, size: file.size };
  if (pathHint) body.path = pathHint;
  if (!pathHint && /\.lnk$/i.test(file.name) && file.size && file.size < 4 * 1024 * 1024) {
    body.data = await fileToBase64(file);
  }
  try {
    return await post("/api/program/resolve", body);
  } catch (_) {
    return { ok: false };
  }
}

async function handleFile(key, file, pathHint) {
  const isImage = /\.(png|jpe?g|gif|webp|bmp)$/i.test(file.name);
  if (isImage) {
    if (refuseLayerImage()) return;
    // 先放到键上显示出来，点「保存」才真正写进按键
    const up = await upload(file);
    if (!up?.ok) {
      toast(up?.error || "上传失败", 2200);
      return;
    }
    setPendingIcon(key, editGesture, {
      kind: "image",
      name: up.file,
      src: `/api/asset?p=${encodeURIComponent(up.file)}&v=${Date.now()}`,
      label: "图片",
    });
    return;
  }
  // 程序 / 快捷方式：先自己解析路径（拖 href / 解析 .lnk / 按名字找），实在找不到才让用户选
  if (/\.(exe|lnk|bat|cmd|com|msi|appref-ms|ps1|vbs)$/i.test(file.name)) {
    const hit = await resolveProgram(file, pathHint);
    if (hit.ok && hit.path) {
      setPendingIcon(key, editGesture, {
        kind: "program",
        path: hit.path,
        name: hit.name || file.name,
        src: `/api/program/icon?path=${encodeURIComponent(hit.path)}&v=${Date.now()}`,
      });
      return;
    }
    const go = await confirmDialog(
      `「${escHtml(file.name)}」没在常见目录里找到。<br><small>浏览器拿不到拖进来的完整路径，`
      + `点「确定」后会弹一个选择窗口，在里面选它一次就能绑上。</small>`);
    if (!go) return;
    const picked = await post("/api/key/pick-program", {});
    if (!picked.ok) {
      toast("没选程序，绑定取消", 1600);
      return;
    }
    setPendingIcon(key, editGesture, {
      kind: "program",
      path: picked.path,
      name: picked.name || file.name,
      src: `/api/program/icon?path=${encodeURIComponent(picked.path)}&v=${Date.now()}`,
    });
    return;
  }
  // 快捷方式类：解析出网址，类型自动设为「打开网页」
  if (/\.(url|webloc|website)$/i.test(file.name)) {
    let url = "";
    try {
      const text = await file.text();
      const m = text.match(/URL\s*=\s*(\S+)/i) || text.match(/<string>(https?:\/\/[^<]+)<\/string>/i);
      if (m) url = m[1].trim();
    } catch (_) { /* ignore */ }
    if (url) {
      const r = await post("/api/key/action", { key, type: "url", url });
      if (!r.ok) toast("网页绑定失败");
      else toast(`已设为打开网页：${url.slice(0, 40)}`);
      return;
    }
  }
  const up = await upload(file, file.name);
  const target = up.target || up.file;
  const r = await post("/api/key/action", { key, path: target });
  if (!r.ok) toast("绑定失败：找不到该路径");
}

async function dropWallpaper(dt) {
  if (!dt) return;
  const file = dt.files?.[0] || dt.items?.[0]?.getAsFile?.();
  if (!file) return;
  if (!/\.(png|jpe?g|webp|bmp)$/i.test(file.name)) {
    toast("壁纸只支持图片文件", 1800);
    return;
  }
  const up = await upload(file);
  const r = await post("/api/wallpaper/file", { file: up.file });
  if (!r.ok) {
    toast("壁纸设置失败", 1800);
    return;
  }
  await refreshState();
  toast("壁纸已替换", 1400);
}

async function dropOnKey(key, dt) {
  if (!dt) return;
  // 真实路径要在 drop 事件这一拍就读出来，事件过后 dataTransfer 就空了
  const pathHint = filePathFromDt(dt);
  const items = [...(dt.items || [])];
  const entry = items[0]?.webkitGetAsEntry?.();
  try {
    if (entry?.isDirectory) {
      toast("正在导入文件夹…", 1500);
      await uploadTree(entry, "", { count: 0, bytes: 0 });
      const r = await post("/api/key/action", {
        key, path: `assets/uploads/dropped/${entry.name}`,
      });
      if (!r.ok) toast("文件夹绑定失败");
      else toast(`已绑定文件夹：${entry.name}`);
    } else if (entry) {
      const file = await new Promise((res, rej) => entry.file(res, rej));
      await handleFile(key, file, pathHint);
    } else if (dt.files?.[0]) {
      await handleFile(key, dt.files[0], pathHint);
    }
  } catch (err) {
    toast("拖入失败：" + err.message);
  }
  await refreshState();
}

/* ------------------------------------------------------------------ 状态 */

function applyMode(mode) {
  document.querySelectorAll("#modes .chip").forEach((c) => {
    c.classList.toggle("active", c.dataset.mode === mode);
  });
  $("#mode-label").textContent = MODE_NAMES[mode] || mode;
  $("#mode-desc").textContent = MODE_DESC[mode] || "";
  const clr = $("#clear-led");
  if (clr) clr.hidden = mode !== "custom";
}

// 灯光状态单独应用一份：按键里的「控制台 → 灯光开关 / 灯光效果切换」改了以后，
// 服务端会推一条 lighting，这里把色盘、亮度、速度、模式按钮一起跟上
function applyLighting(L) {
  if (!L) return;
  currentColor = L.color || currentColor;
  ledBrightness = L.brightness ?? 100;
  const colorEl = $("#color");
  setVal(colorEl, currentColor);
  const hexEl = $("#color-hex");
  if (hexEl) hexEl.textContent = String(currentColor).toUpperCase();
  syncSwatch();
  const brightEl = $("#led-brightness");
  if (!isBusy(brightEl)) {
    setVal(brightEl, ledBrightness);
    const brightVal = $("#led-brightness-val");
    if (brightVal) brightVal.textContent = ledBrightness;
  }
  const speedEl = $("#speed");
  if (!isBusy(speedEl)) {
    setVal(speedEl, L.speed);
    const speedVal = $("#speed-val");
    if (speedVal && L.speed != null) speedVal.textContent = Number(L.speed).toFixed(1) + "×";
  }
  applyMode(L.mode);
  if (Array.isArray(L.custom) && L.custom.length === 24) {
    localCustom = L.custom.map((c) => [...c]);
  }
}

function setSwitch(el, on) {
  if (!el) return;
  el.classList.toggle("on", !!on);
  el.setAttribute("aria-checked", on ? "true" : "false");
}

function applyRotation() {
  const stage = $("#ring-stage");
  const wrap = $("#ring-wrap");
  if (!stage || !wrap) return;
  const rot = (state?.rotation ?? 0) % 360;
  const side = rot % 180 !== 0;
  // 竖放时舞台变高、键盘尺寸和比例保持不变（不缩小），只转方向
  stage.style.aspectRatio = side ? "1" : "1.35";
  stage.style.maxHeight = "none";
  const w = stage.clientWidth;
  if (!w) return;
  wrap.style.width = `${w}px`;
  wrap.style.aspectRatio = "1.35";
  if (side && stage.clientHeight < w) stage.style.height = `${w}px`;
  else stage.style.height = "";
  wrap.style.transform = `translate(-50%, -50%) rotate(${rot}deg)`;
  document.querySelectorAll("#rotate-group [data-rot]").forEach((b) => b.classList.toggle("on", Number(b.dataset.rot) === rot));
  document.documentElement.style.setProperty("--rot", `${rot}deg`);
  const names = { 0: "正向摆放", 90: "顺时针竖放", 180: "倒置", 270: "逆时针竖放" };
  $("#rot-label").textContent = names[rot] || `${rot}°`;
  layoutBoard();
}

async function fetchState() {
  const res = await fetch("/api/state", { cache: "no-store" });
  return res.json();
}

// 多处同时要求刷新时合并成一次；后发先至的旧结果直接丢掉
let refreshSeq = 0;
let refreshing = null;
let refreshAgain = false;
async function refreshState() {
  if (refreshing) {               // 正在刷：等它结束后再补刷一次（拿最新的），期间的请求都合并
    refreshAgain = true;
    return refreshing;
  }
  refreshing = (async () => {
    do {
      refreshAgain = false;
      const seq = ++refreshSeq;
      try {
        const s = await fetchState();
        if (seq === refreshSeq) applyState(s);
      } catch (err) {
        console.error("刷新状态失败", err);
      }
    } while (refreshAgain);
  })();
  try {
    await refreshing;
  } finally {
    refreshing = null;
  }
}

/* 时钟（灯效）场景：预览区整板图 + 外圈灯珠。宿主每帧渲染一整块 1000×740 的 JPEG，这里 ~10fps 拉最新一帧。 */
let fxPreviewImg = null;
let fxPreviewUrl = null;
let fxPreviewTimer = 0;

function stopEffectPreview() {
  if (fxPreviewTimer) { clearTimeout(fxPreviewTimer); fxPreviewTimer = 0; }
  if (fxPreviewUrl) { URL.revokeObjectURL(fxPreviewUrl); fxPreviewUrl = null; }
  if (fxPreviewImg) { fxPreviewImg.hidden = true; fxPreviewImg.removeAttribute("src"); }
}

async function fxPreviewTick() {
  fxPreviewTimer = 0;
  const eff = state && state.effect;
  if (!eff || !eff.active) return;
  const t0 = performance.now();
  try {
    const res = await fetch(`/api/effect/preview.jpg?r=${eff.revision ?? 0}-${eff.previewRev ?? 0}-${Date.now()}`, { cache: "no-store" });
    if (res.ok && (res.headers.get("Content-Type") || "").startsWith("image/")) {
      const url = URL.createObjectURL(await res.blob());
      const next = new Image();
      next.src = url;
      try { await next.decode(); } catch (_) { /* 没有 decode 就直接用 */ }
      if (fxPreviewImg && state && state.effect && state.effect.active) {
        const old = fxPreviewUrl;
        fxPreviewUrl = url;
        fxPreviewImg.src = url;
        fxPreviewImg.hidden = false;
        if (old) URL.revokeObjectURL(old);
      } else {
        URL.revokeObjectURL(url);
      }
    }
  } catch (_) { /* 预览拉不到不影响设备 */ }
  if (state && state.effect && state.effect.active) {
    fxPreviewTimer = setTimeout(fxPreviewTick, Math.max(20, 100 - (performance.now() - t0)));
  }
}

function applyEffectPreview(eff) {
  const on = !!(eff && eff.active);
  document.body.classList.toggle("effect-scene", on);
  if (!on) { stopEffectPreview(); return; }
  if (!fxPreviewImg) fxPreviewImg = $("#fx-board-preview");
  if (!fxPreviewImg) {
    const wrap = $("#ring-wrap");
    if (!wrap) return;
    fxPreviewImg = document.createElement("img");
    fxPreviewImg.id = "fx-board-preview";
    fxPreviewImg.alt = "时钟整板预览";
    fxPreviewImg.hidden = true;
    wrap.appendChild(fxPreviewImg);
  }
  if (!fxPreviewTimer) fxPreviewTick();
}

function applyState(s) {
  state = s;
  const d = s.device;

  const status = $("#status");
  status.className = "status " + (d.connected ? "on" : "off");
  $("#status-text").textContent = d.connected
    ? `已连接 ${d.info?.firmware ? "· " + d.info.firmware : ""}`
    : d.error || "未连接";

  const offlineLong = !d.connected && performance.now() > 6000;
  $("#banner").classList.toggle("hidden", !offlineLong);
  if (offlineLong) {
    $("#banner").textContent =
      "还没连上 M18：① 检查 / 重新插拔 USB 线 ② 确认压缩包已完整解压、ws-sdk 文件夹和 M18Console.exe 在一起"
      + " ③ 安全软件拦截时选「允许」。仍不行可点右上「设备设置 → 重新连接并接管」。详见程序文件夹里的「使用说明.txt」。";
  }

  const L = s.lighting;
  if (s.frame) paintDots(s.frame);
  applyLighting(L);

  if (!isBusy($("#screen-brightness"))) {
    setVal($("#screen-brightness"), s.screenBrightness);
    $("#screen-brightness-val").textContent = s.screenBrightness;
  }

  const standby = s.standby ?? 300;
  $("#standby-sec").value = standby;
  $("#standby-sec-val").textContent = `${standby} 秒`;
  setSwitch($("#reverse-led"), s.effectReverse);
  setSwitch($("#mute-btn"), s.inputMuted);
  setSwitch($("#autostart-btn"), s.autostart);
  const note = $("#autostart-note");
  if (note) note.textContent = s.autostartOther ? `（当前是${s.autostartOther}开机自启，打开这里会改成${s.edition}）` : "";
  setSwitch($("#closetotray-btn"), s.closeToTray !== false);
  const ver = $("#app-version");
  if (ver && s.version) ver.textContent = `v${s.version} · ${s.edition || "本地控制台"}`;
  if (ver && s.edition) {
    ver.textContent = ver.textContent.replace(/ · .*$/, ` · ${s.edition}`);
    ver.title = `数据目录：${s.dataDir}`;
  }
  const wpBtn = $("#wallpaper-toggle");
  if (wpBtn) {
    const on = s.wallpaper?.enabled !== false;
    wpBtn.classList.toggle("on", on);
    wpBtn.setAttribute("aria-checked", on ? "true" : "false");
  }
  const abSec = s.autoBlank ?? 0;
  const abBtn = $("#autoblank-toggle");
  if (abBtn) {
    abBtn.classList.toggle("on", abSec > 0);
    abBtn.setAttribute("aria-checked", abSec > 0 ? "true" : "false");
    const row = $("#autoblank-row");
    if (row) row.hidden = !(abSec > 0);
    if (abSec > 0) {
      $("#autoblank-sec").value = abSec;
      $("#autoblank-val").textContent = `${abSec} 秒`;
    }
  }
  setSwitch($("#sleep-btn"), !s.screenOff);

  const view = s.view || { fit: "cover", zoom: 1, ox: 0, oy: 0 };
  const zoomEl = $("#wp-zoom");
  if (zoomEl) {
    zoomEl.value = view.zoom;
    $("#wp-zoom-val").textContent = Math.round(view.zoom * 100) + "%";
  }
  const sb = s.standbyBrightness ?? 60;
  const sbEl = $("#standby-brightness");
  if (sbEl) {
    sbEl.value = sb;
    $("#standby-brightness-val").textContent = sb;
  }
  document.querySelectorAll(".fit-btn").forEach((b) => {
    b.classList.toggle("on", b.dataset.fit === view.fit);
  });

  const info = d.info || {};
  $("#device-info").innerHTML = [
    ["状态", d.connected ? "已连接" : d.error || "未连接"],
    ["VID / PID", `${info.vid || "-"} / ${info.pid || "-"}`],
    ["序列号", info.serial || "-"],
    ["固件", info.firmware || "-"],
    ["按键", `${info.keys || 15} 个可显示键 + 3 个导航键`],
    ["灯带", `${info.leds || 24} 颗 RGB`],
    ["壁纸", s.wallpaper?.file || "-"],
    ["设备路径", info.path || "-"],
  ].map(([k, v]) => `<dt>${k}</dt><dd>${escHtml(v)}</dd>`).join("");

  try {
    applyRotation();
    refreshBoard();
    renderEditor();
    applyEffectPreview(s.effect);
  } catch (err) {
    console.error("控制台渲染失败", err);
    try {
      toast(`渲染错误：${err && err.message ? err.message : err}`, 8000);
    } catch (_) { /* ignore */ }
  }
  const mains = s.mainPages || [s.page ?? 0];
  const path = s.folderPath || [];
  const inFolder = !!(s.pageFolder || [])[s.page ?? 0];
  const root = path.length ? path[0].index : (s.page ?? 0);
  const pos = Math.max(0, mains.indexOf(root)) + 1;
  const names = s.pageNames || [];
  const rootName = names[root] || `第 ${pos} 页`;
  $("#page-label").textContent = inFolder
    ? `${rootName} › ${path.slice(1).map((p) => p.name).join(" › ")}`
    : `${rootName}（${pos}/${mains.length}）`;
  $("#page-label").classList.toggle("in-folder", inFolder);
  $("#page-back").hidden = !inFolder;
  $("#page-add").hidden = inFolder;
  $("#page-del").textContent = inFolder ? "删除文件夹" : "删除";
  renderLog(s.events || []);
}

function renderLog(events) {
  const box = $("#log");
  if (!box) return;
  if (!events.length) {
    box.innerHTML = '<div class="log-empty">还没有按键事件，按下 M18 上的任意键试试。</div>';
    return;
  }
  box.innerHTML = events.map((e) => {
    const down = e.state === 1;
    const time = new Date(e.t * 1000).toLocaleTimeString("zh-CN", { hour12: false });
    return `<div class="log-row">
      <span class="k">键 ${e.key}</span>
      <span class="s ${down ? "down" : "up"}">${down ? "按下" : "松开"}</span>
      <span class="t">${time}</span>
    </div>`;
  }).join("");
}

/* ------------------------------------------------------------------ 色板 */
function buildSwatches() {
  const box = $("#swatches");
  box.innerHTML = "";
  SWATCHES.forEach((c) => {
    const el = document.createElement("button");
    el.className = "sw";
    el.dataset.color = c;
    el.style.background = c;
    el.title = c;
    el.addEventListener("click", () => setColor(c));
    box.appendChild(el);
  });
  syncSwatch();
}

function syncSwatch() {
  document.querySelectorAll("#swatches .sw").forEach((el) => {
    el.classList.toggle("active",
      String(el.dataset.color || "").toLowerCase() === String(currentColor || "").toLowerCase());
  });
}

function setColor(c) {
  currentColor = c;
  $("#color").value = c;
  $("#color-hex").textContent = c.toUpperCase();
  syncSwatch();
  pushLighting({ color: c, mode: state?.lighting?.mode === "off" ? "solid" : undefined });
}

/* ------------------------------------------------------------------ 交互 */
function bindUI() {
  // 设备设置弹窗
  const modal = $("#device-modal");
  const openDevice = () => modal && modal.classList.remove("hidden");
  const closeDevice = () => modal && modal.classList.add("hidden");
  $("#device-btn")?.addEventListener("click", openDevice);
  $("#device-close")?.addEventListener("click", closeDevice);
  modal?.addEventListener("pointerdown", (e) => {
    if (e.target === modal) closeDevice();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeDevice();
  }, true);

  document.querySelectorAll("#modes .chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      applyMode(chip.dataset.mode);
      pushLighting({ mode: chip.dataset.mode });
    });
  });

  $("#color").addEventListener("input", (e) => setColor(e.target.value));

  $("#led-brightness").addEventListener("input", (e) => {
    ledBrightness = Number(e.target.value);
    $("#led-brightness-val").textContent = ledBrightness;
    if (lastFrame) paintDots(lastFrame);
    pushLighting({ brightness: ledBrightness });
  });

  $("#speed").addEventListener("input", (e) => {
    const v = Number(e.target.value);
    $("#speed-val").textContent = v.toFixed(1) + "×";
    pushLighting({ speed: v });
  });

  // 以前每次 input 都新建一个节流函数 = 根本没节流，拖一下发几十个请求，还被服务器推回来的旧值拽回去
  const pushScreenB = throttle((v) => post("/api/screen-brightness", { value: v }), 120);
  $("#screen-brightness").addEventListener("input", (e) => {
    $("#screen-brightness-val").textContent = e.target.value;
    pushScreenB(Number(e.target.value));
  });

  $("#reset-led").addEventListener("click", async () => {
    applyState(await post("/api/lighting/reset"));
    toast("灯光已恢复默认（流光）", 1400);
  });
  $("#clear-led").addEventListener("click", () => fillAll([0, 0, 0]));
  $("#wake-btn").addEventListener("click", () => post("/api/device/wake"));

  document.querySelectorAll("#rotate-group [data-rot]").forEach((btn) => btn.addEventListener("click", async () => {
    const r = await post("/api/rotation", { value: Number(btn.dataset.rot) });
    if (state) state.rotation = r.rotation;
    applyRotation();
    refreshBoard();
    toast({ 0: "正向摆放", 90: "顺时针竖放", 180: "倒置", 270: "逆时针竖放" }[r.rotation] + "：图标已自动转正", 1600);
  }));
  window.addEventListener("resize", () => applyRotation());

  /* 壁纸 */
  const pushView = throttle(async (patch) => {
    await post("/api/wallpaper/view", patch);
    if (state) state.view = { ...(state.view || {}), ...patch };
    refreshBoard();
  }, 220);
  const bindView = (sel, key, fmt) => {
    const el = $(sel);
    if (!el) return;
    el.addEventListener("input", () => {
      const v = Number(el.value);
      const out = $(sel + "-val");
      if (out) out.textContent = fmt(v);
      pushView({ [key]: v });
    });
  };
  bindView("#wp-zoom", "zoom", (v) => Math.round(v * 100) + "%");

  // 在壁纸预览上拖动 = 平移壁纸显示位置（拖动时纯前端跟手，松手才写回服务端）
  const wpHolder = $("#wp-thumb");
  const wpImg = $("#wp-preview");
  if (wpHolder && wpImg) {
    let drag = null;
    wpHolder.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      drag = {
        x: e.clientX, y: e.clientY,
        ox: state?.view?.ox ?? 0, oy: state?.view?.oy ?? 0,
        moved: false,
      };
      wpImg.style.transition = "none";
      wpHolder.classList.add("dragging");
      try { wpHolder.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      e.preventDefault();
    });
    wpHolder.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) drag.moved = true;
      // 直接用屏幕像素位移，做到完全跟手
      wpImg.style.transform = `translate(${dx}px, ${dy}px)`;
    });
    const finishDrag = (e) => {
      if (!drag) return;
      const dx = (e?.clientX ?? drag.x) - drag.x;
      const dy = (e?.clientY ?? drag.y) - drag.y;
      const moved = drag.moved;
      const baseOx = drag.ox;
      const baseOy = drag.oy;
      drag = null;
      wpHolder.classList.remove("dragging");
      if (!moved) {
        wpImg.style.transform = "";
        return;
      }
      // 注意：这里不清 transform，等新图加载完再清（refreshBoard 的 onload），
      // 否则松手瞬间会先弹回原位再跳到新位置。
      const gap = KEY_GAP;
      const canvasW = 5 * 64 + 4 * gap;
      const scale = canvasW / Math.max(1, wpImg.clientWidth);
      const ox = Math.max(-400, Math.min(400, Math.round(baseOx + dx * scale)));
      const oy = Math.max(-400, Math.min(400, Math.round(baseOy + dy * scale)));
      pushView({ ox, oy });
    };
    wpHolder.addEventListener("pointerup", finishDrag);
    wpHolder.addEventListener("pointercancel", finishDrag);
  }

  document.querySelectorAll(".fit-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".fit-btn").forEach((b) => b.classList.remove("on"));
      btn.classList.add("on");
      // 换填充方式时把偏移归零，避免上一张图的位移带过来导致画面歪掉
      if (state) state.view = { ...(state.view || {}), fit: btn.dataset.fit, ox: 0, oy: 0 };
      pushView({ fit: btn.dataset.fit, ox: 0, oy: 0 });
    });
  });

  $("#choose-wallpaper").addEventListener("click", () => $("#wallpaper-file").click());
  $("#wallpaper-file").addEventListener("change", async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      const up = await upload(f);
      const r = await post("/api/wallpaper/file", { file: up.file });
      if (r.ok) refreshBoard();
    } catch (err) {
      toast("壁纸设置失败：" + err.message);
    }
  });

  $("#calibrate").addEventListener("click", async () => {
    await post("/api/wallpaper/calibrate");
    refreshBoard();
  });

  $("#reverse-led").addEventListener("click", async () => {
    const v = !(state?.effectReverse);
    const r = await post("/api/lighting/reverse", { value: v });
    if (state) state.effectReverse = r.value;
    setSwitch($("#reverse-led"), r.value);
    toast(r.value ? "灯效方向：反向" : "灯效方向：正向", 1200);
  });

  $("#sleep-btn").addEventListener("click", async () => {
    const off = !(state?.screenOff);
    if (state) state.screenOff = off;
    setSwitch($("#sleep-btn"), !off);
    const r = await post(off ? "/api/device/sleep" : "/api/device/wake");
    if (state) state.screenOff = r.screenOff ?? off;
    setSwitch($("#sleep-btn"), !(state?.screenOff));
    toast(off ? "已息屏" : "已亮屏", 1200);
  });

  $("#wallpaper-toggle").addEventListener("click", async () => {
    const v = !(state?.wallpaper?.enabled ?? true);
    const r = await post("/api/wallpaper/toggle", { value: v });
    const btn = $("#wallpaper-toggle");
    btn.classList.toggle("on", !!r.value);
    btn.setAttribute("aria-checked", r.value ? "true" : "false");
    if (state) state.wallpaper = { ...(state.wallpaper || {}), enabled: r.value };
    if (v) {                                   // 二选一：开待机画面 -> 关自动息屏
      if (state) state.autoBlank = 0;
      const ab = $("#autoblank-toggle");
      if (ab) {
        ab.classList.remove("on");
        ab.setAttribute("aria-checked", "false");
      }
      const row = $("#autoblank-row");
      if (row) row.hidden = true;
    }
    toast(r.value ? "待机壁纸已启用（自动息屏已关闭）" : "待机壁纸已停用", 1600);
  });

  const autoblankSec = () => Number($("#autoblank-sec")?.value || 300);
  const paintAutoblank = (sec) => {
    const on = sec > 0;
    const btn = $("#autoblank-toggle");
    if (btn) {
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-checked", on ? "true" : "false");
    }
    const row = $("#autoblank-row");
    if (row) row.hidden = !on;
    if (on) {
      $("#autoblank-sec").value = sec;
      $("#autoblank-val").textContent = `${sec} 秒`;
    }
    if (state) state.autoBlank = sec;
  };
  $("#autoblank-toggle")?.addEventListener("click", async () => {
    const on = !((state?.autoBlank ?? 0) > 0);
    const r = await post("/api/autoblank", { enabled: on, sec: autoblankSec() });
    paintAutoblank(r.autoBlank ?? 0);
    if (state) state.wallpaper = { ...(state.wallpaper || {}), enabled: r.wallpaperEnabled !== false };
    const wp = $("#wallpaper-toggle");
    if (wp) {
      const wpOn = r.wallpaperEnabled !== false;
      wp.classList.toggle("on", wpOn);
      wp.setAttribute("aria-checked", wpOn ? "true" : "false");
    }
    toast(on ? `自动息屏已开启：空闲 ${r.autoBlank} 秒后关屏（待机画面已关闭）` : "自动息屏已关闭", 1800);
  });
  const pushAutoblank = throttle(async (sec) => {
    const r = await post("/api/autoblank", { enabled: true, sec });
    paintAutoblank(r.autoBlank ?? sec);
  }, 400);
  $("#autoblank-sec")?.addEventListener("input", (e) => {
    const v = Number(e.target.value);
    $("#autoblank-val").textContent = `${v} 秒`;
    pushAutoblank(v);
  });

  const goPage = async (delta) => {
    applyState(await post("/api/page", { delta }));
    toast(`第 ${(state?.page ?? 0) + 1} 页`, 900);
  };
  $("#page-prev").addEventListener("click", () => goPage(-1));
  $("#page-next").addEventListener("click", () => goPage(1));
  $("#page-add").addEventListener("click", async () => {
    const n = (state?.mainPages || state?.pageNames || []).length;
    if (!(await confirmDialog(`在当前页之后新增一页？<br><small>新页会复制当前页的按键图片和动作，加完一共 ${n + 1} 页。</small>`))) return;
    applyState(await post("/api/page", { add: true }));
  });

  $("#page-rename").addEventListener("click", async () => {
    const idx = state?.page ?? 0;
    const cur = state?.pageNames?.[idx] || `第 ${idx + 1} 页`;
    const name = window.prompt("页面名称", cur);
    if (!name) return;
    await post("/api/page/rename", { index: idx, name });
    await refreshState();
  });

  $("#page-back").addEventListener("click", async () => {
    applyState(await post("/api/folder/back", {}));
  });
  $("#sel-open-folder").addEventListener("click", async () => {
    const pid = gestureView(selectedKey, editGesture)?.spec?.page;
    if (!pid) return;
    selectKey(null);
    applyState(await post("/api/folder/open", { page: pid }));
    toast("已进入文件夹：左上角 11 号键是返回键", 2000);
  });
  $("#page-del").addEventListener("click", async () => {
    const inFolder = !!(state?.pageFolder || [])[state?.page ?? 0];
    if (!inFolder && (state?.mainPages || [0]).length <= 1) {
      toast("至少保留一页", 1400);
      return;
    }
    if (!(await confirmDialog(inFolder
      ? "删除这个文件夹？里面的按键（和子文件夹）会一起删除，放文件夹的那个键也会清空动作。"
      : "删除当前页？页面上的按键图片和动作（含里面的文件夹）会一起删除。"))) return;
    await post("/api/page/delete", { index: state?.page ?? 0 });
    await refreshState();
  });

  $("#wp-reset").addEventListener("click", async () => {
    await post("/api/wallpaper/reset");
    await refreshState();
    toast("壁纸参数已重置", 1200);
  });

  // 把图片拖到壁纸预览上，直接替换壁纸
  const wpBox = $("#wp-preview")?.closest(".wp-thumb") || $("#wp-preview");
  if (wpBox) {
    wpBox.addEventListener("dragover", (e) => {
      e.preventDefault();
      e.stopPropagation();
      wpBox.classList.add("drop-hot");
    });
    wpBox.addEventListener("dragleave", () => wpBox.classList.remove("drop-hot"));
    wpBox.addEventListener("drop", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      wpBox.classList.remove("drop-hot");
      await dropWallpaper(e.dataTransfer);
    });
  }

  $("#mute-btn").addEventListener("click", async () => {
    const v = !(state?.inputMuted);
    const r = await post("/api/device/mute", { value: v });
    if (state) state.inputMuted = r.value;
    setSwitch($("#mute-btn"), r.value);
    toast(r.value ? "已屏蔽按键" : "按键已恢复", 1400);
  });


  $("#default-wallpaper").addEventListener("click", async () => {
    await post("/api/wallpaper/default");
    await refreshState();
  });

  /* 按键编辑区 */
  $("#sel-thumb").addEventListener("dragover", (e) => {
    e.preventDefault();
    $("#sel-thumb").classList.add("dropping");
  });
  $("#sel-thumb").addEventListener("dragleave", () => $("#sel-thumb").classList.remove("dropping"));
  $("#sel-thumb").addEventListener("drop", (e) => {
    e.preventDefault();
    $("#sel-thumb").classList.remove("dropping");
    if (selectedKey) dropOnKey(selectedKey, e.dataTransfer);
  });
  $("#thumb-add").addEventListener("click", () => {
    if (!selectedKey || selectedKey > 15 || refuseLayerImage()) return;
    $("#key-file").value = "";
    $("#key-file").click();
  });

  $("#thumb-clear").addEventListener("click", async () => {
    if (!selectedKey || selectedKey > 15) return;
    dropPendingForKey(selectedKey);   // 还没保存的预览也要一起清掉，不然图还留在格子上
    await post("/api/key/clear", { key: selectedKey });
    toast("已清除该按键的图片", 1200);
    await refreshState();
  });

  $("#key-file").addEventListener("change", async (e) => {
    const f = e.target.files?.[0];
    if (!f || !selectedKey) return;
    try {
      const up = await upload(f);
      if (!up?.ok) {
        toast(up?.error || "上传失败", 2200);
        return;
      }
      // 和其它拖放一样：先显示在键上，点「保存」才写入
      setPendingIcon(selectedKey, editGesture, {
        kind: "image",
        name: up.file,
        src: `/api/asset?p=${encodeURIComponent(up.file)}&v=${Date.now()}`,
        label: "图片",
      });
    } catch (err) {
      toast("图片设置失败：" + err.message);
    }
  });

  // 下拉只改表单，不提交；点「保存」时三种触发方式一起写进服务端
  $("#sel-nav").addEventListener("change", () => {
    if (selectedKey) rememberFormDraft(selectedKey, editGesture);
  });
  $("#sel-type").addEventListener("change", () => {
    hkSeg = 0;
    if (selectedKey) rememberFormDraft(selectedKey, editGesture);
    applyTypeVisibility($("#sel-type").value);
    renderEditor();          // 切到「按住热键」时立刻把短按 / 双击置灰、更新提示
  });
  // 快捷键构造器：鼠标点修饰键 + 选主键，结果直接写进「值」（不用键盘录入，也不受输入法影响）
  fillHkMainOptions();
  document.querySelectorAll("#hk-mods button").forEach((b) => {
    b.addEventListener("click", () => {
      const m = b.dataset.mod;
      hkMain = $("#hk-main").value || "";
      if (hkMods.has(m)) hkMods.delete(m); else hkMods.add(m);
      writeHkValue();
    });
  });
  $("#hk-main")?.addEventListener("change", () => {
    hkMain = $("#hk-main").value || "";
    writeHkValue();
  });
  document.querySelectorAll("#hk-seg button").forEach((b) => {
    b.addEventListener("click", () => {
      hkSeg = Number(b.dataset.seg) || 0;
      syncHkFromValue();
    });
  });
  $("#sel-secret").addEventListener("change", () => applyTypeVisibility($("#sel-type").value));
  document.querySelectorAll("#sel-gesture button").forEach((b) => {
    b.addEventListener("click", () => {
      // 切页签前把当前表单存成草稿，换回来时还在（不再依赖服务端）
      if (selectedKey && draftDiffersFromSaved(selectedKey, editGesture)) rememberFormDraft(selectedKey, editGesture);
      editGesture = b.dataset.g;
      renderEditor();
    });
  });
  // 表单里任何改动都记进草稿：这样服务端推送刷新画面时，正在填的内容不会被冲掉
  ["#sel-value", "#sel-macro", "#sel-media", "#sel-mouse", "#sel-window", "#sel-scene", "#sel-console", "#sel-enter", "#sel-secret", "#sel-nav"].forEach((sel) => {
    const el = $(sel);
    if (!el) return;
    const snap = () => {
      if (!selectedKey) return;
      rememberFormDraft(selectedKey, editGesture);
      paintDraftMarks();
      if (sel === "#sel-value") syncHkFromValue();
    };
    el.addEventListener("input", snap);
    el.addEventListener("change", snap);
  });
  // 切换页签 / 换键时回到「第 1 段」
  document.querySelectorAll("#sel-gesture button").forEach((b) => {
    b.addEventListener("click", () => { hkSeg = 0; });
  });
  $("#sel-pick").addEventListener("click", async () => {
    const r = await post("/api/dialog/pick", { mode: "file" });
    if (r.ok && r.path) {
      $("#sel-value").value = r.path;
      if (selectedKey) rememberFormDraft(selectedKey, editGesture);
    }
  });

  $("#sel-save-top").addEventListener("click", async () => {
    if (!selectedKey) return;
    // 拖上来还没写入的图标 / 图片 / 程序：点保存才真正写进去
    let appliedPending = false;
    if (pendingIconAnyFor(selectedKey).length) {
      const list = pendingIconAnyFor(selectedKey).map(([, v]) => v);
      for (const [id] of pendingIconAnyFor(selectedKey)) delete pendingStore[id];
      const p = list.find((v) => v.kind && v.kind !== "none") || list[0];
      const r = p.kind === "program"
        ? await post("/api/key/bind-program", { key: p.key, path: p.path })
        : await post("/api/key/image", { key: p.key, file: p.name });
      if (!r?.ok) {
        toast(r?.error || "应用失败", 2600);
        refreshCells();
        renderEditor();
        return;
      }
      hideDockPreview();
      await refreshState();
      toast(`按键 ${p.key} 已保存`, 1600);
      appliedPending = true;
    }
    const n = selectedKey;
    // 当前页签的内容也进草稿，这样三种触发方式可以一起提交
    // （只保存了刚拖上来的图标时，别把"没改过的表单"也当成改动）
    if (!appliedPending || draftsCount(selectedKey)) rememberFormDraft(selectedKey, editGesture);
    const order = ["press", "long", "double"];
    const todo = order.filter((g) => draftsFor(selectedKey)[g]);
    if (!todo.length) return;

    // 文件夹被替换：先问一次
    for (const g of todo) {
      const d = draftsFor(selectedKey)[g];
      const before = gestureView(n, g);
      if (before?.type === "folder" && d.type !== "folder"
        && !(await confirmDialog(`按键 ${n} 的${gestureLabel(g)}原来是文件夹「${escHtml(before.value)}」，替换后文件夹和里面的按键会一起删除。继续？`))) return;
      if (d.type === "folder" && n > 15) return toast("导航键没有屏幕，不能做文件夹", 1800);
    }

    const saved = [];
    let failed = "";
    let madeFolder = false;
    for (const g of todo) {
      const d = draftsFor(selectedKey)[g];
      const before = gestureView(n, g);
      const spec = specFromDraft(d, n, g);
      if (!spec) {                                       // 「未绑定」= 清掉
        if (before) {
          await post("/api/key/action/clear", { key: n, gesture: g });
          saved.push(gestureLabel(g));
        }
        continue;
      }
      if (before?.type === "folder" && d.type === "folder" && before.value === spec.name) continue;
      const r = await post("/api/key/action", spec);
      if (r.ok) {
        saved.push(gestureLabel(g));
        if (d.type === "folder" && before?.type !== "folder") madeFolder = true;
      } else if (!failed) {
        failed = {
          toggle: "双状态热键要填两个组合键，用 | 隔开",
          hold: "按住热键要填组合键（如 ctrl+win、f9），两段写法用 | 隔开",
          sound: "找不到这个音频文件",
          text: "要输入的文字不能为空",
        }[d.type] || "路径不存在或内容为空";
      }
    }

    if (saved.length) {
      delete draftsAll[selectedKey];
      toast(`已保存：${saved.join(" + ")}${madeFolder ? "（文件夹已创建，点「打开文件夹编辑」往里放按键）" : ""}`, madeFolder ? 2600 : 1400);
    }
    if (failed) toast("没保存上：" + failed, 2400);
    await refreshState();
  });

  const sendStyle = throttle(async (body) => {
    await post("/api/key/style", body);
  }, 320);
  const pushStyle = (e) => {
    if (!selectedKey || e?.isComposing) return;          // 中文输入法还在组字：等上屏再发
    const body = {
      key: selectedKey,
      text: $("#sel-text").value,
      color: $("#sel-fg").value,
      bg: $("#sel-bg").value,
      opacity: Number($("#sel-opacity").value),
      size: Number($("#sel-size").value),
      pos: $("#sel-pos").value,
    };
    if (state) {                                          // 本地先改，格子立刻跟着变
      state.keyStyles = state.keyStyles || {};
      const { key, ...style } = body;
      state.keyStyles[key] = { ...(state.keyStyles[key] || {}), ...style };
      refreshCells();
    }
    sendStyle(body);       // body 里已带上 key：节流延迟期间切了键也不会写错键
  };
  ["#sel-text", "#sel-fg", "#sel-bg", "#sel-pos"].forEach((sel) => {
    const el = $(sel);
    if (el) el.addEventListener("change", pushStyle);
  });
  ["#sel-opacity", "#sel-size"].forEach((sel) => {
    const el = $(sel);
    if (!el) return;
    el.addEventListener("input", () => {
      const v = Number(el.value);
      const out = $(sel + "-val");
      if (out) out.textContent = sel === "#sel-opacity" ? `${v}%` : `${v}`;
      pushStyle();
    });
  });
  $("#sel-text").addEventListener("input", pushStyle);
  $("#sel-text").addEventListener("compositionend", pushStyle);

  let recording = false;
  let holdRecordMods = null;   // 「按住热键」录制中只按了修饰键时，先记着，松手才确认
  $("#sel-record").addEventListener("click", () => {
    if (!selectedKey) return;
    recording = !recording;
    holdRecordMods = null;
    $("#sel-record").classList.toggle("on", recording);
    if (recording) toast("按下要录制的组合键（Esc 取消）；录不到就再点一下按钮停止，用下面「快速选」的 Ctrl / Shift / Alt / Win 点选，或者直接手填「值」", 3600);
  });
  // 录制中又点进输入框/下拉框：说明想手填，结束录制，把按键让给输入框
  document.addEventListener("focusin", (e) => {
    if (!recording) return;
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) {
      recording = false;
      holdRecordMods = null;
      $("#sel-record").classList.remove("on");
    }
  }, true);
  document.addEventListener("keydown", (e) => {
    if (!recording) return;
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) {
      recording = false;
      holdRecordMods = null;
      $("#sel-record").classList.remove("on");
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") {
      recording = false;
      holdRecordMods = null;
      $("#sel-record").classList.remove("on");
      return;
    }
    const isHold = $("#sel-type").value === "hold";
    // 用物理键位 e.code 而不是 e.key：Shift+1 录成 shift+1 而不是 shift+!
    const k = codeToKeyName(e.code);
    const mods = [];
    if (e.ctrlKey) mods.push("ctrl");
    if (e.shiftKey) mods.push("shift");
    if (e.altKey) mods.push("alt");
    if (e.metaKey) mods.push("win");
    if (!k) {
      // 只按下了修饰键：先等等主键，不弹「不支持」、也不结束录制
      if (!mods.length) {
        toast("这个键暂不支持", 1600);                    // 既不是修饰键也不认识（如 CapsLock 之外的少见键）
        return;
      }
      if (isHold) {
        // 「按住热键」允许只按修饰键（如 ctrl+win 按住说话、长按油门）：先预览，全部松开时再确认
        holdRecordMods = mods;
        setComboInput(mods.join("+"));
      }
      return;
    }
    const parts = mods.concat(k);
    const fnKey = /^f\d+$/.test(k);
    if (!isHold && parts.length < 2 && !fnKey) {
      toast("至少要包含一个修饰键（Ctrl/Alt/Shift/Win），F 键除外", 1600);
      return;
    }
    holdRecordMods = null;
    const combo = parts.join("+");
    if ($("#sel-type").value === "toggle") {
      const cur = $("#sel-value").value.split("|").map((x) => x.trim()).filter(Boolean);
      setComboInput((cur.length === 1 ? [cur[0], combo] : [combo]).join(" | "));
      if (cur.length !== 1) toast("已录第 1 个，再点「录制热键」录第 2 个", 1800);
    } else {
      setComboInput(combo);
      if ($("#sel-type").value !== "hold") $("#sel-type").value = "hotkey";
    }
    applyTypeVisibility($("#sel-type").value);
    recording = false;
    $("#sel-record").classList.remove("on");
  }, true);

  // 只按了修饰键（ctrl+win 之类）：等所有修饰键都松开以后，把记下的组合填进去
  document.addEventListener("keyup", (e) => {
    if (!recording || !holdRecordMods) return;
    if (e.ctrlKey || e.shiftKey || e.altKey || e.metaKey) return;
    const combo = holdRecordMods.join("+");
    holdRecordMods = null;
    setComboInput(combo);
    applyTypeVisibility($("#sel-type").value);
    recording = false;
    $("#sel-record").classList.remove("on");
    toast(`已录：${combo}`, 1500);
  }, true);


  $("#autostart-btn").addEventListener("click", async () => {
    const v = !(state?.autostart);
    const r = await post("/api/autostart", { value: v });
    if (state) state.autostart = r.value;
    setSwitch($("#autostart-btn"), r.value);
    if (r.ok === false) {
      toast("开机自启没设置成功：启动文件夹和注册表都被拦了，把本程序加入安全软件信任区再试", 4200);
    } else {
      toast(r.value ? `已设置开机自启（${state?.edition || ""}）` : "已关闭开机自启", 1600);
    }
    refreshState();
  });

  $("#closetotray-btn").addEventListener("click", async () => {
    const v = !(state?.closeToTray !== false);
    const r = await post("/api/closetotray", { value: v });
    if (state) state.closeToTray = r.value;
    setSwitch($("#closetotray-btn"), r.value);
    toast(r.value ? "关掉界面窗口后会继续在托盘里后台运行" : "关掉界面窗口会直接退出控制台", 2400);
  });

  $("#export-btn").addEventListener("click", async () => {
    const r = await post("/api/config/export");
    const blob = new Blob([JSON.stringify(r.config || {}, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `m18-config-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    toast("配置已导出", 1400);
  });

  $("#import-btn").addEventListener("click", () => $("#import-file").click());
  $("#import-file").addEventListener("change", async (e) => {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (!f) return;
    try {
      const cfg = JSON.parse(await f.text());
      const r = await post("/api/config/import", { config: cfg });
      toast(r.ok ? "配置已导入" : "配置文件格式不对", 2200);
      if (r.ok) await refreshState();
    } catch (_) {
      toast("读取配置文件失败", 2000);
    }
  });

  $("#restore-btn").addEventListener("click", async () => {
    const r = await post("/api/config/backups");
    const items = r.items || [];
    if (!items.length) {
      toast("还没有可用的备份", 1800);
      return;
    }
    const pick = window.prompt(`输入要恢复的备份序号（1 最新）\n\n${items.slice(0, 8).map((n, i) => `${i + 1}. ${n}`).join("\n")}`, "1");
    const idx = Number(pick) - 1;
    if (!(idx >= 0 && idx < items.length)) return;
    const ok = await post("/api/config/restore", { name: items[idx] });
    toast(ok.ok ? "配置已恢复" : "恢复失败", 2000);
    if (ok.ok) await refreshState();
  });

  $("#sel-thumb").addEventListener("contextmenu", (e) => {
    e.preventDefault();
    e.stopPropagation();
    hideKeyMenu();
    showThumbMenu(e.clientX, e.clientY);
  });
  bindSidebar();

  let sceneMenuEl = null;
  const ensureSceneMenu = () => {
    if (sceneMenuEl) return sceneMenuEl;
    sceneMenuEl = document.createElement("div");
    sceneMenuEl.className = "key-menu";
    sceneMenuEl.hidden = true;
    document.body.appendChild(sceneMenuEl);
    sceneMenuEl.addEventListener("pointerdown", (e) => e.stopPropagation());
    sceneMenuEl.addEventListener("click", async (e) => {
      const act = e.target.closest("button")?.dataset.act;
      const name = sceneMenuEl.dataset.name;
      const custom = sceneMenuEl.dataset.custom === "1";
      if (!act || !name) return;
      sceneMenuEl.hidden = true;
      if (act === "mute") {
        const r = await post("/api/scenes", { name, mute: sceneMenuEl.dataset.muted !== "1" });
        renderScenes(r.items || []);
        return;
      }
      if (act === "rename") {
        startInlineRename(name, custom);
      } else if (act === "export") {
        const r = await post("/api/scenes/export", { name });
        if (!r.ok) return toast(r.error || "导出失败", 2000);
        const bin = Uint8Array.from(atob(r.data), (c) => c.charCodeAt(0));
        const a = document.createElement("a");
        a.href = URL.createObjectURL(new Blob([bin], { type: "application/zip" }));
        a.download = r.filename;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 3000);
        toast(`已导出「${name}」（${r.images} 张图片）`, 2600);
      } else if (act === "dup") {
        const r = await post("/api/scenes", { duplicate: name });
        toast(r.ok ? "已复制场景" : "复制失败", 1500);
        renderScenes(r.items || []);
      } else if (act === "apps") {
        const items = (await post("/api/scenes", {})).items || [];
        const cur = items.find((i) => i.name === name)?.apps || [];
        const v = await appsDialog(name, cur);
        if (v === null) return;
        const r = await post("/api/scenes", { link: name, apps: v });
        toast(r.ok ? (v.trim() ? `已关联：${v}` : "已取消关联") : "保存失败", 1800);
        renderScenes(r.items || []);
      } else if (act === "del") {
        if (!(await confirmDialog(`删除场景「${escHtml(name)}」？`))) return;
        const r = await post("/api/scenes", { delete: name });
        renderScenes(r.items || []);
      }
    });
    return sceneMenuEl;
  };
  const showSceneMenu = (x, y, name, custom, muted) => {
    const menu = ensureSceneMenu();
    menu.dataset.name = name;
    menu.dataset.custom = custom ? "1" : "0";
    menu.innerHTML = `<button data-act="rename">重命名</button>`
      + `<button data-act="dup">复制场景</button>`
      + `<button data-act="export">导出场景…</button>`
      + `<button data-act="mute">${muted ? "启用" : "停用（切换时跳过）"}</button>`
      + (custom ? "" : `<button data-act="apps">关联程序…</button>`)
      + (custom ? "" : `<button data-act="del">删除</button>`);
    menu.dataset.muted = muted ? "1" : "0";
    menu.hidden = false;
    menu.style.left = `${Math.min(x, window.innerWidth - 120)}px`;
    menu.style.top = `${Math.min(y, window.innerHeight - 120)}px`;
  };

  // 点菜单外面收起
  document.addEventListener("pointerdown", (e) => {
    if (sceneMenuEl && !sceneMenuEl.hidden && !e.target.closest(".key-menu")) {
      sceneMenuEl.hidden = true;
    }
  }, true);

  const startInlineRename = (name, custom) => {
    const row = [...document.querySelectorAll("#scene-list .scene-row")]
      .find((r) => r.dataset.name === name);
    if (!row) return;
    const label = row.querySelector("b");
    if (!label) return;
    const input = document.createElement("input");
    input.className = "scene-rename";
    input.value = name;
    label.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const commit = async (save) => {
      if (done) return;
      done = true;
      const next = input.value.trim();
      if (save && next && next !== name) {
        const r = await post("/api/scenes", custom
          ? { rename_custom: next }
          : { rename: next, old: name });
        renderScenes(r.items || []);
      } else {
        await reloadScenes();
      }
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); commit(true); }
      else if (e.key === "Escape") { e.preventDefault(); commit(false); }
      e.stopPropagation();
    });
    input.addEventListener("blur", () => commit(true));
    input.addEventListener("click", (e) => e.stopPropagation());
  };

  const renderScenes = (items) => {
    const box = $("#scene-list");
    if (!box) return;
    sceneItems = items;
    box.innerHTML = items.length
      ? items.map((it) => {
        const name = typeof it === "string" ? it : it.name;
        const active = typeof it === "string" ? false : it.active;
        const custom = typeof it === "string" ? false : it.custom;
        const isOfficial = typeof it === "string" ? false : it.official;
        const picked = selectedScene === name;
        return `<div class="row scene-row${active ? " active" : ""}${custom ? " custom" : ""}${isOfficial ? " official" : ""}`
          + `${it.muted ? " muted" : ""}${picked ? " picked" : ""}"`
          + ` data-name="${escHtml(name)}" data-custom="${custom ? 1 : 0}">`
          + `<b title="${isOfficial ? "内置场景" : "拖动可调整顺序"}">`
          + `${it.sceneType === "effect" ? "✦ " : ""}${escHtml(name)}</b>`
          + ((it.apps || []).length ? `<small class="scene-apps" title="前台切到这些程序时自动切换">⇢ ${escHtml(it.apps.join(", "))}</small>` : "")
          + `<span class="scene-ops">${active ? "使用中" : ""}`
          + `<button class="scene-mute${it.muted ? "" : " on"}" data-mute="${escHtml(name)}" title="${it.muted ? "已停用：「下一场景」和关联程序都会跳过它（点击启用）" : "启用中（点击停用，切换场景时跳过）"}"><span></span></button></span>`
          + "</div>";
      }).join("")
      : "<div class='row'>还没有场景，点 ＋ 新建</div>";
    box.querySelectorAll(".scene-mute").forEach((btn) => btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const name = btn.dataset.mute;
      const r = await post("/api/scenes", { name, mute: btn.classList.contains("on") });
      renderScenes(r.items || []);
      toast(btn.classList.contains("on") ? `「${name}」已停用，切换场景时跳过` : `「${name}」已启用`, 1600);
    }));
    box.querySelectorAll(".scene-row").forEach((row) => {
      const name = row.dataset.name;
      row.addEventListener("click", async () => {
        if (Date.now() - sceneDragEndedAt < 450) return;        // 刚拖过排序
        if (row.querySelector(".scene-rename")) return;      // 正在改名
        if (!(await pendingDraftsPrompt())) return;
        selectedScene = name;
        renderEditor();
        if (row.classList.contains("active") || row.classList.contains("switching")) return;
        box.querySelectorAll(".scene-row.switching").forEach((r) => r.classList.remove("switching"));
        row.classList.add("switching");
        const r = await post("/api/scenes", { apply: name });
        if (!r.ok) {
          row.classList.remove("switching");
          toast(r.reason || "切换失败", 2800);
          return;
        }
        forceBoardReload();
        toast(`已切换到「${name}」`, 1200);
        await refreshState();
        await reloadScenes();
      });
      row.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        showSceneMenu(e.clientX, e.clientY, name, row.dataset.custom === "1",
          row.classList.contains("muted"));
      });

      // 长按 0.45 秒进入拖动排序（和按键拖动一致的手感）
      let holdTimer = 0;
      let dragging = false;
      const onMove = (e) => {
        if (!dragging) return;
        e.preventDefault();
        const others = [...box.querySelectorAll(".scene-row")].filter((r) => r !== row);
        const hit = others.find((r) => {
          const b = r.getBoundingClientRect();
          return e.clientY >= b.top && e.clientY <= b.bottom;
        });
        if (!hit) return;
        const b = hit.getBoundingClientRect();
        if (e.clientY < b.top + b.height / 2) hit.before(row);
        else hit.after(row);
      };
      const onUp = async () => {
        document.removeEventListener("pointermove", onMove);
        document.removeEventListener("pointerup", onUp);
        document.removeEventListener("pointercancel", onUp);
        document.body.classList.remove("no-select");
        if (!dragging) return;
        dragging = false;
        row.classList.remove("dragging");
        sceneDragEndedAt = Date.now();
        const order = [...box.querySelectorAll(".scene-row")].map((r) => r.dataset.name);
        const r = await post("/api/scenes", { reorder: order });
        if (!r.ok) return toast("排序没保存住", 2000);
        renderScenes(r.items || []);
        toast("场景顺序已保存", 1200);
      };
      row.addEventListener("pointerdown", (e) => {
        if (e.button !== 0 || e.target.closest(".scene-mute, .scene-rename")) return;
        holdTimer = setTimeout(() => {
          dragging = true;
          row.classList.add("dragging");
          document.body.classList.add("no-select");
          document.addEventListener("pointermove", onMove, { passive: false });
          document.addEventListener("pointerup", onUp);
          document.addEventListener("pointercancel", onUp);
        }, 450);
      });
      const cancelHold = () => {
        if (dragging) return;
        clearTimeout(holdTimer);
      };
      row.addEventListener("pointerup", cancelHold);
      row.addEventListener("pointercancel", cancelHold);
      row.addEventListener("pointerleave", cancelHold);
      row.addEventListener("pointermove", (e) => {
        if (dragging) return;
        // 移动了就先取消长按，免得想点一下却进了拖动模式
        if (Math.abs(e.movementX) + Math.abs(e.movementY) > 3) cancelHold();
      });
    });
  };
  const reloadScenes = async () => {
    const r = await post("/api/scenes", {});
    renderScenes(r.items || []);
    sceneNames = (r.items || []).map((i) => i.name);
    const c = $("#scene-count");
    if (c) c.textContent = String((r.items || []).length);
    renderEditor();          // 场景列表变了，编辑区跟着刷新
  };
  window.m18ReloadScenes = reloadScenes;
  const importScene = async (file) => {
    if (!file) return;
    if (!/\.(m18scene|zip)$/i.test(file.name)) return toast("请选择 .m18scene 场景文件", 1800);
    const data = await readAsDataURL(file);
    const r = await post("/api/scenes/import", { data, name: file.name.replace(/\.(m18scene|zip)$/i, "") });
    if (!r.ok) return toast(r.error || "导入失败", 2200);
    selectedScene = r.name;
    renderScenes(r.items || []);
    sceneNames = (r.items || []).map((i) => i.name);
    toast(`已导入「${r.name}」（${r.images} 张图片），单击即可切换`, 3000);
  };
  $("#scene-import").addEventListener("click", () => $("#scene-import-file").click());
  $("#scene-import-file").addEventListener("change", (e) => {
    importScene(e.target.files?.[0]);
    e.target.value = "";
  });
  const sceneBox = $("#scene-list");
  sceneBox.addEventListener("dragover", (e) => {
    if (![...(e.dataTransfer?.types || [])].includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
  });
  sceneBox.addEventListener("drop", (e) => {
    const f = e.dataTransfer?.files?.[0];
    if (!f || !/\.(m18scene|zip)$/i.test(f.name)) return;
    e.preventDefault();
    e.stopPropagation();
    importScene(f);
  });
  $("#scene-add").addEventListener("click", async () => {
    const pick = await newSceneDialog();
    if (!pick) return;
    const r = await post("/api/scenes", { create: pick.name, kind: pick.kind });
    if (!r.ok) return toast(r.reason || "新建失败", 2400);
    selectedScene = r.name;
    await refreshState();
    await reloadScenes();
    renderEditor();
    toast(pick.kind === "effect"
      ? `已新建时钟场景「${pick.name}」`
      : `已新建场景「${pick.name}」`, 2600);
  });
  $("#scene-del-btn").addEventListener("click", async () => {
    const name = selectedScene;
    if (!name) {
      toast("先在列表里选中一个场景", 1600);
      return;
    }
    const items = (await post("/api/scenes", {})).items || [];
    const target = items.find((i) => i.name === name);
    if (target?.custom || target?.builtin) {
      toast("自定义场景不能删除", 1600);
      return;
    }
    if (!(await confirmDialog(`删除场景「${escHtml(name)}」？`))) return;
    const r = await post("/api/scenes", { delete: name });
    selectedScene = null;
    renderScenes(r.items || []);
    renderEditor();
  });
  // 首次场景加载由 boot 与状态请求一起等待，避免编辑区按空列表误判。

  const pushStandbyB = throttle((v) => post("/api/standby-brightness", { value: v }), 250);
  $("#standby-brightness").addEventListener("input", (e) => {
    const v = Number(e.target.value);
    $("#standby-brightness-val").textContent = String(v);
    pushStandbyB(v);
  });

  const pushStandby = throttle((v) => post("/api/standby", { sec: v }), 300);
  $("#standby-sec").addEventListener("input", (e) => {
    const v = Number(e.target.value);
    $("#standby-sec-val").textContent = `${v} 秒`;
    pushStandby(v);
  });

  $("#sel-reset-top").addEventListener("click", async () => {
    if (!selectedKey) return;
    const names = { 16: "上一页", 17: "主页", 18: "下一页" };
    const name = names[selectedKey];
    if (!name) return;
    if (!(await confirmDialog(`把按键 ${selectedKey} 还原成默认的「${name}」？<br><small>长按 / 双击都会清掉，只保留短按。</small>`))) return;
    await post("/api/key/reset-nav", { key: selectedKey });
    delete draftsAll[selectedKey];
    await refreshState();
    renderEditor();
  });

  // 切到控制台窗口不会唤醒待机（只有设备按键或显式操作才会）
  $("#sel-clear-top").addEventListener("click", async () => {
    if (!selectedKey) return;
    if (!(await confirmDialog(`清除按键 ${selectedKey} 的图片、动作和样式？`))) return;
    dropPendingForKey(selectedKey);       // 预览中的图也一起清，不然格子上还留着
    await post("/api/key/clear", { key: selectedKey });
    await post("/api/key/action/clear", { key: selectedKey });
    await post("/api/key/action/clear", { key: selectedKey, gesture: "long" });
    await post("/api/key/action/clear", { key: selectedKey, gesture: "double" });
    await post("/api/key/style", { key: selectedKey, text: "",
      color: "#e8eefc", bg: "#000000", opacity: 100, size: 20, pos: "center" });
    await refreshState();
  });

  $("#reconnect").addEventListener("click", async () => {
    if (!(await confirmDialog("重新连接并接管？<br><small>会断开 SDK 再重新枚举设备（约 3 秒），期间屏幕会闪一下。</small>"))) return;
    await post("/api/device/reconnect");
    toast("正在重新连接…", 1600);
    setTimeout(() => refreshState(), 3500);
  });

  /* 画面卡住（灯效正常、屏幕不刷新）时：清屏 + 背光重启 + 重推 15 个键 */
  $("#hard-reset").addEventListener("click", async () => {
    const r = await post("/api/device/hard-reset", { hard: false });
    toast(r?.ok === false ? (r.error || "设备没连上") : "已清屏重推，看看屏幕刷新没有", 2600);
  });

  /* 还不行就软件拔插：让 Windows 重新枚举设备（相当于拔了 USB 再插） */
  $("#usb-reset").addEventListener("click", async () => {
    if (!(await confirmDialog("让系统重新枚举这块 Dock？<br><small>相当于把 USB 线拔下来再插回去：屏幕会黑一下、约 3 秒，之后控制台会自动接管。不是管理员时会弹一次权限确认。</small>"))) return;
    await post("/api/device/usb-reset");
    toast("正在重新枚举设备…", 2200);
    setTimeout(() => refreshState(), 7000);
  });

  /* 动图错位时的手动对齐：整组重新加载后一起开始 */
  $("#gif-resync").addEventListener("click", async () => {
    const r = await post("/api/device/gif-resync");
    toast(r?.ok ? `已重播 ${(r.keys || []).length} 张动图` : "没有正在播的动图", 1600);
  });

  $("#quit").addEventListener("click", async () => {
    if (!confirm("退出后控制台会停止，设备灯光由固件默认接管。确定退出？")) return;
    await post("/api/quit");
    document.body.innerHTML =
      '<div style="display:flex;height:100vh;align-items:center;justify-content:center;color:#8b98a9;font-size:14px">控制台已退出，可以关闭此窗口。</div>';
  });
}

/* ------------------------------------------------------------------ 取消选中 */
function bindDeselect() {
  document.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !selectedKey) return;
    if (e.target.closest(".cell, .ring-btn, .dot, #key-editor, .sidebar, .modal, .key-menu, .toast, "
      + "button, input, select, textarea, label, a, [contenteditable], [draggable='true']")) return;
    selectKey(null);
  });
}

/* ------------------------------------------------------------------ SSE */
/* 设备那边整组动图重新开始播放了：把界面上同样的动图也从头播，避免越看越错位 */
function restartGifAnim(msg) {
  const t = Math.round((msg && msg.t ? msg.t : Date.now() / 1000) * 1000);
  const bump = (img) => {
    if (!img) return;
    const src = img.getAttribute("src") || "";
    if (!src) return;
    const base = src.split("&g=")[0].split("?g=")[0];
    img.src = `${base}${base.includes("?") ? "&" : "?"}g=${t}`;
  };
  // 控制台预览：事件里列出的键都是正在播动图的，直接给它们换一次地址重新起播
  for (const k of (msg && msg.keys) || []) {
    bump(document.querySelector(`.cell[data-key="${k}"] .cell-img`));
  }
}

function connectEvents() {
  const es = new EventSource("/api/events");
  es.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === "frame") {
      paintDots(msg.colors);
    } else if (msg.type === "input") {
      const cell = document.querySelector(`.cell[data-key="${msg.key}"], .ring-btn[data-key="${msg.key}"]`);
      if (cell) {
        if (msg.state === 1) cell.classList.add("pressed");
        else setTimeout(() => cell.classList.remove("pressed"), 120);
      }
      if (msg.state === 1 && state) {
        state.events = [msg, ...(state.events || [])].slice(0, 12);
        renderLog(state.events);
      }
    } else if (msg.type === "nav") {
      toast(`导航：${msg.name}`, 1200);
    } else if (msg.type === "page") {
      refreshState();
    } else if (msg.type === "scene") {
      if (!msg.quiet) toast(msg.ok ? `场景：${msg.name}` : "切换场景失败", 1400);
      refreshState();
    } else if (msg.type === "status") {
      // 息屏 / 唤醒：先把屏幕开关立刻改对，再整体刷新
      if (typeof msg.screenOff === "boolean") {
        if (state) state.screenOff = msg.screenOff;
        setSwitch($("#sleep-btn"), !msg.screenOff);
      }
      refreshState();
    } else if (msg.type === "notice") {
      toast(msg.text || "", msg.ms || 4000);
    } else if (msg.type === "effect") {
      if (state) state.effect = msg.effect || msg;
      renderEditor();
      applyEffectPreview(state && state.effect);
    } else if (msg.type === "lighting") {
      if (state) state.lighting = { ...(state.lighting || {}), ...(msg.lighting || {}) };
      applyLighting(msg.lighting);
    } else if (msg.type === "gif") {
      restartGifAnim(msg);
    }
  };
  es.onopen = () => {
    // 断线期间（电脑睡眠 / 服务重启）漏掉的推送：重连上就整份补刷一次
    if (connectEvents.retry) refreshState();
    connectEvents.retry = 0;
  };
  es.onerror = () => {
    es.close();
    connectEvents.retry = (connectEvents.retry || 0) + 1;
    setTimeout(connectEvents, Math.min(10000, 1000 * connectEvents.retry));
  };
}

/* ------------------------------------------------------------------ 启动 */
async function boot() {
  // 另一个版本已在运行时，后启动的那个会带着提示打开这里
  try {
    const q = new URLSearchParams(location.search);
    if (q.get("notice")) {
      setTimeout(() => toast(q.get("notice"), 9000), 800);
      history.replaceState(null, "", location.pathname);
    }
  } catch (_) { /* ignore */ }
  bindDeselect();
  hardenBrowser();
  buildBoard();
  buildRing();
  bindKeyGestures();
  buildSwatches();
  bindRingPainting();
  bindUI();
  applyRotation();
  try {
    const [initialState] = await Promise.all([fetchState(), window.m18ReloadScenes?.()]);
    applyState(initialState);
  } catch (e) {
    console.error(e);
  }
  if (!location.search.includes("noevents")) connectEvents();
  // ?tab=xxx 是早期多页签留下的：现在只有一个主页面，带了反而会把界面切成空白，忽略
}

boot();
