import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Two-factor authentication primitives: HOTP (RFC 4226), TOTP
 * (RFC 6238), base32 (RFC 4648), otpauth:// provisioning URLs, and
 * single-use recovery codes. Zero dependencies; node:crypto only.
 *
 * Secrets are base32 strings (no padding, uppercase) so they can be
 * shown to / typed by a user and stored (encrypted at rest by the
 * caller, e.g. crypto-box) as text. This module never logs or echoes
 * secret material in errors.
 *
 * Caller responsibilities (deliberately not hidden in here):
 * - Replay protection: verifyTotp is replay-agnostic — the same code
 *   verifies repeatedly inside its window. Persist the counter from
 *   verifyTotpCounter and reject counters <= the last accepted one.
 * - Rate limiting / lockout on verification attempts.
 * - Recovery codes are single-use: store only hashRecoveryCode()
 *   output and delete/mark-used the hash on a successful verify.
 */

export type TotpAlgorithm = "sha1" | "sha256" | "sha512";

export interface HotpOptions {
  /** Code length, 6-8. Default 6. */
  digits?: number;
  /** HMAC algorithm. Default "sha1" (authenticator-app standard). */
  algorithm?: TotpAlgorithm;
}

export interface TotpOptions extends HotpOptions {
  /** Time step in seconds. Default 30. */
  periodSeconds?: number;
}

export interface VerifyTotpOptions extends TotpOptions {
  /**
   * Number of adjacent time steps accepted on each side of the
   * current one (clock-skew tolerance). Default 1, i.e. codes from
   * the previous, current, and next step are accepted.
   */
  window?: number;
}

export interface OtpauthUrlOptions {
  issuer: string;
  account: string;
  secret: string;
  digits?: number;
  /** Time step in seconds. Default 30. Alias: periodSeconds. */
  period?: number;
  periodSeconds?: number;
  algorithm?: TotpAlgorithm;
}

/* ------------------------------------------------------------------ */
/* Base32 (RFC 4648)                                                   */
/* ------------------------------------------------------------------ */

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const BASE32_VALUES = new Map<string, number>(
  [...BASE32_ALPHABET].map((ch, i) => [ch, i]),
);
// Valid unpadded lengths mod 8 (chars per 5-byte block) and the
// padding each requires: 2->6, 4->4, 5->3, 7->1, 0->0.
const BASE32_PADDING: Record<number, number> = {
  0: 0,
  2: 6,
  4: 4,
  5: 3,
  7: 1,
};

/** Encodes bytes as base32, uppercase, without padding. */
export function base32Encode(data: Buffer | Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of data) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 0x1f];
    }
    buffer &= (1 << bits) - 1; // keep only the not-yet-emitted bits
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(buffer << (5 - bits)) & 0x1f];
  }
  return out;
}

/**
 * Decodes base32. Accepts lowercase, embedded whitespace, and
 * optional (but, if present, correct) "=" padding. Throws on any
 * malformed input: invalid characters, impossible length, wrong
 * padding, or non-zero trailing bits.
 */
export function base32Decode(input: string): Buffer {
  if (typeof input !== "string") {
    throw new Error("Base32 input must be a string");
  }
  const compact = input.replace(/\s+/g, "").toUpperCase();
  const padStart = compact.indexOf("=");
  const data = padStart === -1 ? compact : compact.slice(0, padStart);
  const padding = padStart === -1 ? "" : compact.slice(padStart);
  if (padding !== "" && !/^=+$/.test(padding)) {
    throw new Error("Invalid base32: padding must be trailing '=' only");
  }
  const expectedPadding = BASE32_PADDING[data.length % 8];
  if (expectedPadding === undefined) {
    throw new Error("Invalid base32: impossible length");
  }
  if (padding !== "" && padding.length !== expectedPadding) {
    throw new Error("Invalid base32: incorrect padding");
  }

  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const ch of data) {
    const value = BASE32_VALUES.get(ch);
    if (value === undefined) {
      throw new Error("Invalid base32: character outside A-Z2-7");
    }
    buffer = (buffer << 5) | value;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >>> bits) & 0xff);
      buffer &= (1 << bits) - 1;
    }
  }
  if (buffer !== 0) {
    // Leftover bits must be zero, otherwise the encoding is not the
    // canonical encoding of any byte string.
    throw new Error("Invalid base32: non-zero trailing bits");
  }
  return Buffer.from(bytes);
}

/* ------------------------------------------------------------------ */
/* HOTP / TOTP                                                         */
/* ------------------------------------------------------------------ */

function normalizeAlgorithm(algorithm: TotpAlgorithm | undefined): TotpAlgorithm {
  const algo = (algorithm ?? "sha1").toLowerCase();
  if (algo !== "sha1" && algo !== "sha256" && algo !== "sha512") {
    throw new Error(`Unsupported TOTP algorithm: ${String(algorithm)}`);
  }
  return algo;
}

