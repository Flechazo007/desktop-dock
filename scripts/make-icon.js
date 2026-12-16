'use strict';
// 生成应用图标：icon.png(256) + icon.ico（ICO 内嵌 PNG，Windows Vista+ 支持）
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const S = 256;
const SS = 4; // 超采样倍数

function roundRectDist(x, y, cx, cy, hw, hh, r) {
  const dx = Math.abs(x - cx) - (hw - r);
  const dy = Math.abs(y - cy) - (hh - r);
  const ax = Math.max(dx, 0);
  const ay = Math.max(dy, 0);
  const outside = Math.sqrt(ax * ax + ay * ay);
  const inside = Math.min(Math.max(dx, dy), 0);
  return outside + inside - r;
}

function lerp(a, b, t) { return a + (b - a) * t; }

function sample(x, y) {
  // 背景：深色圆角方块
  const d = roundRectDist(x, y, 128, 128, 124, 124, 46);
  if (d > 0) return [0, 0, 0, 0];

  // 竖向渐变底
  const t = y / S;
  let r = lerp(48, 22, t);
  let g = lerp(52, 24, t);
  let b = lerp(62, 30, t);

  // 顶部高光
  const hl = Math.max(0, 1 - y / 70) * 0.18;
  r += 255 * hl; g += 255 * hl; b += 255 * hl;

  // 中央“横框”：圆角胶囊
  const dockD = roundRectDist(x, y, 128, 150, 92, 34, 16);
  if (dockD < 0) {
    const dt = (y - 116) / 68;
    r = lerp(58, 33, dt); g = lerp(122, 78, dt); b = lerp(228, 168, dt);
  }

  // 胶囊上的三个小方块（收纳格）
  const dots = [
    [86, 150], [128, 150], [170, 150]
  ];
  for (const [dx0, dy0] of dots) {
    const dd = roundRectDist(x, y, dx0, dy0, 15, 15, 6);
    if (dd < 0) {
      const a = Math.min(1, -dd / 1.2);
      r = lerp(r, 245, a); g = lerp(g, 248, a); b = lerp(b, 255, a);
    }
  }

  return [Math.round(r), Math.round(g), Math.round(b), 255];
}

const buf = Buffer.alloc(S * S * 4);
for (let y = 0; y < S; y++) {
  for (let x = 0; x < S; x++) {
    let ar = 0, ag = 0, ab = 0, aa = 0;
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const [r, g, b, a] = sample(x + (sx + 0.5) / SS, y + (sy + 0.5) / SS);
        ar += r * a; ag += g * a; ab += b * a; aa += a;
      }
    }
    const n = SS * SS;
    const i = (y * S + x) * 4;
    if (aa > 0) {
      buf[i] = Math.round(ar / aa);
      buf[i + 1] = Math.round(ag / aa);
      buf[i + 2] = Math.round(ab / aa);
    }
    buf[i + 3] = Math.round(aa / n);
  }
}

/* ---- 最小 PNG 编码 ---- */
function crc32(buf32) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf32.length; n++) {
    c = (crc ^ buf32[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const body = Buffer.concat([t, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePNG(rgba, w, h) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

const png = encodePNG(buf, S, S);

/* ---- 包成 ICO（单张 256 内嵌 PNG）---- */
const ico = Buffer.alloc(6 + 16 + png.length);
ico.writeUInt16LE(0, 0);
ico.writeUInt16LE(1, 2);
ico.writeUInt16LE(1, 4);
ico[6] = 0;   // 宽 256
ico[7] = 0;   // 高 256
ico[8] = 0;   // 调色板
ico[9] = 0;
ico.writeUInt16LE(1, 10);   // planes
ico.writeUInt16LE(32, 12);  // bpp
ico.writeUInt32LE(png.length, 14);
ico.writeUInt32LE(22, 18);
png.copy(ico, 22);

const dir = path.join(__dirname, '..');
fs.writeFileSync(path.join(dir, 'icon.png'), png);
fs.writeFileSync(path.join(dir, 'icon.ico'), ico);
console.log('icon.png / icon.ico ok', png.length, ico.length);
