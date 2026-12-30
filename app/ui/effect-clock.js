/* 数字时钟 v2：五列屏幕，每列上中下三颗键拼成一个上下拉长的斜体数字（左两列小时、右两列分钟），
 * 中间一列冒号每秒闪烁。按 KEY_GAP=27 的物理间隙补偿：先在 428×246 的无缝逻辑画布上画完整时钟，
 * 再按每颗键 64×64 切块贴到 1000×740 的灯效画布，设备上看到的字形是连续的。
 * 外圈 22 颗灯珠直接采用控制台「灯光」设置区的内置灯效（后端 /effects/poll 下发的 M18FX.ring），
 * 正面两颗 23/24 号保留闪烁设计，改为蓝色。
 * 短按 13 号键（中间列上方）显示/隐藏日期和星期；短按 3 号键（中间列下方）显示/隐藏实时秒数。
 * 自动校准：用宿主单调时钟锚定系统时间，中位数平滑抖动，系统时间跳变时自动重新对齐。 */
const {ctx, width, height, keys, leds} = M18FX;

const KEY = Number.isFinite(M18FX.keySize) && M18FX.keySize > 0 ? M18FX.keySize : 64;   // 单键逻辑像素（与 core.KEY_SIZE 一致）
const GAP = Number.isFinite(M18FX.keyGap) ? M18FX.keyGap : 27;                           // 物理间隙补偿（与 core.KEY_GAP 一致）
const PITCH = KEY + GAP;   // 91
const LW = 5 * KEY + 4 * GAP;   // 428
const LH = 3 * KEY + 2 * GAP;   // 246
const RING = 22;           // 外圈 22 颗
const FRONT_ON = [70, 170, 255];    // 23/24 号闪烁：亮蓝
const FRONT_OFF = [10, 28, 64];     // 23/24 号闪烁：暗蓝
const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const FONT = '"Segoe UI", "Microsoft YaHei", "Arial Black", Arial, sans-serif';
const GLYPH_FONT = `900 300px ${FONT}`;   // 数字测量与绘制统一用这个字号；fitText 改了字体后必须还原

const screens = keys.filter(k => k.screen);
const logical = new OffscreenCanvas(LW, LH);
const g = logical.getContext('2d', {alpha: false});

// 每颗屏幕键在逻辑画布里的 64×64 切块位置（11–15 顶行，6–10 中行，1–5 底行）
function tileOf(key) {
  const col = (key - 1) % 5;
  const row = 2 - Math.floor((key - 1) / 5);
  return {sx: col * PITCH, sy: row * PITCH};
}

// ---- 字形测量：0–9 统一按最大宽高缩放，五列数字看起来一样高 ----
g.font = GLYPH_FONT;
g.textAlign = 'center';
g.textBaseline = 'alphabetic';
const glyph = [];
let maxW = 1, maxH = 1;
for (let d = 0; d <= 9; d++) {
  const m = g.measureText(String(d));
  const w = ((m.actualBoundingBoxLeft || 0) + (m.actualBoundingBoxRight || 0)) || m.width || 1;
  const h = ((m.actualBoundingBoxAscent || 0) + (m.actualBoundingBoxDescent || 0)) || 300;
  glyph.push({asc: m.actualBoundingBoxAscent || 0, desc: m.actualBoundingBoxDescent || 0});
  maxW = Math.max(maxW, w);
  maxH = Math.max(maxH, h);
}
const midY = LH / 2;
const SKEW = 0.10;                       // 斜体：上端向右倾
const digitH = LH - 18;                  // 拉满三屏高度
const digitW = 38;                       // 横向压窄，给斜体留出列宽，不越进键缝
const sx = digitW / maxW, sy = digitH / maxH;
const digitFill = g.createLinearGradient(0, -160, 0, 160);
digitFill.addColorStop(0, '#ffffff');
digitFill.addColorStop(0.42, '#9bf3ff');
digitFill.addColorStop(1, '#1e9bff');

const colX = col => col * PITCH + KEY / 2;   // 每列中心：32 / 123 / 214 / 305 / 396

function drawDigit(c, ch, cx) {
  const gl = glyph[Number(ch)];
  c.save();
  c.font = GLYPH_FONT;                  // 每次显式指定，避免被 fitText 改小后数字缩到底部
  c.textAlign = 'center';
  c.textBaseline = 'alphabetic';
  c.translate(cx, midY);
  c.transform(1, 0, -SKEW, 1, 0, 0);   // 斜体
  c.scale(sx, sy);                      // 上下拉长
  c.fillStyle = digitFill;
  c.fillText(ch, 0, (gl.asc - gl.desc) / 2);
  c.restore();
}

function drawColon(c, cx, on) {
  if (!on) return;
  const gap = 20;                       // 上下两个点，落在中间那颗键里
  for (const dy of [-gap, gap]) {
    c.fillStyle = 'rgba(60,180,255,0.28)';
    c.beginPath(); c.arc(cx, midY + dy, 12, 0, Math.PI * 2); c.fill();
    c.fillStyle = '#d8fbff';
    c.beginPath(); c.arc(cx, midY + dy, 7, 0, Math.PI * 2); c.fill();
  }
}

// 文字按最大宽度等比缩放，保证在 64×64 的键面里不溢出
function fitText(c, text, x, y, maxWidth, size, weight, fill) {
  c.save();                             // 先保存再改字体：resize/日期文字不能污染主数字的 300px 字体
  c.font = `${weight || 700} ${size}px ${FONT}`;
  const measured = c.measureText(text);
  const w = Math.max(1, measured.width || 1);
  const k = Math.min(1, maxWidth / w);
  c.translate(x, y);
  if (k < 1) c.scale(k, k);
  c.fillStyle = fill;
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.fillText(text, 0, 0);
  c.restore();
}