function normalizeDigits(digits: number | undefined): number {
  const value = digits ?? 6;
  if (!Number.isInteger(value) || value < 6 || value > 8) {
    throw new Error("TOTP digits must be an integer between 6 and 8");
  }
  return value;
}

function normalizePeriod(periodSeconds: number | undefined): number {
  const value = periodSeconds ?? 30;
  if (!Number.isInteger(value) || value < 1 || value > 86_400) {
    throw new Error("TOTP periodSeconds must be an integer between 1 and 86400");
  }
  return value;
}

function decodeSecret(secretBase32: string): Buffer {
  const key = base32Decode(secretBase32);
  if (key.length === 0) {
    throw new Error("TOTP secret must not be empty");
  }
  return key;
}

function hotpFromKey(
  key: Buffer,
  counter: bigint,
  digits: number,
  algorithm: TotpAlgorithm,
): string {
  const counterBytes = Buffer.alloc(8);
  counterBytes.writeBigUInt64BE(counter);
  const digest = createHmac(algorithm, key).update(counterBytes).digest();
  // Dynamic truncation (RFC 4226 section 5.3).
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(binary % 10 ** digits).padStart(digits, "0");
}

/**
 * Generates a fresh TOTP secret: `bytes` of CSPRNG output (default
 * 20 bytes / 160 bits, per RFC 4226) as unpadded base32.
 */
export function generateTotpSecret(bytes = 20): string {
  if (!Number.isInteger(bytes) || bytes < 1 || bytes > 1024) {
    throw new Error("TOTP secret size must be an integer between 1 and 1024 bytes");
  }
  return base32Encode(randomBytes(bytes));
}

/** HOTP code (RFC 4226) for an explicit counter value. */
export function hotpCode(
  secretBase32: string,
  counter: number | bigint,
  options: HotpOptions = {},
): string {
  const value = typeof counter === "bigint" ? counter : BigInt(counter);
  if (
    (typeof counter === "number" && !Number.isSafeInteger(counter)) ||
    value < 0n ||
    value > 0xffff_ffff_ffff_ffffn
  ) {
    throw new Error("HOTP counter must be a non-negative 64-bit integer");
  }
  return hotpFromKey(
    decodeSecret(secretBase32),
    value,
    normalizeDigits(options.digits),
    normalizeAlgorithm(options.algorithm),
  );
}

function counterAt(atMs: number, periodSeconds: number): bigint {
  if (typeof atMs !== "number" || !Number.isFinite(atMs) || atMs < 0) {
    throw new Error("TOTP time must be a non-negative finite epoch-ms number");
  }
  return BigInt(Math.floor(atMs / 1000 / periodSeconds));
}

/** TOTP code (RFC 6238) for `atMs` (epoch milliseconds). */
export function totpCode(
  secretBase32: string,
  atMs: number = Date.now(),
  options: TotpOptions = {},
): string {
  return hotpFromKey(
    decodeSecret(secretBase32),
    counterAt(atMs, normalizePeriod(options.periodSeconds)),
    normalizeDigits(options.digits),
    normalizeAlgorithm(options.algorithm),
  );
}

/**
 * Verifies a user-supplied code and returns the matched time-step
 * counter, or null. Persist that counter and reject any later code
 * whose counter is <= it, to prevent replay within the window.
 *
 * Fail-closed and constant-time: malformed secret/code/time/options
 * return null (never throw), every candidate in the window is
 * compared with timingSafeEqual, and there is no early exit on a
 * match, so timing reveals neither which step matched nor how many
 * leading digits were correct.
 */
export function verifyTotpCounter(
  secretBase32: string,
  code: string,
  atMs: number = Date.now(),
  options: VerifyTotpOptions = {},
): number | null {
  try {
    const digits = normalizeDigits(options.digits);
    const algorithm = normalizeAlgorithm(options.algorithm);
    const period = normalizePeriod(options.periodSeconds);
    const window = options.window ?? 1;
    if (!Number.isInteger(window) || window < 0 || window > 10) {
      return null;
    }
    if (typeof code !== "string") return null;
    const candidate = code.replace(/\s+/g, "");
    if (candidate.length !== digits || !/^\d+$/.test(candidate)) {
      return null;
    }
    const key = decodeSecret(secretBase32);
    const center = counterAt(atMs, period);
    const candidateBytes = Buffer.from(candidate, "ascii");
    let matched: bigint | null = null;
    for (let delta = -window; delta <= window; delta++) {
      const counter = center + BigInt(delta);
      if (counter < 0n) continue;
      const expected = Buffer.from(
        hotpFromKey(key, counter, digits, algorithm),
        "ascii",
      );
      if (timingSafeEqual(expected, candidateBytes)) {
        matched = counter;
      }
    }
    return matched === null ? null : Number(matched);
  } catch {
    return null;
  }
}

/**
 * True when `code` is valid for `secretBase32` at `atMs` within the
 * configured window. Replay-agnostic: see verifyTotpCounter if you
 * need replay protection (you do, for real logins).
 */
