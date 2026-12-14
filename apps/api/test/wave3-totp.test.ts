import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  base32Decode,
  base32Encode,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  hotpCode,
  normalizeRecoveryCode,
  otpauthUrl,
  RECOVERY_CODE_ALPHABET,
  totpCode,
  verifyRecoveryCode,
  verifyTotp,
  verifyTotpCounter,
} from "../src/totp.ts";

/**
 * Wave 3: TOTP/HOTP (RFC 4226 / RFC 6238), base32 (RFC 4648),
 * otpauth URLs, and recovery codes. Vector tables are copied from
 * the RFC appendices; everything else is behavioral.
 */

const RFC_SECRET_ASCII = "12345678901234567890";
const RFC_SECRET = base32Encode(Buffer.from(RFC_SECRET_ASCII, "ascii"));

test("base32: RFC 4648 section 10 vectors, unpadded output", () => {
  const vectors: Array<[string, string, string]> = [
    // [plaintext, unpadded, padded]
    ["", "", ""],
    ["f", "MY", "MY======"],
    ["fo", "MZXQ", "MZXQ===="],
    ["foo", "MZXW6", "MZXW6==="],
    ["foob", "MZXW6YQ", "MZXW6YQ="],
    ["fooba", "MZXW6YTB", "MZXW6YTB"],
    ["foobar", "MZXW6YTBOI", "MZXW6YTBOI======"],
  ];
  for (const [plain, unpadded, padded] of vectors) {
    assert.equal(base32Encode(Buffer.from(plain, "ascii")), unpadded);
    assert.equal(base32Decode(unpadded).toString("ascii"), plain);
    assert.equal(base32Decode(padded).toString("ascii"), plain);
  }
});

test("base32: decode accepts lowercase and embedded spaces", () => {
  assert.equal(base32Decode("mzxw6ytb").toString("ascii"), "fooba");
  assert.equal(base32Decode("MZ XW6 YTB").toString("ascii"), "fooba");
  assert.equal(base32Decode("  my======  ").toString("ascii"), "f");
  // Round-trip arbitrary binary, every length 0..64.
  for (let len = 0; len <= 64; len++) {
    const data = Buffer.from(Array.from({ length: len }, (_, i) => (i * 37 + len) % 256));
    assert.deepEqual(base32Decode(base32Encode(data)), data);
  }
});

test("base32: malformed input throws", () => {
  for (const bad of [
    "M", // impossible length (1 mod 8)
    "MZX", // impossible length (3 mod 8)
    "MZXW6Y", // impossible length (6 mod 8)
    "MZXW6YT!", // character outside A-Z2-7
    "MZXW6YT1", // '1' is not in the alphabet
    "MZXW6YT0", // '0' is not in the alphabet
    "MY=====", // wrong padding count
    "MY=======", // wrong padding count
    "MZXW6YTB=", // padding where none is required
    "MY==MY==", // padding in the middle
    "MZ", // non-zero trailing bits (canonical form is "MY")
    "MZXW6YTBOJ", // non-zero trailing bits
  ]) {
    assert.throws(() => base32Decode(bad), /base32/i, bad);
  }
  assert.throws(() => base32Decode(42 as any), /base32/i);
});

test("hotp: RFC 4226 Appendix D vectors", () => {
  const expected = [
    "755224", "287082", "359152", "969429", "338314",
    "254676", "287922", "162583", "399871", "520489",
  ];
  expected.forEach((code, counter) => {
    assert.equal(hotpCode(RFC_SECRET, counter), code, `counter ${counter}`);
    // Secret given lowercase / spaced / padded decodes identically.
    assert.equal(hotpCode(RFC_SECRET.toLowerCase(), counter), code);
  });
  assert.equal(hotpCode(RFC_SECRET, 0n), "755224");
  assert.equal(hotpCode(RFC_SECRET, 0, { digits: 8 }), "84755224");
  assert.throws(() => hotpCode(RFC_SECRET, -1));
  assert.throws(() => hotpCode(RFC_SECRET, 1.5));
  assert.throws(() => hotpCode("", 0));
  assert.throws(() => hotpCode("not!base32", 0));
  assert.throws(() => hotpCode(RFC_SECRET, 0, { digits: 5 }));
  assert.throws(() => hotpCode(RFC_SECRET, 0, { algorithm: "md5" as any }));
});

