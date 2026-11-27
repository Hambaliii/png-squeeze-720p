// PNG squeeze: smallest lossless PNG for 1280x720 RGBA screenshots.
// Node 22, built-ins only (fs, path, zlib). No clock, no randomness, no network.

import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR || "/input";
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR || "/output";

// ---------------- CRC32 (PNG, poly 0xEDB88320) ----------------
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}
function crc32(buf: Buffer, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------- PNG decode (RGBA, 8-bit) ----------------
function readU32BE(buf: Buffer, off: number): number {
  return buf.readUInt32BE(off);
}

interface Decoded {
  width: number;
  height: number;
  pixels: Buffer; // width*height*4 raw RGBA
}

function decodePng(file: string): Decoded {
  const data = fs.readFileSync(file);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (data.length < 8 || !data.subarray(0, 8).equals(sig)) {
    throw new Error(`not a PNG: ${file}`);
  }
  let off = 8;
  let width = 0;
  let height = 0;
  const idat: Buffer[] = [];
  while (off + 12 <= data.length) {
    const len = readU32BE(data, off);
    const type = data.toString("ascii", off + 4, off + 8);
    const chunkData = data.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      width = readU32BE(chunkData, 0);
      height = readU32BE(chunkData, 4);
      const bitDepth = chunkData[8];
      const colourType = chunkData[9];
      if (bitDepth !== 8 || colourType !== 6) {
        throw new Error(`unsupported input PNG (bitDepth ${bitDepth}, colourType ${colourType}): ${file}`);
      }
    } else if (type === "IDAT") {
      idat.push(Buffer.from(chunkData));
    } else if (type === "IEND") {
      break;
    }
    off += 12 + len;
  }
  if (!width || !height) throw new Error(`missing IHDR: ${file}`);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const rowLen = stride + 1;
  if (raw.length !== rowLen * height) {
    throw new Error(`bad inflated length for ${file}: got ${raw.length}, want ${rowLen * height}`);
  }
  const pixels = Buffer.allocUnsafe(stride * height);
  const bpp = 4;
  for (let y = 0; y < height; y++) {
    const f = raw[y * rowLen];
    const src = raw.subarray(y * rowLen + 1, (y + 1) * rowLen);
    const dst = pixels.subarray(y * stride, (y + 1) * stride);
    const up = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? dst[x - bpp] : 0;
      const b = up ? up[x] : 0;
      const c = x >= bpp && up ? up[x - bpp] : 0;
      let v = src[x];
      switch (f) {
        case 0:
          break;
        case 1:
          v = (v + a) & 0xff;
          break;
        case 2:
          v = (v + b) & 0xff;
          break;
        case 3:
          v = (v + ((a + b) >> 1)) & 0xff;
          break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          v = (v + pr) & 0xff;
          break;
        }
        default:
          throw new Error(`bad filter type ${f} in ${file}`);
      }
      dst[x] = v;
    }
  }
  return { width, height, pixels };
}

// ---------------- Analysis ----------------
interface Analysis {
  distinct: number; // capped at 257
  allOpaque: boolean;
  allGrey: boolean;
}

function analyse(pixels: Buffer): Analysis {
  const seen = new Set<number>();
  let distinct = 0;
  let allOpaque = true;
  let allGrey = true;
  const n = pixels.length;
  for (let i = 0; i < n; i += 4) {
    const r = pixels[i];
    const g = pixels[i + 1];
    const b = pixels[i + 2];
    const a = pixels[i + 3];
    if (a !== 255) allOpaque = false;
    if (r !== g || g !== b) allGrey = false;
    if (distinct <= 256) {
      const key = ((r * 256 + g) * 256 + b) * 256 + a;
      if (!seen.has(key)) {
        seen.add(key);
        distinct++;
      }
    }
    if (!allOpaque && !allGrey && distinct > 256) break;
  }
  return { distinct, allOpaque, allGrey };
}

// ---------------- Layout selection ----------------
interface Layout {
  colourType: number;
  bpp: number; // bytes per pixel of chosen layout
  pixels: Buffer; // width*height*bpp raw bytes in chosen layout
  palette?: Buffer; // RGB triples for colour type 3
  trns?: Buffer; // alpha per palette entry (only up to last non-opaque)
}

function buildLayout(width: number, height: number, src: Buffer, an: Analysis): Layout {
  const npx = width * height;
  if (an.allGrey && an.allOpaque) {
    const out = Buffer.allocUnsafe(npx);
    for (let i = 0, j = 0; i < src.length; i += 4, j++) out[j] = src[i];
    return { colourType: 0, bpp: 1, pixels: out };
  }
  if (an.distinct <= 256) {
    // Palette in first-occurrence order.
    const indexOf = new Map<number, number>();
    const palRgb: number[] = [];
    const palA: number[] = [];
    const out = Buffer.allocUnsafe(npx);
    for (let i = 0, j = 0; i < src.length; i += 4, j++) {
      const r = src[i], g = src[i + 1], b = src[i + 2], a = src[i + 3];
      const key = ((r * 256 + g) * 256 + b) * 256 + a;
      let idx = indexOf.get(key);
      if (idx === undefined) {
        idx = palRgb.length / 3;
        indexOf.set(key, idx);
        palRgb.push(r, g, b);
        palA.push(a);
      }
      out[j] = idx;
    }
    const palette = Buffer.from(palRgb);
    // tRNS only if some entry has alpha < 255; trim trailing opaque entries.
    let trns: Buffer | undefined;
    let lastNonOpaque = -1;
    for (let k = 0; k < palA.length; k++) if (palA[k] < 255) lastNonOpaque = k;
    if (lastNonOpaque >= 0) trns = Buffer.from(palA.slice(0, lastNonOpaque + 1));
    return { colourType: 3, bpp: 1, pixels: out, palette, trns };
  }
  if (an.allGrey) {
    const out = Buffer.allocUnsafe(npx * 2);
    for (let i = 0, j = 0; i < src.length; i += 4, j += 2) {
      out[j] = src[i];
      out[j + 1] = src[i + 3];
    }
    return { colourType: 4, bpp: 2, pixels: out };
  }
  if (an.allOpaque) {
    const out = Buffer.allocUnsafe(npx * 3);
    for (let i = 0, j = 0; i < src.length; i += 4, j += 3) {
      out[j] = src[i];
      out[j + 1] = src[i + 1];
      out[j + 2] = src[i + 2];
    }
    return { colourType: 2, bpp: 3, pixels: out };
  }
  return { colourType: 6, bpp: 4, pixels: Buffer.from(src) };
}

