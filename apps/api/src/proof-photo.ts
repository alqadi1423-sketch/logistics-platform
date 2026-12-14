/**
 * Proof-of-delivery photo metadata stripping (Wave 1, G-09).
 *
 * A driver's photo can carry EXIF GPS coordinates, timestamps, and
 * device identifiers. Before a proof photo is stored, metadata
 * segments/chunks are removed byte-wise (no image decoding, no
 * dependencies) and the remaining structure is validated:
 *
 * - JPEG: APP1 segments (EXIF and XMP) and COM comments are
 *   dropped; everything from SOS (scan data) through EOI is kept
 *   verbatim, and any trailing bytes after EOI are discarded.
 * - PNG: eXIf, tEXt, iTXt, and zTXt chunks are dropped; all other
 *   chunks (including CRCs) are kept verbatim; trailing bytes
 *   after IEND are discarded.
 * - WebP: EXIF and "XMP " chunks are dropped, the VP8X feature
 *   flags for them are cleared, and the RIFF size is rewritten.
 *
 * Malformed structure throws ProofPhotoError: an image we cannot
 * parse is an image we cannot prove is metadata-free, so it is
 * rejected rather than stored unstripped.
 */

export class ProofPhotoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProofPhotoError";
  }
}

export type ProofPhotoContentType =
  | "image/jpeg"
  | "image/png"
  | "image/webp";

