#!/usr/bin/env node
/**
 * R2 concept pixel statistics (dependency-free PNG decoder).
 * Usage: node tests/qa/r2/concept-stats.mjs <captureDir> [outJson]
 * Compares docs/concept/reference.png against freshly captured app screenshots.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');

function decode(file) {
  const buf = fs.readFileSync(file);
  if (buf.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('not a png');
  let off = 8, w = 0, h = 0, ct = 0, interlace = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const t = buf.subarray(off + 4, off + 8).toString('ascii');
    const d = buf.subarray(off + 8, off + 8 + len);
    if (t === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); ct = d[9]; interlace = d[12]; }
    else if (t === 'IDAT') idat.push(d);
    else if (t === 'IEND') break;
    off += 12 + len;
  }
  if (interlace !== 0 || (ct !== 2 && ct !== 6)) throw new Error(`unsupported png ct=${ct}`);
  const bpp = ct === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const out = Buffer.alloc(w * h * bpp);
  let pos = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[pos++];
    for (let x = 0; x < stride; x++) {
      const rv = raw[pos++];
      const a = x >= bpp ? out[y * stride + x - bpp] : 0;
      const b = y > 0 ? out[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y > 0 ? out[(y - 1) * stride + x - bpp] : 0;
      let v;
      if (f === 0) v = rv; else if (f === 1) v = rv + a; else if (f === 2) v = rv + b;
      else if (f === 3) v = rv + ((a + b) >> 1);
      else { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v = rv + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); }
      out[y * stride + x] = v & 255;
    }
  }
  return { w, h, bpp, out };
}

function regionStats(L, out, bpp, w, h, x0, y0, x1, y1, redTest) {
  x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
  x1 = Math.min(w, Math.floor(x1)); y1 = Math.min(h, Math.floor(y1));
  let n = 0, sum = 0, l180 = 0, l200 = 0, clipped = 0, red = 0, blue = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const l = L[y * w + x]; n++; sum += l;
    if (l > 180) l180++; if (l > 200) l200++; if (l > 248) clipped++;
    if (redTest) {
      const i = (y * w + x) * bpp, R = out[i], G = out[i + 1], B = out[i + 2];
      const ch = Math.max(R, G, B) - Math.min(R, G, B);
      if (R > G + 14 && R > B + 8 && ch > 18) red++;
      else if (B > R + 12 && B > G + 4 && ch > 14) blue++;
    }
  }
  const pctv = (v) => +(100 * v / Math.max(1, n)).toFixed(2);
  return { rect: [x0, y0, x1, y1], pixels: n, meanLuma: +(sum / Math.max(1, n)).toFixed(1), l180Pct: pctv(l180), l200Pct: pctv(l200), clippedPct: pctv(clipped), ...(redTest ? { redPct: pctv(red), redPixels: red, bluePct: +(100 * blue / Math.max(1, n)).toFixed(3) } : {}) };
}

/* Dense-cluster crop regions (normalized to frame; centred on crowds/creatures, excludes HUD margins). */
const clusterRegions = {
  'title-1280': [0.50, 0.07, 0.965, 0.90],
  'title-1920': [0.50, 0.07, 0.965, 0.90],
  'prep-1280': [0.25, 0.18, 0.72, 0.72],
  'wave1-1280': [0.22, 0.18, 0.72, 0.68],
  'wave8-1280': [0.20, 0.18, 0.72, 0.72],
  'wave12-mid-1280': [0.20, 0.16, 0.72, 0.74],
  'wave12-1920': [0.20, 0.16, 0.72, 0.78],
  'crowd69-harness': [0.22, 0.18, 0.74, 0.78],
};

