/**
 * Distance-matrix provider abstraction (Wave 8, learning pattern 6:
 * separate the distance matrix from the solver from assignment).
 *
 * The route sequencer (operations.ts) consumes a matrix; where the
 * matrix comes from is interchangeable:
 * - HaversineDistanceProvider: straight-line estimate, the default.
 *   No provider, no key, no network — behavior is exactly what the
 *   platform shipped before this abstraction existed.
 * - HttpMatrixDistanceProvider: OSRM `table` / GraphHopper matrix
 *   style HTTP APIs. DISABLED by default: without a configured
 *   baseUrl every call throws a clear configuration error. There is
 *   no silent fallback to haversine unless the caller explicitly
 *   configures `fallback` — a road-distance suggestion must never
 *   quietly become a straight-line one (or vice versa).
 *
 * No maps/routing provider has been chosen by the owner; this module
 * only makes that future decision a configuration change. Learning
 * only: the request/response shapes are the public API contracts of
 * those table services, re-implemented here, no copied code.
 */

import { DomainError, ValidationError } from "./errors.ts";
import { haversineMeters, isValidGeoPoint, type GeoPoint } from "./geo.ts";

/** Square matrix over the input points, in input order. */
export interface DistanceMatrix {
  /** distancesMeters[i][j] = travel distance from point i to point j. */
  distancesMeters: number[][];
  /**
   * durationsSeconds[i][j] = travel time i -> j, null where the
   * provider does not know. Absent entirely when the provider has
   * no duration concept (haversine).
   */
  durationsSeconds?: (number | null)[][];
  /** Provider identifier that produced this matrix, e.g. "haversine". */
  provider: string;
}

export interface DistanceProvider {
  /** Stable identifier echoed on every matrix, e.g. "haversine". */
  readonly provider: string;
  matrix(points: readonly GeoPoint[]): Promise<DistanceMatrix>;
}

/** Upper bound on matrix size (route suggestions cap at 500 stops). */
export const MAX_MATRIX_POINTS = 1000;

export function validateMatrixPoints(
  points: readonly GeoPoint[],
): GeoPoint[] {
  if (!Array.isArray(points) || points.length === 0) {
    throw new ValidationError("matrix points must be a non-empty array");
  }
  if (points.length > MAX_MATRIX_POINTS) {
    throw new ValidationError(
      `matrix points must contain at most ${MAX_MATRIX_POINTS} points`,
    );
  }
  for (const point of points) {
    if (!isValidGeoPoint(point)) {
      throw new ValidationError(
        "matrix points must be valid {lat, lng} coordinates",
      );
    }
  }
  return points.map((point) => ({ lat: point.lat, lng: point.lng }));
}

/**
 * Validates an untrusted matrix (HTTP response or a custom provider)
 * against the point count. Distances must be finite, non-negative
 * numbers — an unreachable pair (null/Infinity in some table APIs)
 * is a provider error here, never silently treated as zero or as a
 * straight-line estimate.
 */
export function validateDistanceMatrix(
  value: unknown,
  pointCount: number,
  provider: string,
): DistanceMatrix {
  const fail = (why: string): never => {
    throw new DistanceProviderError(
      `Distance provider ${provider} returned an invalid matrix: ${why}`,
    );
  };
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail("response is not an object");
  }
  const record = value as Record<string, unknown>;
  const distances = record.distancesMeters;
  if (!Array.isArray(distances) || distances.length !== pointCount) {
    fail(`distancesMeters must have ${pointCount} rows`);
  }
  const distancesMeters = (distances as unknown[]).map((row, i) => {
    if (!Array.isArray(row) || row.length !== pointCount) {
      fail(`distancesMeters[${i}] must have ${pointCount} entries`);
    }
    return (row as unknown[]).map((cell, j) => {
      if (typeof cell !== "number" || !Number.isFinite(cell) || cell < 0) {
        fail(
          `distancesMeters[${i}][${j}] is not a finite non-negative ` +
            "number (unreachable pairs are not silently estimated)",
        );
      }
      return Math.round(cell as number);
    });
  });
  let durationsSeconds: (number | null)[][] | undefined;
  if (record.durationsSeconds !== undefined) {
    const durations = record.durationsSeconds;
    if (!Array.isArray(durations) || durations.length !== pointCount) {
      fail(`durationsSeconds must have ${pointCount} rows`);
    }
    durationsSeconds = (durations as unknown[]).map((row, i) => {
      if (!Array.isArray(row) || row.length !== pointCount) {
        fail(`durationsSeconds[${i}] must have ${pointCount} entries`);
      }
      return (row as unknown[]).map((cell, j) => {
        if (cell === null) return null;
        if (typeof cell !== "number" || !Number.isFinite(cell) || cell < 0) {
          fail(`durationsSeconds[${i}][${j}] is not null or a finite ` +
            "non-negative number");
        }
        return Math.round(cell as number);
      });
    });
  }
  return { distancesMeters, durationsSeconds, provider };
}

