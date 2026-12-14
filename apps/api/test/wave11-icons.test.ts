import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { pwaIcon } from "../src/pwa-icons.ts";
import { createApp } from "../src/server.ts";

/**
 * Wave 11 PWA icon fix: the driver icons are generated at
 * runtime (apps/api/src/pwa-icons.ts) instead of shipped as
 * binary files, because binary assets do not survive the
 * repository snapshot push and a fresh clone would 404 them.
 * These tests pin the PNG structure with an independent CRC32
 * implementation, the deterministic bytes, the HTTP serving
 * (content type, ETag/304), and the absence of .png files
 * under apps/web/public.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const SIZES = [192, 512] as const;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * Bitwise CRC32 (PNG polynomial), deliberately not the
 * table-driven implementation under test.
 */
function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let k = 0; k < 8; k += 1) {
      crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface PngChunk {
  type: string;
  data: Buffer;
}

/** Parses and CRC-validates every chunk; asserts exact framing. */
function parsePng(png: Buffer): PngChunk[] {
  assert.deepEqual([...png.subarray(0, 8)], PNG_SIGNATURE);
  const chunks: PngChunk[] = [];
  let offset = 8;
  while (offset < png.length) {
    assert.ok(offset + 12 <= png.length, "truncated chunk");
    const length = png.readUInt32BE(offset);
    const type = png.toString("ascii", offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);
    assert.equal(data.length, length, `${type} data truncated`);
    const storedCrc = png.readUInt32BE(offset + 8 + length);
    assert.equal(
      storedCrc,
      crc32(png.subarray(offset + 4, offset + 8 + length)),
      `${type} CRC mismatch`,
    );
    chunks.push({ type, data: Buffer.from(data) });
    offset += 12 + length;
  }
  assert.equal(offset, png.length, "trailing bytes after last chunk");
  return chunks;
}

function inflatedRaw(png: Buffer): Buffer {
  const idat = parsePng(png)
    .filter((chunk) => chunk.type === "IDAT")
    .map((chunk) => chunk.data);
  assert.ok(idat.length > 0, "no IDAT chunk");
  return inflateSync(Buffer.concat(idat));
}

function pixelAt(raw: Buffer, size: number, u: number, v: number) {
  const x = Math.floor(u * size);
  const y = Math.floor(v * size);
  const offset = y * (1 + size * 3) + 1 + x * 3;
  return [raw[offset], raw[offset + 1], raw[offset + 2]];
}

test("generated icons are structurally valid PNGs at 192 and 512", () => {
  for (const size of SIZES) {
    const png = pwaIcon(size);
    const chunks = parsePng(png);
    assert.deepEqual(
      chunks.map((chunk) => chunk.type),
      ["IHDR", "IDAT", "IEND"],
    );

    const ihdr = chunks[0].data;
    assert.equal(ihdr.length, 13);
    assert.equal(ihdr.readUInt32BE(0), size, "IHDR width");
    assert.equal(ihdr.readUInt32BE(4), size, "IHDR height");
    assert.equal(ihdr[8], 8, "bit depth");
    assert.equal(ihdr[9], 2, "color type RGB");
    assert.equal(ihdr[12], 0, "no interlace");

    // IDAT inflates to one filter byte + RGB triplets per row.
    const raw = inflatedRaw(png);
    assert.equal(raw.length, size * (1 + size * 3));
    for (let y = 0; y < size; y += 1) {
      assert.equal(raw[y * (1 + size * 3)], 0, `row ${y} filter byte`);
    }

    // Theme-color background, white pin glyph, punched-out hole.
    assert.deepEqual(pixelAt(raw, size, 0.02, 0.02), [0x0f, 0x4c, 0x5c]);
    assert.deepEqual(pixelAt(raw, size, 0.63, 0.2), [0xff, 0xff, 0xff]);
    assert.deepEqual(pixelAt(raw, size, 0.63, 0.34), [0x0f, 0x4c, 0x5c]);
  }
});

test("generated icons are deterministic and cached", () => {
  for (const size of SIZES) {
    const first = pwaIcon(size);
    const second = pwaIcon(size);
    assert.equal(second, first, "cached instance returned");
    assert.ok(second.equals(first), "identical bytes across calls");
  }
  assert.ok(!pwaIcon(192).equals(pwaIcon(512)), "sizes differ");
  assert.throws(() => pwaIcon(256 as any), RangeError);
});

test("icons are served over HTTP with image/png and ETag/304", async (t) => {
  const app = createApp({
    rateLimits: { login: { limit: 1000, windowMs: 60000 } },
  });
  await new Promise<void>((r) => app.server.listen(0, r));
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;

  for (const size of SIZES) {
    const res = await fetch(`${base}/driver-icon-${size}.png`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
    const etag = res.headers.get("etag");
    assert.ok(etag, "etag present");
    const body = Buffer.from(await res.arrayBuffer());
    assert.ok(body.equals(pwaIcon(size)), "served bytes are generated icon");

    const revalidated = await fetch(`${base}/driver-icon-${size}.png`, {
      headers: { "if-none-match": etag },
    });
    assert.equal(revalidated.status, 304);
    assert.equal((await revalidated.arrayBuffer()).byteLength, 0);
  }
});

test("no binary .png assets remain under apps/web/public", () => {
  const pngs = readdirSync(join(root, "apps/web/public"), {
    recursive: true,
  }).filter((name) => String(name).toLowerCase().endsWith(".png"));
  assert.deepEqual(pngs, []);
});
