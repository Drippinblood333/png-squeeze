// PNG screenshot squeezer: lossless, deterministic, stdlib only.
// Reads 1280x720 RGBA PNGs, rewrites them smaller:
//  - colour-type reduction (palette <=256 colours, grey, grey+alpha, RGB, RGBA)
//  - palette images: two palette orders tried (first occurrence, luminance
//    sorted); luminance order makes smooth gradients filter well
//  - seven filter layouts tried (adaptive by min sum |signed byte|,
//    adaptive by max zero-count, all-Paeth, all-Sub, all-Up, all-Average,
//    all-None); each deflated with zlib level 9
//    and the smallest kept; the two best layouts are retried with Z_FILTERED
import * as fs from "node:fs";
import * as path from "node:path";
import { inflateSync, deflateSync, constants as zlibConstants } from "node:zlib";

// ---------------------------------------------------------------- CRC32
const CRC_TABLE: Uint32Array = ((): Uint32Array => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

// ---------------------------------------------------------------- decode
type Decoded = { width: number; height: number; rgba: Buffer };

function bppOf(colorType: number): number {
  if (colorType === 0) return 1;
  if (colorType === 2) return 3;
  if (colorType === 3) return 1;
  if (colorType === 4) return 2;
  return 4; // 6
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(buf: Buffer): Decoded {
  if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50) {
    throw new Error("not a PNG");
  }
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  let interlace = 0;
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  const idatParts: Buffer[] = [];
  let off = 8;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "PLTE") {
      palette = Buffer.from(data);
    } else if (type === "tRNS") {
      trns = Buffer.from(data);
    } else if (type === "IDAT") {
      idatParts.push(Buffer.from(data));
    } else if (type === "IEND") {
      break;
    }
    off += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error("unsupported PNG");
  const raw = inflateSync(Buffer.concat(idatParts));
  const bpp = bppOf(colorType);
  const stride = width * bpp;
  const rgba = Buffer.alloc(width * height * 4);
  const prev = Buffer.alloc(stride);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[p++];
    const row = raw.subarray(p, p + stride);
    p += stride;
    const cur = Buffer.alloc(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = row[i];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paeth(a, b, c)) & 0xff;
      cur[i] = v;
    }
    cur.copy(prev);
    // expand to RGBA
    let o = y * width * 4;
    if (colorType === 6) {
      for (let x = 0; x < width; x++) {
        const s = x * 4;
        rgba[o++] = cur[s];
        rgba[o++] = cur[s + 1];
        rgba[o++] = cur[s + 2];
        rgba[o++] = cur[s + 3];
      }
    } else if (colorType === 2) {
      const tr = trns && trns.length >= 6 ? trns : null;
      for (let x = 0; x < width; x++) {
        const s = x * 3;
        const r = cur[s];
        const g = cur[s + 1];
        const b = cur[s + 2];
        rgba[o++] = r;
        rgba[o++] = g;
        rgba[o++] = b;
        rgba[o++] =
          tr && r === trns!.readUInt16BE(0) && g === trns!.readUInt16BE(2) && b === trns!.readUInt16BE(4)
            ? 0
            : 255;
      }
    } else if (colorType === 0) {
      const tg = trns && trns.length >= 2 ? trns.readUInt16BE(0) : -1;
      for (let x = 0; x < width; x++) {
        const g = cur[x];
        rgba[o++] = g;
        rgba[o++] = g;
        rgba[o++] = g;
        rgba[o++] = g === tg ? 0 : 255;
      }
    } else if (colorType === 3) {
      const pal = palette ?? Buffer.alloc(0);
      for (let x = 0; x < width; x++) {
        const idx = cur[x];
        const s = idx * 3;
        rgba[o++] = pal[s] ?? 0;
        rgba[o++] = pal[s + 1] ?? 0;
        rgba[o++] = pal[s + 2] ?? 0;
        rgba[o++] = trns && idx < trns.length ? trns[idx] : 255;
      }
    } else if (colorType === 4) {
      for (let x = 0; x < width; x++) {
        const s = x * 2;
        const g = cur[s];
        rgba[o++] = g;
        rgba[o++] = g;
        rgba[o++] = g;
        rgba[o++] = cur[s + 1];
      }
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- encode
const LOG2T: Float64Array = ((): Float64Array => {
  const t = new Float64Array(256);
  for (let i = 0; i < 256; i++) t[i] = Math.log2(i + 1);
  return t;
})();

function filterRow(
  cur: Buffer,
  prev: Buffer | null,
  bpp: number,
  f: Buffer[],
): { sumAbs: number[]; zeros: number[]; ent: number[] } {
  // f[0..4] are stride-length scratch buffers.
  // sumAbs: sum of |signed byte|; zeros: count of zero bytes;
  // ent: sum of log2(|signed byte| + 1) — an entropy estimate.
  const stride = cur.length;
  const sumAbs = [0, 0, 0, 0, 0];
  const zeros = [0, 0, 0, 0, 0];
  const ent = [0, 0, 0, 0, 0];
  for (let i = 0; i < stride; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = i >= bpp && prev ? prev[i - bpp] : 0;
    const v = cur[i];
    const f0 = v;
    const f1 = (v - a) & 0xff;
    const f2 = (v - b) & 0xff;
    const f3 = (v - ((a + b) >> 1)) & 0xff;
    const f4 = (v - paeth(a, b, c)) & 0xff;
    f[0][i] = f0;
    f[1][i] = f1;
    f[2][i] = f2;
    f[3][i] = f3;
    f[4][i] = f4;
    const vals = [f0, f1, f2, f3, f4];
    for (let k = 0; k < 5; k++) {
      const x = vals[k];
      if (x === 0) {
        zeros[k]++;
      } else {
        const s = x > 127 ? 256 - x : x;
        sumAbs[k] += s;
        ent[k] += LOG2T[s];
      }
    }
  }
  return { sumAbs, zeros, ent };
}

// Build the seven filter layouts for unfiltered rows `raw` (height*stride).
function filterLayouts(width: number, height: number, raw: Buffer, bpp: number): Buffer[] {
  const stride = width * bpp;
  const rowLen = stride + 1;
  const layouts: Buffer[] = [];
  for (let k = 0; k < 7; k++) layouts.push(Buffer.alloc(height * rowLen));
  const f: Buffer[] = [
    Buffer.alloc(stride),
    Buffer.alloc(stride),
    Buffer.alloc(stride),
    Buffer.alloc(stride),
    Buffer.alloc(stride),
  ];
  let prev: Buffer | null = null;
  for (let y = 0; y < height; y++) {
    const cur = raw.subarray(y * stride, (y + 1) * stride);
    const { sumAbs, zeros, ent } = filterRow(cur, prev, bpp, f);
    let best = 0;
    for (let k = 1; k < 5; k++) if (sumAbs[k] < sumAbs[best]) best = k;
    // zero-count adaptive: maximise zeros, tie-break by entropy estimate
    let bestZc = 0;
    let bestZcScore = -zeros[0] * 1000 + ent[0];
    for (let k = 1; k < 5; k++) {
      const s = -zeros[k] * 1000 + ent[k];
      if (s < bestZcScore) {
        bestZcScore = s;
        bestZc = k;
      }
    }
    const base = y * rowLen;
    // layout order: 0 adaptive(sum-abs), 1 adaptive(zero-count), 2 paeth,
    // 3 sub, 4 up, 5 avg, 6 none
    const put = (li: number, fi: number, ft: number): void => {
      layouts[li][base] = ft;
      f[fi].copy(layouts[li], base + 1);
    };
    put(0, best, best);
    put(1, bestZc, bestZc);
    put(2, 4, 4);
    put(3, 1, 1);
    put(4, 2, 2);
    put(5, 3, 3);
    put(6, 0, 0);
    prev = Buffer.from(cur);
  }
  return layouts;
}

function deflateBest(layouts: Buffer[]): { data: Buffer; buf: Buffer }[] {
  // Returns the two smallest deflations (default strategy), best first.
  const scored: { data: Buffer; buf: Buffer }[] = [];
  for (const buf of layouts) {
    const d = deflateSync(buf, { level: 9, memLevel: 9 });
    scored.push({ data: d, buf });
  }
  scored.sort((a, b) => a.data.length - b.data.length);
  return scored.slice(0, 2);
}

function luminanceSorted(palette: number[]): number[] {
  return [...palette].sort((a, b) => {
    const ra = (a >>> 24) & 0xff;
    const ga = (a >>> 16) & 0xff;
    const ba = (a >>> 8) & 0xff;
    const rb = (b >>> 24) & 0xff;
    const gb = (b >>> 16) & 0xff;
    const bb = (b >>> 8) & 0xff;
    const ya = 0.299 * ra + 0.587 * ga + 0.114 * ba;
    const yb = 0.299 * rb + 0.587 * gb + 0.114 * bb;
    if (ya !== yb) return ya - yb;
    if (ra !== rb) return ra - rb;
    if (ga !== gb) return ga - gb;
    if (ba !== bb) return ba - bb;
    return (a & 0xff) - (b & 0xff);
  });
}

function encodePng(width: number, height: number, rgba: Buffer): Buffer {
  const npix = width * height;
  // ---- analyse colours
  const indexOf = new Map<number, number>();
  const palette: number[] = []; // packed RGBA ints, first-occurrence order
  let allGrey = true;
  let allOpaque = true;
  let overPalette = false;
  for (let i = 0; i < npix; i++) {
    const o = i * 4;
    const r = rgba[o];
    const g = rgba[o + 1];
    const b = rgba[o + 2];
    const a = rgba[o + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) allOpaque = false;
    if (!overPalette) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      if (!indexOf.has(key)) {
        if (palette.length >= 256) {
          overPalette = true;
        } else {
          indexOf.set(key, palette.length);
          palette.push(key);
        }
      }
    }
  }
  const usePalette = !overPalette;
  let outType: number;
  let outBpp: number;
  if (usePalette) {
    outType = 3;
    outBpp = 1;
  } else if (allGrey && allOpaque) {
    outType = 0;
    outBpp = 1;
  } else if (allGrey) {
    outType = 4;
    outBpp = 2;
  } else if (allOpaque) {
    outType = 2;
    outBpp = 3;
  } else {
    outType = 6;
    outBpp = 4;
  }

  // ---- build unfiltered target-format rows, try orders/layouts, keep best
  const stride = width * outBpp;
  let bestData: Buffer | null = null;
  let topBufs: { buf: Buffer; size: number }[] = [];
  let winPalette: number[] = palette;

  const tryRaw = (raw: Buffer, pal: number[]): void => {
    const layouts = filterLayouts(width, height, raw, outBpp);
    const top = deflateBest(layouts);
    if (bestData === null || top[0].data.length < bestData.length) {
      bestData = top[0].data;
      winPalette = pal;
    }
    // keep the two best layouts overall for the Z_FILTERED retry
    for (const t of top) {
      topBufs.push({ buf: t.buf, size: t.data.length });
    }
    topBufs.sort((a, b) => a.size - b.size);
    topBufs = topBufs.slice(0, 2);
  };

  if (outType === 3) {
    // order 1: first occurrence
    const raw1 = Buffer.alloc(npix);
    for (let i = 0; i < npix; i++) {
      const o = i * 4;
      const key = ((rgba[o] << 24) | (rgba[o + 1] << 16) | (rgba[o + 2] << 8) | rgba[o + 3]) >>> 0;
      raw1[i] = indexOf.get(key) ?? 0;
    }
    tryRaw(raw1, palette);
    // order 2: luminance sorted
    const sorted = luminanceSorted(palette);
    const idx2 = new Map<number, number>();
    sorted.forEach((k, i) => idx2.set(k, i));
    const raw2 = Buffer.alloc(npix);
    for (let i = 0; i < npix; i++) {
      const o = i * 4;
      const key = ((rgba[o] << 24) | (rgba[o + 1] << 16) | (rgba[o + 2] << 8) | rgba[o + 3]) >>> 0;
      raw2[i] = idx2.get(key) ?? 0;
    }
    tryRaw(raw2, sorted);
  } else {
    const raw = Buffer.alloc(height * stride);
    if (outType === 0) {
      for (let i = 0; i < npix; i++) raw[i] = rgba[i * 4];
    } else if (outType === 4) {
      for (let i = 0; i < npix; i++) {
        raw[i * 2] = rgba[i * 4];
        raw[i * 2 + 1] = rgba[i * 4 + 3];
      }
    } else if (outType === 2) {
      for (let i = 0; i < npix; i++) {
        raw[i * 3] = rgba[i * 4];
        raw[i * 3 + 1] = rgba[i * 4 + 1];
        raw[i * 3 + 2] = rgba[i * 4 + 2];
      }
    } else {
      rgba.copy(raw);
    }
    tryRaw(raw, palette);
  }

  // retry the two best layouts with Z_FILTERED
  for (const t of topBufs) {
    const alt = deflateSync(t.buf, {
      level: 9,
      memLevel: 9,
      strategy: zlibConstants.Z_FILTERED,
    });
    if (alt.length < (bestData as Buffer).length) bestData = alt;
  }

  // ---- assemble PNG
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = outType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const parts: Buffer[] = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr)];
  if (outType === 3) {
    const plte = Buffer.alloc(winPalette.length * 3);
    for (let i = 0; i < winPalette.length; i++) {
      const key = winPalette[i];
      plte[i * 3] = (key >>> 24) & 0xff;
      plte[i * 3 + 1] = (key >>> 16) & 0xff;
      plte[i * 3 + 2] = (key >>> 8) & 0xff;
    }
    parts.push(chunk("PLTE", plte));
    // tRNS: alphas up to the last entry with alpha < 255
    let lastAlpha = -1;
    for (let i = 0; i < winPalette.length; i++) {
      if ((winPalette[i] & 0xff) !== 255) lastAlpha = i;
    }
    if (lastAlpha >= 0) {
      const trns = Buffer.alloc(lastAlpha + 1);
      for (let i = 0; i <= lastAlpha; i++) trns[i] = winPalette[i] & 0xff;
      parts.push(chunk("tRNS", trns));
    }
  }
  parts.push(chunk("IDAT", bestData as Buffer));
  parts.push(chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------- main
function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  const ids = fs
    .readdirSync(inputDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  for (const id of ids) {
    const inPath = path.join(inputDir, id, "image.png");
    if (!fs.existsSync(inPath)) continue;
    const decoded = decodePng(fs.readFileSync(inPath));
    const out = encodePng(decoded.width, decoded.height, decoded.rgba);
    const outDir = path.join(outputDir, id);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "image.png"), out);
  }
}

main();