/** Straight-line haversine matrix. The default provider. */
export class HaversineDistanceProvider implements DistanceProvider {
  readonly provider = "haversine";

  async matrix(points: readonly GeoPoint[]): Promise<DistanceMatrix> {
    const valid = validateMatrixPoints(points);
    return {
      provider: this.provider,
      distancesMeters: valid.map((from) =>
        valid.map((to) => haversineMeters(from, to)),
      ),
    };
  }
}

export class DistanceProviderConfigError extends DomainError {
  constructor(message: string) {
    super("DISTANCE_PROVIDER_NOT_CONFIGURED", message);
    this.name = "DistanceProviderConfigError";
  }
}

export class DistanceProviderError extends DomainError {
  constructor(message: string) {
    super("DISTANCE_PROVIDER_ERROR", message);
    this.name = "DistanceProviderError";
  }
}

export type HttpMatrixStyle = "osrm" | "graphhopper";

/** Minimal fetch surface, injectable for contract tests. */
export type DistanceFetch = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface HttpMatrixDistanceProviderConfig {
  /**
   * Base URL of the table service, e.g. "https://router.example.com".
   * Absent/null = provider disabled (the default): matrix() throws
   * DistanceProviderConfigError instead of guessing.
   */
  baseUrl?: string | null;
  /** Wire style; default "osrm". */
  style?: HttpMatrixStyle;
  /** Optional API key, sent as the style's query parameter. */
  apiKey?: string | null;
  /** Injectable fetch (tests); default is the global fetch. */
  fetch?: DistanceFetch;
  /**
   * Explicit fallback used ONLY when configured here: on any
   * provider failure the fallback's matrix is returned (its own
   * provider name stays on the result, so the substitution is
   * visible, never silent).
   */
  fallback?: DistanceProvider | null;
  /** Per-request timeout; default 10000ms. */
  timeoutMs?: number;
}

/**
 * HTTP table/matrix provider for OSRM-style and GraphHopper-style
 * services. Response shapes are validated cell by cell; anything
 * unexpected is a DistanceProviderError, not a guessed matrix.
 */
export class HttpMatrixDistanceProvider implements DistanceProvider {
  readonly provider: string;
  private readonly baseUrl: string | null;
  private readonly style: HttpMatrixStyle;
  private readonly apiKey: string | null;
  private readonly fetchFn: DistanceFetch;
  private readonly fallback: DistanceProvider | null;
  private readonly timeoutMs: number;

  constructor(config: HttpMatrixDistanceProviderConfig = {}) {
    this.style = config.style ?? "osrm";
    if (this.style !== "osrm" && this.style !== "graphhopper") {
      throw new DistanceProviderConfigError(
        `Unknown distance matrix style: ${String(config.style)} ` +
          '(expected "osrm" or "graphhopper")',
      );
    }
    this.provider = this.style;
    const baseUrl = config.baseUrl?.trim() || null;
    if (baseUrl !== null) {
      let parsed: URL;
      try {
        parsed = new URL(baseUrl);
      } catch {
        throw new DistanceProviderConfigError(
          "Distance provider baseUrl is not a valid URL",
        );
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new DistanceProviderConfigError(
          "Distance provider baseUrl must use http or https",
        );
      }
    }
    this.baseUrl = baseUrl ? baseUrl.replace(/\/+$/, "") : null;
    this.apiKey = config.apiKey?.trim() || null;
    this.fetchFn =
      config.fetch ??
      ((url, init) => globalThis.fetch(url, init) as ReturnType<DistanceFetch>);
    this.fallback = config.fallback ?? null;
    this.timeoutMs =
      config.timeoutMs !== undefined &&
      Number.isInteger(config.timeoutMs) &&
      config.timeoutMs > 0
        ? config.timeoutMs
        : 10_000;
  }

