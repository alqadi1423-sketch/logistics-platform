#!/usr/bin/env node
/**
 * Wave 12: encrypt plain:-stored MFA TOTP secrets at rest.
 *
 * Usage:
 *   MFA_SECRET_ENCRYPTION_KEY=<32-byte base64> \
 *     node scripts/migrate-mfa-secrets.mjs [databasePath]
 *
 * databasePath defaults to $DATABASE_PATH or ./data/logistics.db.
 * Idempotent and transactional (AuthStore.encryptPlainMfaSecrets).
 * Prints counts only — never secret values. Take a backup first;
 * losing the key after migration makes MFA secrets unreadable
 * (recovery codes / admin reset remain the fallback).
 */
import { DatabaseSync } from "node:sqlite";
import { AuthStore } from "../apps/api/src/auth.ts";

const key = process.env.MFA_SECRET_ENCRYPTION_KEY?.trim();
if (!key || Buffer.from(key, "base64").length !== 32) {
  console.error(
    "MFA_SECRET_ENCRYPTION_KEY must be set to a 32-byte base64 key",
  );
  process.exit(2);
}
const databasePath =
  process.argv[2] ?? process.env.DATABASE_PATH ?? "./data/logistics.db";
const db = new DatabaseSync(databasePath);
try {
  const auth = new AuthStore(db, { mfaEncryptionKey: key });
  const result = auth.encryptPlainMfaSecrets();
  console.log(
    JSON.stringify({ databasePath, ...result }),
  );
} finally {
  db.close();
}