// 中间列上方键（13 号）：日期 + 星期
function drawDate(c, d) {
  const cx = colX(2);
  fitText(c, `${d.getMonth() + 1}/${d.getDate()}`, cx, 24, 54, 21, 800, '#e8fbff');
  fitText(c, WEEK[d.getDay()], cx, 48, 54, 17, 700, '#7fd8ff');
}

// 中间列下方键（3 号）：实时秒数
function drawSeconds(c, ss) {
  fitText(c, String(ss).padStart(2, '0'), colX(2), 214, 54, 42, 900, '#9bf3ff');
}

// 外圈：优先用后端按「灯光」设置算好的 22 颗颜色；旧版后端没有 ring 时退回默认流光
function fallbackRing(t) {
  const base = [0, 170, 255], speed = 2.0, out = [];
  for (let i = 0; i < RING; i++) {
    const d = (((i - t * speed * 5) % RING) + RING) % RING;
    const k = Math.max(0, 1 - Math.min(d, RING - d) / 2.5);
    out.push([Math.round(base[0] * k), Math.round(base[1] * k), Math.round(base[2] * k)]);
  }
  return out;
}
function ringColors(t) {
  const host = M18FX.ring;
  if (Array.isArray(host) && host.length >= RING) return host;
  return fallbackRing(t);
}

function rgbStr(c) { return 'rgb(' + c[0] + ',' + c[1] + ',' + c[2] + ')'; }

// ---- 状态与自动校准 ----
let showDate = false;
let showSeconds = false;
M18FX.on('key', e => {
  if (!e || !e.down) return;
  if (e.key === 13) {
    showDate = !showDate;
    M18FX.log(showDate ? '显示日期和星期' : '隐藏日期和星期');
  } else if (e.key === 3) {
    showSeconds = !showSeconds;
    M18FX.log(showSeconds ? '显示实时秒数' : '隐藏实时秒数');
  }
});

// 宿主 time 是单调毫秒；用 Date.now() 求偏移并做中位数平滑，系统时间跳变 >180ms 时立即重新对齐
let calibOffset = null;
let calibSamples = [];
let calibratedOnce = false;
let lastJumpLog = -Infinity;
function calibratedNow(e) {
  const host = (e && Number.isFinite(e.time) ? e.time : 0) * 1000;
  const wall = Date.now();
  const sample = wall - host;
  if (calibOffset === null) {
    calibOffset = sample;
    calibSamples = [sample];
    return {now: wall, jumped: false, first: true};
  }
  const drift = sample - calibOffset;
  if (Math.abs(drift) > 180) {
    calibOffset = sample;
    calibSamples = [sample];
    return {now: wall, jumped: true, drift};
  }
  calibSamples.push(sample);
  if (calibSamples.length > 15) calibSamples.shift();
  const sorted = [...calibSamples].sort((a, b) => a - b);
  const median = sorted[sorted.length >> 1];
  calibOffset += (median - calibOffset) * 0.25;
  return {now: host + calibOffset, jumped: false};
}

M18FX.on('frame', e => {
  const cal = calibratedNow(e);
  const now = new Date(cal.now);
  if (cal.first && !calibratedOnce) {
    calibratedOnce = true;
    M18FX.log('时钟自动校准：已对齐系统时间');
  }
  if (cal.jumped && now.getTime() - lastJumpLog > 5000) {
    lastJumpLog = now.getTime();
    M18FX.log('时钟自动校准：检测到系统时间跳变（' + Math.round(cal.drift) + 'ms），已重新对齐');
  }
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const colonOn = now.getMilliseconds() < 500;

  // ---- 1) 在 428×246 无缝逻辑画布上画整张时钟 ----
  g.fillStyle = '#040912';
  g.fillRect(0, 0, LW, LH);
  g.strokeStyle = 'rgba(70,150,230,0.18)';
  g.lineWidth = 1.5;
  for (const k of screens) {
    const t = tileOf(k.key);
    g.strokeRect(t.sx + 2, t.sy + 2, KEY - 4, KEY - 4);
  }
  drawDigit(g, hh[0], colX(0));
  drawDigit(g, hh[1], colX(1));
  drawColon(g, colX(2), colonOn);
  drawDigit(g, mm[0], colX(3));
  drawDigit(g, mm[1], colX(4));
  if (showDate) drawDate(g, now);
  if (showSeconds) drawSeconds(g, now.getSeconds());

  // ---- 2) 按 64×64 切块贴到每颗键的物理矩形（设备端会把每块缩回 64×64） ----
  ctx.fillStyle = '#040912';
  ctx.fillRect(0, 0, width, height);
  for (const k of screens) {
    const t = tileOf(k.key);
    const half = k.size / 2;
    ctx.drawImage(logical, t.sx, t.sy, KEY, KEY, k.x - half, k.y - half, k.size, k.size);
  }

  // ---- 3) 灯珠：外圈用内置灯光设置，23/24 蓝色闪烁 ----
  const t = now.getTime() / 1000;
  const ring = ringColors(t);
  const front = colonOn ? FRONT_ON : FRONT_OFF;
  const colors = leds.map(led => {
    const color = led.index < RING ? ring[led.index] : front;
    ctx.fillStyle = rgbStr(color);
    ctx.beginPath(); ctx.arc(led.x, led.y, 11, 0, Math.PI * 2); ctx.fill();
    return color;
  });
  M18FX.render(colors);
});

M18FX.log('数字时钟已加载：五列拉长斜体数字 + 每秒闪烁冒号 + 外圈内置灯光 + 23/24 蓝色闪烁 + 自动校时。');