function analyze(file, label) {
  const { w, h, bpp, out } = decode(file);
  let n = 0, sum = 0, sum2 = 0, dark = 0, bright = 0, vbright = 0, l180 = 0, l200 = 0, clipped = 0, red = 0, blue = 0, green = 0, rS = 0, gS = 0, bS = 0, redR = 0, redG = 0, redB = 0, redCh = 0, hotPink = 0, edge = 0, edgeN = 0;
  const L = new Float32Array(w * h);
  const lumaSamples = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * bpp;
      const R = out[i], G = out[i + 1], B = out[i + 2];
      const l = 0.2126 * R + 0.7152 * G + 0.0722 * B;
      L[y * w + x] = l;
      if (((y * w + x) & 7) === 0) lumaSamples.push(l);
      const ch = Math.max(R, G, B) - Math.min(R, G, B);
      n++; sum += l; sum2 += l * l; rS += R; gS += G; bS += B;
      if (l < 32) dark++; if (l > 128) bright++; if (l > 180) l180++; if (l > 200) vbright++; if (l > 200) l200++; if (l > 248) clipped++;
      if (R > G + 14 && R > B + 8 && ch > 18) { red++; redR += R; redG += G; redB += B; redCh += ch; if (R > 185 && G < 135 && ch > 70) hotPink++; }
      else if (B > R + 12 && B > G + 4 && ch > 14) blue++;
      else if (G > R + 10 && G > B + 6 && ch > 12) green++;
      if (y + 1 < h && x + 1 < w) {
        const j = ((y + 1) * w + x + 1) * bpp;
        const ch2 = Math.max(out[j], out[j + 1], out[j + 2]) - Math.min(out[j], out[j + 1], out[j + 2]);
        const l2 = 0.2126 * out[j] + 0.7152 * out[j + 1] + 0.0722 * out[j + 2];
        if (ch2 < 14 && ch < 14) { edge += Math.abs(l - l2); edgeN++; }
      }
    }
  }
  const pct = (v) => +(100 * v / n).toFixed(2);
  lumaSamples.sort((a, b) => a - b);
  const q = (p) => +(lumaSamples[Math.min(lumaSamples.length - 1, Math.floor(lumaSamples.length * p))] || 0).toFixed(1);
  // letterbox black rows (top/bottom where row mean luma < 9)
  const rowMean = (y) => { let s = 0; for (let x = 0; x < w; x++) s += L[y * w + x]; return s / w; };
  let topBar = 0, botBar = 0;
  while (topBar < h * 0.25 && rowMean(topBar) < 9) topBar++;
  while (botBar < h * 0.25 && rowMean(h - 1 - botBar) < 9) botBar++;
  // bright-body blob heuristic: 5x5 box blur luma > 112, connected components area >= 0.18% of frame
  const mw = Math.floor(w / 4), mh = Math.floor(h / 4);
  const sm = new Float32Array(mw * mh);
  for (let y = 0; y < mh; y++) {
    for (let x = 0; x < mw; x++) {
      let s = 0, c = 0;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const xx = Math.min(w - 1, Math.max(0, x * 4 + dx + 2)), yy = Math.min(h - 1, Math.max(0, y * 4 + dy + 2));
        s += L[yy * w + xx]; c++;
      }
      sm[y * mw + x] = s / c;
    }
  }
  const seen = new Uint8Array(mw * mh);
  const blobs = [];
  const minArea = Math.max(12, Math.floor(mw * mh * 0.0018));
  for (let y0 = 0; y0 < mh; y0++) {
    for (let x0 = 0; x0 < mw; x0++) {
      const idx0 = y0 * mw + x0;
      if (seen[idx0] || sm[idx0] <= 112) continue;
      let stack = [idx0], area = 0, minX = x0, maxX = x0, minY = y0, maxY = y0;
      seen[idx0] = 1;
      while (stack.length) {
        const cur = stack.pop();
        const cx = cur % mw, cy = (cur - cx) / mw;
        area++;
        if (cx < minX) minX = cx; if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy; if (cy > maxY) maxY = cy;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = cx + dx, ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= mw || ny >= mh) continue;
          const ni = ny * mw + nx;
          if (!seen[ni] && sm[ni] > 112) { seen[ni] = 1; stack.push(ni); }
        }
      }
      if (area >= minArea) blobs.push({ w: (maxX - minX + 1) * 4 / w, h: (maxY - minY + 1) * 4 / h, a: area * 16 / (w * h) });
    }
  }
  blobs.sort((a, b) => a.h - b.h);
  const med = (arr, k) => arr.length ? +arr[Math.floor(arr.length / 2)][k].toFixed(3) : null;
  const res = {
    label, file: path.basename(file), w, h,
    meanLuma: +(sum / n).toFixed(1), stdLuma: +Math.sqrt(Math.max(0, sum2 / n - (sum / n) ** 2)).toFixed(1),
    lumaPercentiles: { p50: q(0.5), p75: q(0.75), p90: q(0.9), p95: q(0.95), p99: q(0.99) },
    meanRGB: [+(rS / n).toFixed(1), +(gS / n).toFixed(1), +(bS / n).toFixed(1)],
    darkPct: pct(dark), bright128Pct: pct(bright), vbright200Pct: pct(vbright),
    luma180Pct: pct(l180), luma200Pct: pct(vbright), clipped248Pct: pct(clipped),
    redDomPct: pct(red), redAvgRGB: red ? [Math.round(redR / red), Math.round(redG / red), Math.round(redB / red)] : null, redAvgChroma: red ? +(redCh / red).toFixed(1) : 0,
    hotPinkPct: pct(hotPink), hotPinkShareOfRedPct: +(100 * hotPink / Math.max(1, red)).toFixed(1),
    blueCyanPct: +(100 * blue / n).toFixed(3), greenPct: +(100 * green / n).toFixed(3),
    flatGrain: +(edge / Math.max(1, edgeN)).toFixed(2),
    topBarRows: topBar, bottomBarRows: botBar, topBarPct: +(100 * topBar / h).toFixed(1),
    brightBlobs: { count: blobs.length, medianWpct: med(blobs, 'w') === null ? null : +(med(blobs, 'w') * 100).toFixed(1), medianHpct: med(blobs, 'h') === null ? null : +(med(blobs, 'h') * 100).toFixed(1), maxHpct: blobs.length ? +(blobs[blobs.length - 1].h * 100).toFixed(1) : null },
  };
  const cr = clusterRegions[label];
  if (cr) res.clusterCrop = regionStats(L, out, bpp, w, h, cr[0] * w, cr[1] * h, cr[2] * w, cr[3] * h, true);
  if (label === 'title-1280' || label === 'title-1920') {
    const u = label === 'title-1280' ? [60, 170, 392, 550] : [95, 335, 420, 755];
    const ui = regionStats(L, out, bpp, w, h, u[0], u[1], u[2], u[3], true);
    const fullRed = Math.round(red);
    const outsideRed = Math.max(0, fullRed - ui.redPixels);
    const outsideN = Math.max(1, w * h - ui.pixels);
    res.titleUiRegion = { ...ui, redShareOfAllRedPct: +(100 * ui.redPixels / Math.max(1, fullRed)).toFixed(1), outsideRedPct: +(100 * outsideRed / outsideN).toFixed(2) };
  }
  return { res, L, w, h, out, bpp };
}