test("totp: RFC 6238 Appendix B vectors (SHA1/256/512, 8 digits)", () => {
  const seeds = {
    sha1: base32Encode(Buffer.from("12345678901234567890", "ascii")),
    sha256: base32Encode(Buffer.from("12345678901234567890123456789012", "ascii")),
    sha512: base32Encode(
      Buffer.from(
        "1234567890123456789012345678901234567890123456789012345678901234",
        "ascii",
      ),
    ),
  } as const;
  // [time seconds, SHA1, SHA256, SHA512]
  const vectors: Array<[number, string, string, string]> = [
    [59, "94287082", "46119246", "90693936"],
    [1111111109, "07081804", "68084774", "25091201"],
    [1111111111, "14050471", "67062674", "99943326"],
    [1234567890, "89005924", "91819424", "93441116"],
    [2000000000, "69279037", "90698825", "38618901"],
    [20000000000, "65353130", "77737706", "47863826"],
  ];
  for (const [seconds, sha1, sha256, sha512] of vectors) {
    const atMs = seconds * 1000;
    assert.equal(totpCode(seeds.sha1, atMs, { digits: 8, algorithm: "sha1" }), sha1);
    assert.equal(totpCode(seeds.sha256, atMs, { digits: 8, algorithm: "sha256" }), sha256);
    assert.equal(totpCode(seeds.sha512, atMs, { digits: 8, algorithm: "sha512" }), sha512);
  }
  // Defaults: 6 digits, 30s period, SHA1 -> truncation of the 8-digit code.
  assert.equal(totpCode(seeds.sha1, 59_000), "287082");
  assert.throws(() => totpCode(seeds.sha1, -1));
  assert.throws(() => totpCode(seeds.sha1, Number.NaN));
  assert.throws(() => totpCode(seeds.sha1, 0, { periodSeconds: 0 }));
});

test("generateTotpSecret: 20 random bytes as 32 base32 chars by default", () => {
  const a = generateTotpSecret();
  const b = generateTotpSecret();
  assert.match(a, /^[A-Z2-7]{32}$/);
  assert.equal(base32Decode(a).length, 20);
  assert.notEqual(a, b);
  assert.equal(base32Decode(generateTotpSecret(16)).length, 16);
  assert.throws(() => generateTotpSecret(0));
  assert.throws(() => generateTotpSecret(2.5));
});

test("verifyTotp: window accepts neighbours, rejects outside it", () => {
  const atMs = 1_700_000_000_000; // fixed instant, mid-step
  const stepMs = 30_000;
  const current = totpCode(RFC_SECRET, atMs);
  const previous = totpCode(RFC_SECRET, atMs - stepMs);
  const next = totpCode(RFC_SECRET, atMs + stepMs);
  const twoBack = totpCode(RFC_SECRET, atMs - 2 * stepMs);

  assert.equal(verifyTotp(RFC_SECRET, current, atMs), true);
  assert.equal(verifyTotp(RFC_SECRET, previous, atMs), true); // window = 1
  assert.equal(verifyTotp(RFC_SECRET, next, atMs), true);
  assert.equal(verifyTotp(RFC_SECRET, twoBack, atMs), false);
  assert.equal(verifyTotp(RFC_SECRET, previous, atMs, { window: 0 }), false);
  assert.equal(verifyTotp(RFC_SECRET, twoBack, atMs, { window: 2 }), true);
  // Whitespace-grouped entry is tolerated.
  assert.equal(verifyTotp(RFC_SECRET, `${current.slice(0, 3)} ${current.slice(3)}`, atMs), true);
  // Wrong code (flip a digit; if that collides with a neighbour, flip again).
  let wrong = current.slice(0, 5) + String((Number(current[5]) + 1) % 10);
  if ([previous, next].includes(wrong)) {
    wrong = current.slice(0, 5) + String((Number(current[5]) + 2) % 10);
  }
  assert.equal(verifyTotp(RFC_SECRET, wrong, atMs), false);
  // Different digits/algorithm/period settings must match generation.
  const code8 = totpCode(RFC_SECRET, atMs, { digits: 8, algorithm: "sha256" });
  assert.equal(verifyTotp(RFC_SECRET, code8, atMs, { digits: 8, algorithm: "sha256" }), true);
  assert.equal(verifyTotp(RFC_SECRET, code8, atMs), false);
});

test("verifyTotpCounter: matched counter enables caller replay protection", () => {
  const atMs = 1_700_000_000_000;
  const counter = Math.floor(atMs / 1000 / 30);
  assert.equal(verifyTotpCounter(RFC_SECRET, totpCode(RFC_SECRET, atMs), atMs), counter);
  assert.equal(
    verifyTotpCounter(RFC_SECRET, totpCode(RFC_SECRET, atMs - 30_000), atMs),
    counter - 1,
  );
  assert.equal(verifyTotpCounter(RFC_SECRET, "000000", atMs) === counter, false);
  // Replay-agnostic by design: same code verifies twice; the caller
  // rejects the second use by comparing counters.
  const code = totpCode(RFC_SECRET, atMs);
  assert.equal(verifyTotp(RFC_SECRET, code, atMs), true);
  assert.equal(verifyTotp(RFC_SECRET, code, atMs), true);
});