/** True when the magic bytes match the declared image type. */
export function proofPhotoMagicMatches(
  bytes: Buffer,
  contentType: ProofPhotoContentType,
): boolean {
  if (contentType === "image/jpeg") {
    return (
      bytes.length > 3 &&
      bytes[0] === 0xff &&
      bytes[1] === 0xd8 &&
      bytes[2] === 0xff
    );
  }
  if (contentType === "image/png") {
    return (
      bytes.length > 8 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }
  return (
    bytes.length > 12 &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  );
}

/**
 * Returns a copy of the image with metadata removed. The image
 * data itself is byte-identical to the input apart from the
 * dropped segments/chunks (and the WebP RIFF size / VP8X flags).
 */
export function stripProofPhotoMetadata(
  bytes: Buffer,
  contentType: ProofPhotoContentType,
): Buffer {
  if (!proofPhotoMagicMatches(bytes, contentType)) {
    throw new ProofPhotoError(
      "Proof photo content does not match its declared type",
    );
  }
  const stripped =
    contentType === "image/jpeg"
      ? stripJpeg(bytes)
      : contentType === "image/png"
        ? stripPng(bytes)
        : stripWebp(bytes);
  if (!proofPhotoMagicMatches(stripped, contentType)) {
    throw new ProofPhotoError("Proof photo structure is invalid");
  }
  return stripped;
}

function stripJpeg(bytes: Buffer): Buffer {
  const parts: Buffer[] = [bytes.subarray(0, 2)]; // SOI
  let offset = 2;
  for (;;) {
    // Each segment starts with 0xFF (possibly repeated fill bytes)
    // followed by a non-zero marker byte.
    if (offset + 1 >= bytes.length || bytes[offset] !== 0xff) {
      throw new ProofPhotoError("Proof photo JPEG structure is invalid");
    }
    let markerAt = offset + 1;
    while (markerAt < bytes.length && bytes[markerAt] === 0xff) {
      markerAt += 1;
    }
    if (markerAt >= bytes.length) {
      throw new ProofPhotoError("Proof photo JPEG structure is invalid");
    }
    const marker = bytes[markerAt];
    const segmentStart = markerAt - 1;
    if (marker === 0x00 || marker === 0xd8) {
      throw new ProofPhotoError("Proof photo JPEG structure is invalid");
    }
    if (marker === 0xd9) {
      // EOI before any scan data: not a usable photo.
      throw new ProofPhotoError("Proof photo JPEG has no image data");
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      // Standalone markers (TEM, RSTn) carry no length/payload.
      parts.push(bytes.subarray(segmentStart, markerAt + 1));
      offset = markerAt + 1;
      continue;
    }
    if (markerAt + 3 > bytes.length) {
      throw new ProofPhotoError("Proof photo JPEG structure is invalid");
    }
    const length = bytes.readUInt16BE(markerAt + 1);
    if (length < 2 || markerAt + 1 + length > bytes.length) {
      throw new ProofPhotoError("Proof photo JPEG structure is invalid");
    }
    const segmentEnd = markerAt + 1 + length;
    if (marker === 0xda) {
      // SOS: header segment, then entropy-coded data. Inside scan
      // data 0xFF is escaped as FF00 and restart markers are
      // FFD0-FFD7, so the first FFD9 is the real EOI; anything
      // after it (appended metadata) is discarded.
      let eoiAt = -1;
      for (let i = segmentEnd; i + 1 < bytes.length; i += 1) {
        if (bytes[i] === 0xff && bytes[i + 1] === 0xd9) {
          eoiAt = i;
          break;
        }
      }
      if (eoiAt === -1) {
        throw new ProofPhotoError("Proof photo JPEG has no image data");
      }
      parts.push(bytes.subarray(segmentStart, eoiAt + 2));
      return Buffer.concat(parts);
    }
    // APP1 (EXIF/XMP) and COM carry metadata; drop them. APP0
    // (JFIF), APP2 (ICC), quantization/Huffman tables, SOF, etc.
    // are image structure and stay.
    if (marker !== 0xe1 && marker !== 0xfe) {
      parts.push(bytes.subarray(segmentStart, segmentEnd));
    }
    offset = segmentEnd;
  }
}

const PNG_METADATA_CHUNKS = new Set(["eXIf", "tEXt", "iTXt", "zTXt"]);

function stripPng(bytes: Buffer): Buffer {
  const parts: Buffer[] = [bytes.subarray(0, 8)]; // signature
  let offset = 8;
  let sawIhdr = false;
  let sawIdat = false;
  for (;;) {
    if (offset + 8 > bytes.length) {
      throw new ProofPhotoError("Proof photo PNG structure is invalid");
    }
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    const chunkEnd = offset + 12 + length; // length+type+data+CRC
    if (length > bytes.length || chunkEnd > bytes.length) {
      throw new ProofPhotoError("Proof photo PNG structure is invalid");
    }
    if (!sawIhdr && type !== "IHDR") {
      throw new ProofPhotoError("Proof photo PNG structure is invalid");
    }
    if (type === "IHDR") sawIhdr = true;
    if (type === "IDAT") sawIdat = true;
    if (!PNG_METADATA_CHUNKS.has(type)) {
      parts.push(bytes.subarray(offset, chunkEnd));
    }
    offset = chunkEnd;
    if (type === "IEND") {
      if (!sawIdat) {
        throw new ProofPhotoError("Proof photo PNG has no image data");
      }
      // Trailing bytes after IEND are discarded.
      return Buffer.concat(parts);
    }
  }
}

const WEBP_METADATA_CHUNKS = new Set(["EXIF", "XMP "]);

function stripWebp(bytes: Buffer): Buffer {
  const riffSize = bytes.readUInt32LE(4);
  const riffEnd = Math.min(bytes.length, 8 + riffSize);
  if (riffSize < 4 || riffEnd < 12) {
    throw new ProofPhotoError("Proof photo WebP structure is invalid");
  }
  const chunks: Buffer[] = [];
  let offset = 12;
  let sawImage = false;
  let removedExif = false;
  let removedXmp = false;
  while (offset + 8 <= riffEnd) {
    const type = bytes.toString("ascii", offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;
    const payloadEnd = payloadStart + length;
    const chunkEnd = payloadEnd + (length % 2); // chunks are even-padded
    if (payloadEnd > riffEnd) {
      throw new ProofPhotoError("Proof photo WebP structure is invalid");
    }
    if (type === "VP8 " || type === "VP8L" || type === "VP8X") {
      sawImage = true;
    }
    if (WEBP_METADATA_CHUNKS.has(type)) {
      if (type === "EXIF") removedExif = true;
      if (type === "XMP ") removedXmp = true;
    } else {
      // Copy so the VP8X flag byte can be adjusted in place below.
      chunks.push(Buffer.from(bytes.subarray(offset, Math.min(chunkEnd, riffEnd))));
    }
    offset = chunkEnd;
  }
  if (!sawImage || chunks.length === 0) {
    throw new ProofPhotoError("Proof photo WebP has no image data");
  }
  // Clear VP8X EXIF (0x08) / XMP (0x04) feature flags for chunks
  // we removed, so decoders do not look for them.
  for (const chunk of chunks) {
    if (chunk.toString("ascii", 0, 4) === "VP8X" && chunk.length > 8) {
      if (removedExif) chunk[8] &= ~0x08;
      if (removedXmp) chunk[8] &= ~0x04;
    }
  }
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(4 + body.length, 4);
  header.write("WEBP", 8, "ascii");
  return Buffer.concat([header, body]);
}