function frameDiff(fileA, fileB, region) {
  const A = decode(fileA), B = decode(fileB);
  if (A.w !== B.w || A.h !== B.h) return null;
  const x0 = region ? region[0] : 0, y0 = region ? region[1] : 0, x1 = region ? region[2] : A.w, y1 = region ? region[3] : A.h;
  let n = 0, sum = 0, changed = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = (y * A.w + x) * A.bpp, j = (y * B.w + x) * B.bpp;
    const la = 0.2126 * A.out[i] + 0.7152 * A.out[i + 1] + 0.0722 * A.out[i + 2];
    const lb = 0.2126 * B.out[j] + 0.7152 * B.out[j + 1] + 0.0722 * B.out[j + 2];
    const d = Math.abs(la - lb); n++; sum += d; if (d > 12) changed++;
  }
  return { region: region || 'full', meanAbsLumaDiff: +(sum / n).toFixed(2), pctPixelsDiffGt12: +(100 * changed / n).toFixed(1) };
}

const capDir = process.argv[2] || path.join(process.env.TEMP || '', 'afterheat-r2-concept');
const outJson = process.argv[3] || path.join(__dirname, 'evidence', 'concept-pixel-stats.json');
const refFile = path.join(repoRoot, 'docs', 'concept', 'reference.png');
const list = [
  ['REFERENCE', refFile],
  ['title-1280', 'n07-title-1280x720.png'],
  ['title-1920', 'n08-title-1920x1080.png'],
  ['title-1024', 'n09-title-1024x768.png'],
  ['prep-1280', 'n11-prep-1280x720.png'],
  ['prep-sensor-1280', 'n12-prep-sensor-markers-1280x720.png'],
  ['prep-basepanel-1280', 'n13-prep-basepanel-1280x720.png'],
  ['wave1-1280', 'n16-wave1-mid-1280x720.png'],
  ['wave8-1280', 'n18-wave8-1280x720.png'],
  ['wave12-early-1280', 'n19-wave12-early-1280x720.png'],
  ['wave12-mid-1280', 'n20-wave12-mid-1280x720.png'],
  ['wave12-1920', 'n21-wave12-1920x1080.png'],
  ['crowd69-harness', 'n05-crowd69-1280.png'],
  ['title-grainoff-reduced', 'n24-title-grainoff-reduced-1280.png'],
  ['staged-prep-1280', 'p01-staged-prep-1280x720.png'],
  ['staged-wave12-1280', 'p05-staged-wave12-1280x720.png'],
  ['staged-wave12-1024', 'p07-staged-wave12-1024x768.png'],
];
const rows = [];
for (const [label, f] of list) {
  const file = path.isAbsolute(f) ? f : path.join(capDir, f);
  if (!fs.existsSync(file)) { console.log('missing', label, file); continue; }
  const { res } = analyze(file, label);
  rows.push(res);
  console.log(`${label.padEnd(22)} luma=${res.meanLuma} std=${res.stdLuma} rgb=${res.meanRGB.join('/')} dark=${res.darkPct}% bright=${res.bright128Pct}% vbright=${res.vbright200Pct}% l180=${res.luma180Pct}% clip=${res.clipped248Pct}% red=${res.redDomPct}% (rgb ${res.redAvgRGB ? res.redAvgRGB.join('/') : '-'} hot=${res.hotPinkShareOfRedPct}%) blue=${res.blueCyanPct}% grain=${res.flatGrain} p90=${res.lumaPercentiles.p90} bar=${res.topBarRows}/${res.bottomBarRows}px blobs=${res.brightBlobs.count}${res.clusterCrop ? ` crop(l180=${res.clusterCrop.l180Pct}% l200=${res.clusterCrop.l200Pct}% red=${res.clusterCrop.redPct}%)` : ''}${res.titleUiRegion ? ` ui(red=${res.titleUiRegion.redPct}% share=${res.titleUiRegion.redShareOfAllRedPct}% out=${res.titleUiRegion.outsideRedPct}%)` : ''}`);
}
const diffs = {};
for (const [name, a, b] of [
  ['title_normal_frame_pair', 'n26-title-normal-pair-a-1280.png', 'n27-title-normal-pair-b-1280.png'],
  ['title_grainoff_reduced_pair', 'n24-title-grainoff-reduced-1280.png', 'n25-title-grainoff-reduced-later-1280.png'],
]) {
  try { diffs[name] = frameDiff(path.join(capDir, a), path.join(capDir, b)); } catch (e) { diffs[name] = { error: String(e) }; }
}
console.log('diffs', JSON.stringify(diffs));
fs.mkdirSync(path.dirname(outJson), { recursive: true });
fs.writeFileSync(outJson, JSON.stringify({ generatedAt: new Date().toISOString(), captureDir: capDir, rows, frameDiffs: diffs }, null, 2));
console.log('wrote', outJson);
