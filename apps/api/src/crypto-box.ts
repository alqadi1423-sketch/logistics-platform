import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from "node:crypto";

/**
 * AES-256-GCM encryption box for secrets at rest (G-26 webhook
 * signing secrets, G-19 backup bundles).
 *
 * Keys are 32 bytes, supplied base64-encoded via environment
 * (WEBHOOK_SECRET_ENCRYPTION_KEY / BACKUP_ENCRYPTION_KEY) — never
 * stored in the database or the backup itself. Losing the key means
 * losing the encrypted secrets/backups; there is no recovery path,
 * by design. Key material is never logged or echoed in errors.
 *
 * String format (for DB columns):  v1.<iv>.<tag>.<ciphertext>
 *   each part base64url; iv 12 bytes, tag 16 bytes.
 * Buffer format (for files): "LGB1" magic + iv(12) + tag(16) + ct.
 * Optional AAD binds a ciphertext to a context (e.g. endpoint id)
 * so rows cannot be swapped between tenants undetected.
 */

export type EncryptionKey = Buffer | string;

const STRING_PREFIX = "v1.";
const BUFFER_MAGIC = Buffer.from("LGB1", "ascii");
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Parses/validates a 32-byte base64 key. Throws without echoing it. */
export function parseEncryptionKey(key: EncryptionKey): Buffer {
  const buf = Buffer.isBuffer(key) ? key : Buffer.from(key, "base64");
  if (buf.length !== 32) {
    throw new Error(
      "Encryption key must be 32 bytes, base64-encoded " +
        `(decoded ${buf.length} bytes); generate one with: ` +
        "node -e \"console.log(require('crypto').randomBytes(32).toString('base64'))\"",
    );
  }
  return buf;
}

/** True when a stored string is in crypto-box format (vs plaintext). */
export function isEncryptedSecret(value: string): boolean {
  return value.startsWith(STRING_PREFIX) && value.split(".").length === 4;
}

export function encryptSecret(
  plaintext: string,
  key: EncryptionKey,
  aad?: string,
): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", parseEncryptionKey(key), iv);
  if (aad) cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    "v1",
    iv.toString("base64url"),
    tag.toString("base64url"),
    ct.toString("base64url"),
  ].join(".");
}

export function decryptSecret(
  stored: string,
  key: EncryptionKey,
  aad?: string,
): string {
  if (!isEncryptedSecret(stored)) {
    throw new Error("Stored secret is not in encrypted (v1) format");
  }
  const [, ivB64, tagB64, ctB64] = stored.split(".");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    parseEncryptionKey(key),
    Buffer.from(ivB64, "base64url"),
  );
  decipher.setAuthTag(Buffer.from(tagB64, "base64url"));
  if (aad) decipher.setAAD(Buffer.from(aad, "utf8"));
  try {
    return Buffer.concat([
      decipher.update(Buffer.from(ctB64, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    // Wrong key / tampered / wrong AAD: one generic message, no detail
    // that could help an attacker distinguish the failure mode.
    throw new Error("Secret decryption failed (wrong key or tampered data)");
  }
}

export function encryptBuffer(data: Buffer, key: EncryptionKey): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", parseEncryptionKey(key), iv);
  const ct = Buffer.concat([cipher.update(data), cipher.final()]);
  return Buffer.concat([BUFFER_MAGIC, iv, cipher.getAuthTag(), ct]);
}

export function isEncryptedBuffer(data: Buffer): boolean {
  return (
    data.length > BUFFER_MAGIC.length + IV_BYTES + TAG_BYTES &&
    data.subarray(0, BUFFER_MAGIC.length).equals(BUFFER_MAGIC)
  );
}

export function decryptBuffer(data: Buffer, key: EncryptionKey): Buffer {
  if (!isEncryptedBuffer(data)) {
    throw new Error("Data is not in encrypted bundle format");
  }
  const ivStart = BUFFER_MAGIC.length;
  const tagStart = ivStart + IV_BYTES;
  const ctStart = tagStart + TAG_BYTES;
  const decipher = createDecipheriv(
    "aes-256-gcm",
    parseEncryptionKey(key),
    data.subarray(ivStart, tagStart),
  );
  decipher.setAuthTag(data.subarray(tagStart, ctStart));
  try {
    return Buffer.concat([
      decipher.update(data.subarray(ctStart)),
      decipher.final(),
    ]);
  } catch {
    throw new Error(
      "Backup decryption failed (wrong BACKUP_ENCRYPTION_KEY or tampered data)",
    );
  }
}