  /** Wire style only — never the base URL or API key. */
  get matrixStyle(): HttpMatrixStyle {
    return this.style;
  }

  /** True only when a baseUrl was configured. */
  get configured(): boolean {
    return this.baseUrl !== null;
  }

  async matrix(points: readonly GeoPoint[]): Promise<DistanceMatrix> {
    const valid = validateMatrixPoints(points);
    if (this.baseUrl === null) {
      throw new DistanceProviderConfigError(
        `Distance provider (${this.style}) is not configured: set a ` +
          "baseUrl for the routing table service, or use the default " +
          "haversine provider. No silent fallback is applied.",
      );
    }
    try {
      const body =
        this.style === "osrm"
          ? await this.osrmTable(valid)
          : await this.graphHopperMatrix(valid);
      return validateDistanceMatrix(body, valid.length, this.provider);
    } catch (error) {
      if (this.fallback) {
        // Explicitly configured fallback; the returned matrix keeps
        // the fallback's provider name so callers can see it.
        return this.fallback.matrix(valid);
      }
      throw error;
    }
  }

  private async requestJson(
    url: string,
    init: { method?: string; body?: string },
  ): Promise<unknown> {
    let response: Awaited<ReturnType<DistanceFetch>>;
    try {
      response = await this.fetchFn(url, {
        method: init.method ?? "GET",
        headers: { accept: "application/json", ...(init.body
          ? { "content-type": "application/json" }
          : {}) },
        body: init.body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      // Never include the URL: it may carry the API key.
      throw new DistanceProviderError(
        `Distance provider ${this.style} request failed: ` +
          (error instanceof Error ? error.message : String(error)),
      );
    }
    if (!response.ok) {
      throw new DistanceProviderError(
        `Distance provider ${this.style} responded with HTTP ` +
          `${response.status}`,
      );
    }
    try {
      return await response.json();
    } catch {
      throw new DistanceProviderError(
        `Distance provider ${this.style} returned non-JSON response`,
      );
    }
  }

  /** OSRM table: GET /table/v1/driving/{lng,lat;...}?annotations=... */
  private async osrmTable(
    points: GeoPoint[],
  ): Promise<{ distancesMeters: unknown; durationsSeconds: unknown }> {
    const coordinates = points
      .map((point) => `${point.lng},${point.lat}`)
      .join(";");
    const params = new URLSearchParams({
      annotations: "distance,duration",
    });
    if (this.apiKey) params.set("api_key", this.apiKey);
    const payload = await this.requestJson(
      `${this.baseUrl}/table/v1/driving/${coordinates}?${params}`,
      {},
    );
    const record = (payload ?? {}) as Record<string, unknown>;
    if (record.code !== undefined && record.code !== "Ok") {
      throw new DistanceProviderError(
        `Distance provider osrm returned code ${String(record.code)}` +
          (typeof record.message === "string"
            ? `: ${record.message}`
            : ""),
      );
    }
    return {
      distancesMeters: record.distances,
      durationsSeconds: record.durations,
    };
  }

  /** GraphHopper matrix: POST /matrix, times are milliseconds. */
  private async graphHopperMatrix(
    points: GeoPoint[],
  ): Promise<{ distancesMeters: unknown; durationsSeconds: unknown }> {
    const params = new URLSearchParams();
    if (this.apiKey) params.set("key", this.apiKey);
    const query = params.toString();
    const payload = await this.requestJson(
      `${this.baseUrl}/matrix${query ? `?${query}` : ""}`,
      {
        method: "POST",
        body: JSON.stringify({
          points: points.map((point) => [point.lng, point.lat]),
          out_arrays: ["distances", "times"],
          vehicle: "car",
        }),
      },
    );
    const record = (payload ?? {}) as Record<string, unknown>;
    const times = record.times;
    const durationsSeconds = Array.isArray(times)
      ? times.map((row) =>
          Array.isArray(row)
            ? row.map((cell) =>
                typeof cell === "number" ? cell / 1000 : cell,
              )
            : row,
        )
      : times;
    return { distancesMeters: record.distances, durationsSeconds };
  }
}
