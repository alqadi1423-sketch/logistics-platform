/**
 * Embedded live-map configuration helpers.
 *
 * The map is OFF by default: no tile URL is bundled and no tile
 * server is contacted until the operator configures MAP_TILE_URL
 * (see docs/MAPS.md). Tiles are loaded by the browser directly
 * from the operator's chosen tile provider — the server never
 * proxies, caches, scrapes, or bulk-downloads tiles. In
 * particular the public OpenStreetMap tile servers
 * (tile.openstreetmap.org) must NOT be pointed at a production
 * deployment: their tile usage policy forbids heavy/production
 * use of the donated servers; use a tile host whose terms allow
 * the deployment's traffic, and always show its attribution.
 */

export interface MapConfig {
  /** Slippy-map tile template with {z}/{x}/{y} (optional {s}). */
  tileUrl: string | null;
  /** Attribution text/link label required by the tile provider. */
  attribution: string | null;
  maxZoom: number;
  refreshSeconds: number;
}

export const MAP_OFF: MapConfig = {
  tileUrl: null,
  attribution: null,
  maxZoom: 18,
  refreshSeconds: 30,
};

/**
 * Validates a tile URL template. Returns a problem string, or
 * null when valid. https only (http only outside production, for
 * a local tile server in development); no embedded credentials —
 * a tile URL is shipped to browsers, so it can never hold a
 * secret; provider keys in the query string must be
 * referrer-restricted public keys.
 */
export function tileUrlProblem(
  raw: string,
  production: boolean,
): string | null {
  if (/\s/.test(raw)) return "MAP_TILE_URL must not contain whitespace";
  for (const placeholder of ["{z}", "{x}", "{y}"]) {
    if (!raw.includes(placeholder)) {
      return `MAP_TILE_URL must contain ${placeholder} (slippy-map template, e.g. https://tiles.example.com/{z}/{x}/{y}.png)`;
    }
  }
  let url: URL;
  try {
    // {s} is a subdomain placeholder, not a valid host character.
    url = new URL(raw.replaceAll("{s}", "a"));
  } catch {
    return "MAP_TILE_URL must be a valid URL template";
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && !production)) {
    return "MAP_TILE_URL must be https:// (http:// only outside production)";
  }
  if (url.username || url.password) {
    return "MAP_TILE_URL must not contain credentials (it is sent to browsers)";
  }
  return null;
}

/**
 * The single extra CSP img-src source for the configured tile
 * host, or null when the map is off (CSP then stays 'self' data:
 * exactly as before). A {s} subdomain placeholder widens to the
 * provider's subdomain wildcard and nothing else.
 */
export function tileCspSource(tileUrl: string | null): string | null {
  if (!tileUrl) return null;
  let url: URL;
  try {
    url = new URL(tileUrl.replaceAll("{s}", "a"));
  } catch {
    return null;
  }
  const host = tileUrl.includes("{s}.")
    ? `*.${url.hostname.replace(/^a\./, "")}`
    : url.hostname;
  const port = url.port ? `:${url.port}` : "";
  return `${url.protocol}//${host}${port}`;
}

/** Public map settings shipped to merchant/tracking pages. */
export function publicMapConfig(config: MapConfig): {
  enabled: boolean;
  tileUrl: string | null;
  attribution: string | null;
  maxZoom: number;
  refreshSeconds: number;
} {
  return {
    enabled: config.tileUrl !== null,
    tileUrl: config.tileUrl,
    attribution: config.attribution,
    maxZoom: config.maxZoom,
    refreshSeconds: config.refreshSeconds,
  };
}