// ---------------- Filtering ----------------
function filterRow(
  out: Buffer,
  outOff: number,
  raw: Buffer,
  rawOff: number,
  up: Buffer | null,
  upOff: number,
  len: number,
  bpp: number,
  ftype: number,
): void {
  out[outOff] = ftype;
  for (let x = 0; x < len; x++) {
    const rawV = raw[rawOff + x];
    const left = x >= bpp ? raw[rawOff + x - bpp] : 0;
    const above = up ? up[upOff + x] : 0;
    const upLeft = x >= bpp && up ? up[upOff + x - bpp] : 0;
    let pred = 0;
    switch (ftype) {
      case 0:
        pred = 0;
        break;
      case 1:
        pred = left;
        break;
      case 2:
        pred = above;
        break;
      case 3:
        pred = (left + above) >> 1;
        break;
      case 4: {
        const p = left + above - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - above);
        const pc = Math.abs(p - upLeft);
        pred = pa <= pb && pa <= pc ? left : pb <= pc ? above : upLeft;
        break;
      }
    }
    out[outOff + 1 + x] = (rawV - pred) & 0xff;
  }
}

function rowEntropy(filtered: Buffer, off: number, len: number): number {
  const counts = new Uint32Array(256);
  for (let i = 0; i < len; i++) counts[filtered[off + i]]++;
  let sum = 0;
  for (let v = 0; v < 256; v++) {
    const c = counts[v];
    if (c) sum += c * Math.log2(len / c);
  }
  return sum;
}

function buildFiltered(
  width: number,
  height: number,
  px: Buffer,
  bpp: number,
  mode: "f0" | "f2" | "ent",
): Buffer {
  const stride = width * bpp;
  const out = Buffer.allocUnsafe((stride + 1) * height);
  const scratch = Buffer.allocUnsafe(stride + 1);
  for (let y = 0; y < height; y++) {
    const rawOff = y * stride;
    const upOff = y > 0 ? (y - 1) * stride : 0;
    const up = y > 0 ? px : null;
    const outOff = y * (stride + 1);
    if (mode === "f0") {
      filterRow(out, outOff, px, rawOff, up, upOff, stride, bpp, 0);
    } else if (mode === "f2") {
      filterRow(out, outOff, px, rawOff, up, upOff, stride, bpp, 2);
    } else {
      let bestType = 0;
      let bestEnt = Infinity;
      for (let f = 0; f < 5; f++) {
        filterRow(scratch, 0, px, rawOff, up, upOff, stride, bpp, f);
        const e = rowEntropy(scratch, 1, stride);
        if (e < bestEnt) {
          bestEnt = e;
          bestType = f;
        }
      }
      filterRow(out, outOff, px, rawOff, up, upOff, stride, bpp, bestType);
    }
  }
  return out;
}

// ---------------- PNG writing ----------------
function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

function writePng(
  width: number,
  height: number,
  layout: Layout,
  compressed: Buffer,
): Buffer {
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = layout.colourType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const parts: Buffer[] = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
  ];
  if (layout.palette) parts.push(chunk("PLTE", layout.palette));
  if (layout.trns) parts.push(chunk("tRNS", layout.trns));
  parts.push(chunk("IDAT", compressed));
  parts.push(chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---------------- Main ----------------
function squeezeFile(inFile: string, outFile: string): number {
  const dec = decodePng(inFile);
  const an = analyse(dec.pixels);
  const layout = buildLayout(dec.width, dec.height, dec.pixels, an);
  let best: Buffer | null = null;
  for (const mode of ["f0", "f2", "ent"] as const) {
    const filtered = buildFiltered(dec.width, dec.height, layout.pixels, layout.bpp, mode);
    const comp = zlib.deflateSync(filtered, { level: 9 });
    if (best === null || comp.length < best.length) best = comp;
  }
  const png = writePng(dec.width, dec.height, layout, best!);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, png);
  return png.length;
}

function main(): void {
  const ids = fs
    .readdirSync(INPUT_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  let total = 0;
  for (const id of ids) {
    const inFile = path.join(INPUT_DIR, id, "image.png");
    const outFile = path.join(OUTPUT_DIR, id, "image.png");
    const n = squeezeFile(inFile, outFile);
    total += n;
    console.log(`${id}: ${n} bytes`);
  }
  console.log(`total: ${total} bytes, ${ids.length} instances`);
}

main();
