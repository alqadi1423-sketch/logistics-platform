import { ValidationError } from "./errors.ts";

/**
 * VAT / ZATCA preparation (Wave 3, G-31).
 *
 * Everything here is PREPARATION, not compliance: the VAT rate
 * defaults to 0 and the QR payload follows the commonly documented
 * ZATCA Phase-1 TLV structure (tag 1 seller name, 2 seller VAT
 * number, 3 timestamp, 4 invoice total incl. VAT, 5 VAT amount;
 * each value UTF-8, length one byte, whole payload base64). It has
 * NOT been verified against the official ZATCA specification in
 * this codebase and must not be presented as a compliant e-invoice
 * until owner/legal decision Q-013 closes with accounting review.
 * Amounts are integer minor units; the QR encodes decimal strings
 * with exactly two fraction digits, as the documented format uses.
 */

export interface ZatcaQrInput {
  sellerName: string;
  sellerVatNumber: string;
  /** ISO-8601 timestamp of supply/issue. */
  timestamp: string;
  /** Invoice total including VAT, minor units. */
  totalMinor: number;
  /** VAT amount, minor units. */
  vatMinor: number;
}

/** Minor units -> "123.45" decimal string, exact integer math. */
export function minorToDecimalString(minor: number): string {
  if (!Number.isInteger(minor) || minor < 0) {
    throw new ValidationError(
      "amount must be a non-negative integer (minor units)",
    );
  }
  const whole = Math.floor(minor / 100);
  const fraction = minor % 100;
  return `${whole}.${String(fraction).padStart(2, "0")}`;
}

function tlv(tag: number, value: string): Buffer {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length === 0 || bytes.length > 255) {
    throw new ValidationError(
      `QR field ${tag} must be 1-255 UTF-8 bytes (got ${bytes.length})`,
    );
  }
  return Buffer.concat([Buffer.from([tag, bytes.length]), bytes]);
}

/**
 * Encodes the Phase-1-style QR payload as base64 TLV.
 * Unverified against the official source — see module header.
 */
export function encodeZatcaQrPayload(input: ZatcaQrInput): string {
  if (Number.isNaN(Date.parse(input.timestamp))) {
    throw new ValidationError("timestamp must be a valid ISO-8601 timestamp");
  }
  const payload = Buffer.concat([
    tlv(1, input.sellerName),
    tlv(2, input.sellerVatNumber),
    tlv(3, new Date(input.timestamp).toISOString()),
    tlv(4, minorToDecimalString(input.totalMinor)),
    tlv(5, minorToDecimalString(input.vatMinor)),
  ]);
  return payload.toString("base64");
}

/** Decodes a TLV QR payload back to tag -> UTF-8 value (tests/audit). */
export function decodeZatcaQrPayload(
  payloadBase64: string,
): Record<number, string> {
  const buf = Buffer.from(payloadBase64, "base64");
  const out: Record<number, string> = {};
  let offset = 0;
  while (offset < buf.length) {
    if (offset + 2 > buf.length) {
      throw new ValidationError("Truncated QR TLV header");
    }
    const tag = buf[offset];
    const length = buf[offset + 1];
    offset += 2;
    if (offset + length > buf.length) {
      throw new ValidationError("Truncated QR TLV value");
    }
    out[tag] = buf.subarray(offset, offset + length).toString("utf8");
    offset += length;
  }
  return out;
}

/**
 * VAT amount for a subtotal at a basis-point rate, round-half-up
 * with exact integer arithmetic (BigInt, no floats near money).
 */
export function vatAmountMinor(subtotalMinor: number, vatRateBps: number): number {
  if (
    !Number.isInteger(subtotalMinor) ||
    subtotalMinor < 0 ||
    !Number.isInteger(vatRateBps) ||
    vatRateBps < 0 ||
    vatRateBps > 10_000
  ) {
    throw new ValidationError(
      "subtotalMinor must be a non-negative integer and vatRateBps 0-10000",
    );
  }
  const numerator = BigInt(subtotalMinor) * BigInt(vatRateBps);
  return Number((numerator + 5_000n) / 10_000n);
}

/**
 * Saudi VAT number shape check (preparation only): 15 digits,
 * commonly documented as starting and ending with 3. This is a
 * format sanity check, NOT verification against ZATCA records.
 */
export function isPlausibleSaudiVatNumber(value: unknown): value is string {
  return typeof value === "string" && /^3\d{13}3$/.test(value);
}