export function verifyTotp(
  secretBase32: string,
  code: string,
  atMs: number = Date.now(),
  options: VerifyTotpOptions = {},
): boolean {
  return verifyTotpCounter(secretBase32, code, atMs, options) !== null;
}

/**
 * Builds an otpauth:// provisioning URL for authenticator apps
 * (label "issuer:account", plus issuer/algorithm/digits/period
 * query parameters). The secret is normalized to unpadded uppercase
 * base32; issuer/account are percent-encoded.
 */
export function otpauthUrl(options: OtpauthUrlOptions): string {
  const { issuer, account } = options;
  if (typeof issuer !== "string" || issuer.trim() === "") {
    throw new Error("otpauth issuer must be a non-empty string");
  }
  if (typeof account !== "string" || account.trim() === "") {
    throw new Error("otpauth account must be a non-empty string");
  }
  const secret = base32Encode(decodeSecret(options.secret));
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: normalizeAlgorithm(options.algorithm).toUpperCase(),
    digits: String(normalizeDigits(options.digits)),
    period: String(normalizePeriod(options.period ?? options.periodSeconds)),
  });
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  return `otpauth://totp/${label}?${params.toString()}`;
}

/* ------------------------------------------------------------------ */
/* Recovery codes                                                      */
/* ------------------------------------------------------------------ */

/**
 * Unambiguous alphabet: base32 letters/digits minus I, L, O (easily
 * confused with 1 and 0); 0 and 1 are already absent. 29 symbols,
 * 12 per code => ~58 bits of entropy per code.
 */
export const RECOVERY_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ234567";
const RECOVERY_CODE_LENGTH = 12; // displayed as xxxx-xxxx-xxxx

function randomRecoveryCode(): string {
  // Rejection sampling: 232 = 8 * 29 is the largest multiple of the
  // alphabet size <= 256, so accepted bytes map uniformly.
  const limit = 256 - (256 % RECOVERY_CODE_ALPHABET.length);
  let raw = "";
  while (raw.length < RECOVERY_CODE_LENGTH) {
    for (const byte of randomBytes(RECOVERY_CODE_LENGTH)) {
      if (byte >= limit) continue;
      raw += RECOVERY_CODE_ALPHABET[byte % RECOVERY_CODE_ALPHABET.length];
      if (raw.length === RECOVERY_CODE_LENGTH) break;
    }
  }
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

/**
 * Generates `count` unique recovery codes (default 10), formatted
 * xxxx-xxxx-xxxx. Show them to the user once; store only their
 * hashes (hashRecoveryCode).
 */
export function generateRecoveryCodes(count = 10): string[] {
  if (!Number.isInteger(count) || count < 1 || count > 100) {
    throw new Error("Recovery code count must be an integer between 1 and 100");
  }
  const codes = new Set<string>();
  while (codes.size < count) {
    codes.add(randomRecoveryCode());
  }
  return [...codes];
}

/**
 * Normalizes a recovery code for hashing/comparison: strips dashes
 * and whitespace, uppercases. Throws if the result is not exactly
 * 12 characters from RECOVERY_CODE_ALPHABET.
 */
export function normalizeRecoveryCode(code: string): string {
  if (typeof code !== "string") {
    throw new Error("Recovery code must be a string");
  }
  const normalized = code.replace(/[-\s]+/g, "").toUpperCase();
  const valid = new RegExp(
    `^[${RECOVERY_CODE_ALPHABET}]{${RECOVERY_CODE_LENGTH}}$`,
  );
  if (!valid.test(normalized)) {
    throw new Error("Malformed recovery code");
  }
  return normalized;
}

/**
 * SHA-256 hex of the normalized code. A fast unsalted hash is safe
 * here (and only here) because codes carry ~58 bits of CSPRNG
 * entropy — they are not human-chosen passwords. Throws on a
 * malformed code.
 */
export function hashRecoveryCode(code: string): string {
  return createHash("sha256")
    .update(normalizeRecoveryCode(code), "ascii")
    .digest("hex");
}

/**
 * Constant-time check of a user-supplied recovery code against a
 * stored hashRecoveryCode() value. Malformed code or hash returns
 * false (never throws). On success the caller must consume the
 * code so it cannot be used twice.
 */
export function verifyRecoveryCode(code: string, expectedHashHex: string): boolean {
  let actual: Buffer;
  try {
    actual = Buffer.from(hashRecoveryCode(code), "hex");
  } catch {
    // Still do a same-shape comparison so malformed input does not
    // short-circuit observably faster than a real check.
    actual = Buffer.alloc(32);
    timingSafeEqual(actual, Buffer.alloc(32));
    return false;
  }
  if (
    typeof expectedHashHex !== "string" ||
    !/^[0-9a-fA-F]{64}$/.test(expectedHashHex)
  ) {
    timingSafeEqual(actual, Buffer.alloc(32));
    return false;
  }
  return timingSafeEqual(actual, Buffer.from(expectedHashHex, "hex"));
}