test("verifyTotp: malformed inputs fail closed, never throw", () => {
  const atMs = 1_700_000_000_000;
  const current = totpCode(RFC_SECRET, atMs);
  for (const badCode of ["", "12345", "1234567", "abcdef", "12-456", "      ", null, undefined, 123456]) {
    assert.equal(verifyTotp(RFC_SECRET, badCode as any, atMs), false, String(badCode));
  }
  for (const badSecret of ["", "!!!", "M", null, undefined]) {
    assert.equal(verifyTotp(badSecret as any, current, atMs), false, String(badSecret));
  }
  assert.equal(verifyTotp(RFC_SECRET, current, Number.NaN), false);
  assert.equal(verifyTotp(RFC_SECRET, current, -1000), false);
  assert.equal(verifyTotp(RFC_SECRET, current, atMs, { window: -1 }), false);
  assert.equal(verifyTotp(RFC_SECRET, current, atMs, { window: 1.5 }), false);
  assert.equal(verifyTotp(RFC_SECRET, current, atMs, { digits: 4 }), false);
  // At the epoch, window reaching before counter 0 must not crash.
  assert.equal(verifyTotp(RFC_SECRET, totpCode(RFC_SECRET, 0), 0), true);
});

test("otpauthUrl: label, parameters, encoding, secret normalization", () => {
  const url = otpauthUrl({
    issuer: "Rikz Logistics",
    account: "user@example.com",
    secret: RFC_SECRET.toLowerCase(),
  });
  assert.equal(
    url,
    `otpauth://totp/Rikz%20Logistics:user%40example.com` +
      `?secret=${RFC_SECRET}&issuer=Rikz+Logistics&algorithm=SHA1&digits=6&period=30`,
  );
  const custom = new URL(
    otpauthUrl({
      issuer: "Issuer:Co",
      account: "a/b",
      secret: RFC_SECRET,
      digits: 8,
      period: 60,
      algorithm: "sha256",
    }),
  );
  assert.equal(custom.protocol, "otpauth:");
  assert.equal(custom.pathname, "/Issuer%3ACo:a%2Fb");
  assert.equal(custom.searchParams.get("algorithm"), "SHA256");
  assert.equal(custom.searchParams.get("digits"), "8");
  assert.equal(custom.searchParams.get("period"), "60");
  // periodSeconds alias works too.
  assert.match(
    otpauthUrl({ issuer: "I", account: "a", secret: RFC_SECRET, periodSeconds: 15 }),
    /period=15$/,
  );
  assert.throws(() => otpauthUrl({ issuer: "", account: "a", secret: RFC_SECRET }));
  assert.throws(() => otpauthUrl({ issuer: "I", account: " ", secret: RFC_SECRET }));
  assert.throws(() => otpauthUrl({ issuer: "I", account: "a", secret: "!!!" }));
});

test("recovery codes: format, alphabet, uniqueness, count", () => {
  const codes = generateRecoveryCodes();
  assert.equal(codes.length, 10);
  assert.equal(new Set(codes).size, 10);
  const pattern = new RegExp(
    `^[${RECOVERY_CODE_ALPHABET}]{4}-[${RECOVERY_CODE_ALPHABET}]{4}-[${RECOVERY_CODE_ALPHABET}]{4}$`,
  );
  for (const code of codes) {
    assert.match(code, pattern);
    assert.doesNotMatch(code, /[ILO01]/); // no ambiguous characters
  }
  assert.equal(generateRecoveryCodes(1).length, 1);
  assert.equal(new Set(generateRecoveryCodes(50)).size, 50);
  assert.throws(() => generateRecoveryCodes(0));
  assert.throws(() => generateRecoveryCodes(101));
  assert.throws(() => generateRecoveryCodes(1.5));
});

test("recovery codes: hash is sha256 of normalized code; verify is lenient on format", () => {
  const [code] = generateRecoveryCodes(1);
  const normalized = normalizeRecoveryCode(code);
  assert.equal(normalized.length, 12);
  assert.equal(
    hashRecoveryCode(code),
    createHash("sha256").update(normalized, "ascii").digest("hex"),
  );
  const hash = hashRecoveryCode(code);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(verifyRecoveryCode(code, hash), true);
  // Case, dashes, and spaces do not matter.
  assert.equal(verifyRecoveryCode(code.toLowerCase(), hash), true);
  assert.equal(verifyRecoveryCode(normalized, hash), true);
  assert.equal(verifyRecoveryCode(normalized.split("").join(" "), hash), true);
  assert.equal(verifyRecoveryCode(code, hash.toUpperCase()), true);
  // A different code does not verify.
  const [other] = generateRecoveryCodes(1);
  if (other !== code) assert.equal(verifyRecoveryCode(other, hash), false);
});

test("recovery codes: malformed inputs", () => {
  const [code] = generateRecoveryCodes(1);
  const hash = hashRecoveryCode(code);
  for (const bad of ["", "abcd-efgh", "abcd-efgh-ijkl-mnop", "!!!!-!!!!-!!!!", "OOOO-OOOO-OOOO", null, 42]) {
    assert.throws(() => hashRecoveryCode(bad as any), /recovery/i, String(bad));
    assert.equal(verifyRecoveryCode(bad as any, hash), false, String(bad));
  }
  for (const badHash of ["", "xyz", hash.slice(1), hash + "0", null, undefined]) {
    assert.equal(verifyRecoveryCode(code, badHash as any), false, String(badHash));
  }
});
