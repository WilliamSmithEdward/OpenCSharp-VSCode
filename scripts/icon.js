// Renders the OpenCSharp activity-bar mark (assets/opencsharp-activity.svg) as
// the 256 x 256 Marketplace icon: the elliptical sibling mark to OpenPHP,
// OpenPython, and OpenJS with `C#` inside, 4x4 supersampled, lit from above,
// with a soft Gaussian drop shadow on a rich .NET violet-purple gradient
// rounded square and a subtle top-edge rim highlight.
// Usage: node scripts/icon.js [assets/opencsharp.png]
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const SIZE = 256;
const SCALE = 9.6;
const C = SIZE / 2;
const INSET = 8;
const RADIUS = 56;

const ellipse = { cx: 12, cy: 12, rx: 10.25, ry: 6.25, w: 1.6 };
const cArc = { cx: 9.0, cy: 12.0, r: 2.85, w: 1.65 };
const sharpSegments = [
  [[13.0, 10.6], [17.4, 10.6], 1.35],
  [[13.0, 13.4], [17.4, 13.4], 1.35],
  [[14.5, 9.0], [14.1, 15.0], 1.35],
  [[16.4, 9.0], [16.0, 15.0], 1.35],
];

const hex = (v) => [1, 3, 5].map((i) => parseInt(v.slice(i, i + 2), 16) / 255);
const TOP_LEFT = hex('#9355f6');
const MIDDLE = hex('#6b28d6');
const BOTTOM_RIGHT = hex('#341266');
const MARK_TOP = hex('#ffffff');
const MARK_BOTTOM = hex('#ede9fe');
const ACCENT_TOP = hex('#e9d5ff');
const ACCENT_BOTTOM = hex('#c4b5fd');
const SHADOW = hex('#1d083d');

function segDist(px, py, [ax, ay], [bx, by]) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

function inEllipse(x, y) {
  const u = (x - ellipse.cx) / ellipse.rx, v = (y - ellipse.cy) / ellipse.ry;
  const f = u * u + v * v - 1;
  const grad = Math.hypot((2 * u) / ellipse.rx, (2 * v) / ellipse.ry);
  return Math.abs(f) / grad <= ellipse.w / 2;
}

function inC(x, y) {
  const dx = x - cArc.cx, dy = y - cArc.cy;
  const ang = Math.atan2(dy, dx);
  // Open mouth on the right (-0.75 rad to +0.75 rad)
  if (Math.abs(ang) < 0.72) {
    // Rounded end caps
    const ex = cArc.cx + cArc.r * Math.cos(0.72);
    const ey = cArc.cy + cArc.r * Math.sin(0.72);
    const ey2 = cArc.cy - cArc.r * Math.sin(0.72);
    return Math.hypot(x - ex, y - ey) <= cArc.w / 2 || Math.hypot(x - ex, y - ey2) <= cArc.w / 2;
  }
  return Math.abs(Math.hypot(dx, dy) - cArc.r) <= cArc.w / 2;
}

function inWhiteMark(x, y) {
  return inEllipse(x, y) || inC(x, y);
}

function inAccentMark(x, y) {
  return sharpSegments.some(([a, b, w]) => segDist(x, y, a, b) <= w / 2);
}

function squareDist(x, y) {
  const half = C - INSET;
  const qx = Math.abs(x - C) - half + RADIUS, qy = Math.abs(y - C) - half + RADIUS;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - RADIUS;
}

const clamp = (v) => Math.max(0, Math.min(1, v));
const mix = (a, b, t) => a.map((v, n) => v + (b[n] - v) * t);
const smooth = (t) => t * t * (3 - 2 * t);

const covWhite = new Float32Array(SIZE * SIZE);
const covAccent = new Float32Array(SIZE * SIZE);
const covAll = new Float32Array(SIZE * SIZE);

