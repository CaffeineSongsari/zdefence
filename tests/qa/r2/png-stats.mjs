#!/usr/bin/env node
// Dependency-free PNG stats for R2 visual evidence (8-bit RGB/RGBA, non-interlaced).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

function decodePng(buf) {
  const sig = buf.subarray(0, 8).toString('hex');
  if (sig !== '89504e470d0a1a0a') throw new Error('not png');
  let off = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('ascii');
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`unsupported png bitDepth=${bitDepth} colorType=${colorType} interlace=${interlace}`);
  }
  const bpp = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const out = Buffer.alloc(width * height * bpp);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const rowStart = y * stride;
    const prevStart = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const rawV = raw[pos++];
      const a = x >= bpp ? out[rowStart + x - bpp] : 0;
      const b = y > 0 ? out[prevStart + x] : 0;
      const c = x >= bpp && y > 0 ? out[prevStart + x - bpp] : 0;
      let v;
      switch (filter) {
        case 0: v = rawV; break;
        case 1: v = rawV + a; break;
        case 2: v = rawV + b; break;
        case 3: v = rawV + ((a + b) >> 1); break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          v = rawV + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default: throw new Error('bad filter ' + filter);
      }
      out[rowStart + x] = v & 0xff;
    }
  }
  return { width, height, bpp, data: out };
}

export function imageStats(file, regions) {
  const { width, height, bpp, data } = decodePng(fs.readFileSync(file));
  const regs = regions || [{ name: 'full', x0: 0, y0: 0, x1: width, y1: height }];
  const result = { file: path.basename(file), width, height, bytes: fs.statSync(file).size, regions: {} };
  for (const r of regs) {
    let n = 0, sumL = 0, sumL2 = 0, clipped = 0, bright = 0, colorful = 0, redDom = 0, satSum = 0, lowSatColored = 0;
    let rSum = 0, gSum = 0, bSum = 0;
    for (let y = Math.max(0, r.y0); y < Math.min(height, r.y1); y++) {
      for (let x = Math.max(0, r.x0); x < Math.min(width, r.x1); x++) {
        const i = (y * width + x) * bpp;
        const R = data[i], G = data[i + 1], B = data[i + 2];
        const mx = Math.max(R, G, B), mn = Math.min(R, G, B);
        const L = 0.2126 * R + 0.7152 * G + 0.0722 * B;
        n++; sumL += L; sumL2 += L * L; rSum += R; gSum += G; bSum += B;
        if (L > 248) clipped++;
        if (L > 180) bright++;
        const chroma = mx - mn;
        if (chroma > 18) {
          colorful++;
          satSum += chroma;
          if (R > G + 8 && R > B + 8) redDom++;
          if (chroma <= 60) lowSatColored++;
        }
      }
    }
    result.regions[r.name] = {
      pixels: n,
      meanLuma: +(sumL / n).toFixed(2),
      lumaStd: +Math.sqrt(Math.max(0, sumL2 / n - (sumL / n) ** 2)).toFixed(2),
      meanRgb: [+(rSum / n).toFixed(1), +(gSum / n).toFixed(1), +(bSum / n).toFixed(1)],
      clippedPct: +(100 * clipped / n).toFixed(2),
      brightPct: +(100 * bright / n).toFixed(2),
      colorfulPct: +(100 * colorful / n).toFixed(2),
      redDominantPct: +(100 * redDom / n).toFixed(2),
      meanChromaWhenColored: colorful ? +(satSum / colorful).toFixed(1) : 0,
    };
  }
  return result;
}

if (process.argv[1] && import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  const dir = process.argv[2];
  const names = process.argv.slice(3);
  for (const name of names) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) { console.log('missing', name); continue; }
    const stat = imageStats(file, [
      { name: 'full', x0: 0, y0: 0, x1: 99999, y1: 99999 },
      { name: 'playfield', x0: 0, y0: 64, x1: 99999, y1: 720 - 106 },
    ]);
    const f = stat.regions.full;
    console.log(`${stat.file} ${stat.width}x${stat.height} ${(stat.bytes / 1024).toFixed(0)}KB | meanLuma=${f.meanLuma} clipped=${f.clippedPct}% bright=${f.brightPct}% colorful=${f.colorfulPct}% redDom=${f.redDominantPct}% | playfield clipped=${stat.regions.playfield.clippedPct}% colorful=${stat.regions.playfield.colorfulPct}%`);
  }
}
