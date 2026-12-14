import { ValidationError } from "./errors.ts";

/**
 * Cursor pagination (Wave 2, G-23). Pages are ordered by
 * (createdAt, id) ascending — a total order even when many rows
 * share a timestamp — and the opaque cursor encodes the last
 * returned (createdAt, id) pair, so inserts before the cursor can
 * never shift a page. Limits are clamped to [1, MAX_PAGE_LIMIT];
 * a missing/invalid limit falls back to DEFAULT_PAGE_LIMIT.
 */
export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 100;

export interface PageOptions {
  cursor?: string | null;
  limit?: number;
}

export interface Page<T> {
  items: T[];
  /** Pass back as `cursor` for the next page; null when exhausted. */
  nextCursor: string | null;
  limit: number;
  /** Total rows matching the (already tenant-scoped) query. */
  total: number;
}

export function clampPageLimit(limit: unknown): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) {
    return DEFAULT_PAGE_LIMIT;
  }
  return Math.min(MAX_PAGE_LIMIT, Math.max(1, Math.floor(limit)));
}

interface CursorKey {
  c: string;
  i: string;
}

export function encodePageCursor(createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ c: createdAt, i: id }), "utf8").toString(
    "base64url",
  );
}

export function decodePageCursor(cursor: string): CursorKey {
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    );
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      typeof parsed.c !== "string" ||
      typeof parsed.i !== "string"
    ) {
      throw new Error("bad cursor");
    }
    return { c: parsed.c, i: parsed.i };
  } catch {
    throw new ValidationError("Invalid pagination cursor");
  }
}

/**
 * Pages `rows` (already tenant-scoped/filtered by the caller).
 * `timeOf` picks the ordering timestamp (createdAt, or `at` for
 * append-only records); `idOf` defaults to row.id.
 */
export function paginateByCursor<T>(
  rows: readonly T[],
  options: PageOptions = {},
  timeOf: (row: T) => string = (row) =>
    (row as { createdAt: string }).createdAt,
  idOf: (row: T) => string = (row) => (row as { id: string }).id,
): Page<T> {
  const limit = clampPageLimit(options.limit);
  const sorted = [...rows].sort((a, b) => {
    const byTime = timeOf(a).localeCompare(timeOf(b));
    return byTime !== 0 ? byTime : idOf(a).localeCompare(idOf(b));
  });
  let start = 0;
  if (options.cursor !== undefined && options.cursor !== null) {
    if (typeof options.cursor !== "string" || options.cursor.length === 0) {
      throw new ValidationError("Invalid pagination cursor");
    }
    const key = decodePageCursor(options.cursor);
    start = sorted.findIndex(
      (row) =>
        timeOf(row) > key.c ||
        (timeOf(row) === key.c && idOf(row) > key.i),
    );
    if (start === -1) start = sorted.length;
  }
  const items = sorted.slice(start, start + limit);
  const hasMore = start + items.length < sorted.length;
  const last = items[items.length - 1];
  return {
    items,
    nextCursor:
      hasMore && last ? encodePageCursor(timeOf(last), idOf(last)) : null,
    limit,
    total: sorted.length,
  };
}