for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    let hw = 0, ha = 0;
    for (let sy = 0; sy < 4; sy++) {
      for (let sx = 0; sx < 4; sx++) {
        const px = x + (sx + 0.5) / 4, py = y + (sy + 0.5) / 4;
        const ux = 12 + (px - C) / SCALE, uy = 12 + (py - C) / SCALE;
        if (inWhiteMark(ux, uy)) hw++;
        else if (inAccentMark(ux, uy)) ha++;
      }
    }
    const idx = y * SIZE + x;
    covWhite[idx] = hw / 16;
    covAccent[idx] = ha / 16;
    covAll[idx] = (hw + ha) / 16;
  }
}

const SIGMA = 5, DROP = 4;
const kernel = [];
for (let k = -3 * SIGMA; k <= 3 * SIGMA; k++) kernel.push(Math.exp(-(k * k) / (2 * SIGMA * SIGMA)));
const kTotal = kernel.reduce((a, b) => a + b, 0);
const blur = (from, dx, dy) => {
  const out = new Float32Array(SIZE * SIZE);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      let sum = 0;
      for (let n = 0; n < kernel.length; n++) {
        const k = n - 3 * SIGMA;
        const sx = x + k * dx, sy = y + k * dy;
        if (sx >= 0 && sx < SIZE && sy >= 0 && sy < SIZE) sum += from[sy * SIZE + sx] * kernel[n];
      }
      out[y * SIZE + x] = sum / kTotal;
    }
  }
  return out;
};
const moved = new Float32Array(SIZE * SIZE);
for (let y = DROP; y < SIZE; y++) moved.set(covAll.subarray((y - DROP) * SIZE, (y - DROP + 1) * SIZE), y * SIZE);
const shadow = blur(blur(moved, 1, 0), 0, 1);

const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
for (let y = 0; y < SIZE; y++) {
  raw[y * (SIZE * 4 + 1)] = 0;
  for (let x = 0; x < SIZE; x++) {
    const px = x + 0.5, py = y + 0.5;
    const d = squareDist(px, py);
    const cover = clamp(0.5 - d);

    const along = clamp((px + py - 2 * INSET) / (2 * (SIZE - 2 * INSET)));
    let col = along < 0.5 ? mix(TOP_LEFT, MIDDLE, smooth(along * 2)) : mix(MIDDLE, BOTTOM_RIGHT, smooth(along * 2 - 1));

    const glow = 1 - smooth(clamp(Math.hypot(px - C, py - C * 0.9) / (SIZE * 0.46)));
    col = mix(col, [1, 1, 1], 0.12 * glow);

    const rim = clamp(1 - Math.abs(d + 1.5) / 1.5) * clamp(1 - (py - INSET) / (SIZE * 0.55));
    col = mix(col, [1, 1, 1], 0.35 * rim);

    const idx = y * SIZE + x;
    col = mix(col, SHADOW, 0.52 * shadow[idx]);

    const top = C - ellipse.ry * SCALE, bottom = C + ellipse.ry * SCALE;
    const tGrad = clamp((py - top) / (bottom - top));
    if (covWhite[idx] > 0) col = mix(col, mix(MARK_TOP, MARK_BOTTOM, tGrad), covWhite[idx]);
    if (covAccent[idx] > 0) col = mix(col, mix(ACCENT_TOP, ACCENT_BOTTOM, tGrad), covAccent[idx]);

    const at = y * (SIZE * 4 + 1) + 1 + x * 4;
    raw[at] = Math.round(clamp(col[0]) * 255);
    raw[at + 1] = Math.round(clamp(col[1]) * 255);
    raw[at + 2] = Math.round(clamp(col[2]) * 255);
    raw[at + 3] = Math.round(cover * 255);
  }
}

const table = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc(body), 0);
  return Buffer.concat([len, body, sum]);
};

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8;
ihdr[9] = 6;

const outPath = process.argv[2] ?? path.join(__dirname, '..', 'assets', 'opencsharp.png');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]));
console.log(`Generated ${outPath}`);
