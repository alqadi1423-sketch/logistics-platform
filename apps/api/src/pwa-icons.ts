import { deflateSync } from "node:zlib";

/**
 * Driver PWA icons, generated at runtime instead of shipped as
 * binary files: the repository snapshot push cannot carry binary
 * assets, so committed .png files under apps/web/public would be
 * missing from a fresh clone and the manifest icons would 404.
 * Generating them here keeps the same URLs (/driver-icon-192.png,
 * /driver-icon-512.png) working from source alone, with no new
 * dependency: a minimal PNG encoder (node:zlib deflate + CRC32)
 * over a per-pixel drawing.
 *
 * The drawing is deterministic: theme-color background (#0f4c5c,
 * matching manifest.webmanifest) with a white map pin over a
 * route line ending in a start dot. Edges are anti-aliased by
 * 3x3 supersampling, so both sizes render the same glyph.
 */

export type PwaIconSize = 192 | 512;

type Rgb = readonly [number, number, number];

const BACKGROUND: Rgb = [0x0f, 0x4c, 0x5c]; // manifest theme_color
const GLYPH: Rgb = [0xff, 0xff, 0xff];

const SUPERSAMPLE = 3;

// --- CRC32 (PNG polynomial 0xEDB88320), table-driven ------------

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  // CRC covers the chunk type plus its data.
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

// --- Glyph geometry, in normalized [0,1) coordinates ------------

function inCircle(
  u: number, v: number, cu: number, cv: number, r: number,
): boolean {
  const du = u - cu;
  const dv = v - cv;
  return du * du + dv * dv <= r * r;
}

function inTriangle(
  u: number, v: number,
  a: readonly [number, number],
  b: readonly [number, number],
  c: readonly [number, number],
): boolean {
  const sign = (
    p: readonly [number, number],
    q: readonly [number, number],
    r: readonly [number, number],
  ) => (p[0] - r[0]) * (q[1] - r[1]) - (q[0] - r[0]) * (p[1] - r[1]);
  const p: readonly [number, number] = [u, v];
  const d1 = sign(p, a, b);
  const d2 = sign(p, b, c);
  const d3 = sign(p, c, a);
  const hasNegative = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPositive = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNegative && hasPositive);
}

/** True when (u, v) is within halfWidth of segment a-b. */
function nearSegment(
  u: number, v: number,
  a: readonly [number, number],
  b: readonly [number, number],
  halfWidth: number,
): boolean {
  const abU = b[0] - a[0];
  const abV = b[1] - a[1];
  const lengthSq = abU * abU + abV * abV;
  const t = Math.max(
    0,
    Math.min(1, ((u - a[0]) * abU + (v - a[1]) * abV) / lengthSq),
  );
  const du = u - (a[0] + t * abU);
  const dv = v - (a[1] + t * abV);
  return du * du + dv * dv <= halfWidth * halfWidth;
}

const PIN_CENTER: readonly [number, number] = [0.63, 0.34];
const PIN_RADIUS = 0.185;
const PIN_TIP: readonly [number, number] = [0.63, 0.62];
const ROUTE: readonly (readonly [number, number])[] = [
  [0.2, 0.8],
  [0.4, 0.8],
  [0.4, 0.62],
  [0.5, 0.62],
];
const ROUTE_HALF_WIDTH = 0.021;
const START_CENTER: readonly [number, number] = [0.2, 0.8];

/** Color at one sample point: white glyph over theme background. */
function sampleAt(u: number, v: number): Rgb {
  // Pin: head circle + tapering body down to the tip, with the
  // background punched back out as the pin's center hole.
  const inPin =
    inCircle(u, v, PIN_CENTER[0], PIN_CENTER[1], PIN_RADIUS) ||
    inTriangle(u, v, [0.5, 0.46], [0.76, 0.46], PIN_TIP);
  if (inPin) {
    return inCircle(u, v, PIN_CENTER[0], PIN_CENTER[1], 0.08)
      ? BACKGROUND
      : GLYPH;
  }
  // Start dot: white ring with a background center. Checked
  // before the route so the line does not paint over the hole.
  if (inCircle(u, v, START_CENTER[0], START_CENTER[1], 0.055)) {
    return inCircle(u, v, START_CENTER[0], START_CENTER[1], 0.026)
      ? BACKGROUND
      : GLYPH;
  }
  // Route line from the start dot toward the pin tip.
  for (let i = 0; i + 1 < ROUTE.length; i += 1) {
    if (nearSegment(u, v, ROUTE[i], ROUTE[i + 1], ROUTE_HALF_WIDTH)) {
      return GLYPH;
    }
  }
  return BACKGROUND;
}

/** Raw scanlines: filter byte 0 + RGB triplets, per PNG spec. */
function renderRaw(size: number): Buffer {
  const stride = 1 + size * 3;
  const raw = Buffer.alloc(stride * size);
  const samples = SUPERSAMPLE * SUPERSAMPLE;
  for (let y = 0; y < size; y += 1) {
    const row = y * stride; // raw[row] stays 0: filter type None
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let sy = 0; sy < SUPERSAMPLE; sy += 1) {
        const v = (y + (sy + 0.5) / SUPERSAMPLE) / size;
        for (let sx = 0; sx < SUPERSAMPLE; sx += 1) {
          const u = (x + (sx + 0.5) / SUPERSAMPLE) / size;
          const [sr, sg, sb] = sampleAt(u, v);
          r += sr;
          g += sg;
          b += sb;
        }
      }
      const offset = row + 1 + x * 3;
      raw[offset] = Math.round(r / samples);
      raw[offset + 1] = Math.round(g / samples);
      raw[offset + 2] = Math.round(b / samples);
    }
  }
  return raw;
}

function encodePng(size: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); // width
  ihdr.writeUInt32BE(size, 4); // height
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor RGB
  ihdr[10] = 0; // compression method
  ihdr[11] = 0; // filter method
  ihdr[12] = 0; // interlace method: none
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(renderRaw(size), { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const cache = new Map<PwaIconSize, Buffer>();

/**
 * The driver PWA icon at the given size, generated once and
 * cached for the life of the process. Callers must not mutate
 * the returned buffer.
 */
export function pwaIcon(size: PwaIconSize): Buffer {
  if (size !== 192 && size !== 512) {
    throw new RangeError(`Unsupported PWA icon size: ${size}`);
  }
  let icon = cache.get(size);
  if (!icon) {
    icon = encodePng(size);
    cache.set(size, icon);
  }
  return icon;
}
