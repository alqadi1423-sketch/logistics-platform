/**
 * Geographic helpers (Phase D). Coordinates are WGS84 decimal degrees.
 * No maps provider is involved here: distance is a straight-line
 * haversine estimate, and navigation links are plain URLs the
 * driver's phone opens in whatever maps app it has. See docs/MAPS.md
 * for the provider decision that is still the owner's.
 */

export interface GeoPoint {
  lat: number;
  lng: number;
}

export function isValidGeoPoint(value: unknown): value is GeoPoint {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const { lat, lng } = value as Record<string, unknown>;
  return (
    typeof lat === "number" &&
    Number.isFinite(lat) &&
    lat >= -90 &&
    lat <= 90 &&
    typeof lng === "number" &&
    Number.isFinite(lng) &&
    lng >= -180 &&
    lng <= 180
  );
}

const EARTH_RADIUS_METERS = 6_371_000;

/** Straight-line distance estimate in meters (not road distance). */
export function haversineMeters(a: GeoPoint, b: GeoPoint): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * EARTH_RADIUS_METERS * Math.asin(Math.sqrt(h)));
}

/**
 * Provider-free navigation link: coordinates when known, otherwise a
 * text-address search. Opens the phone's default maps app; no API
 * key, no per-request cost. The address text is URL-encoded.
 */
export function navigationUrl(
  point: GeoPoint | null | undefined,
  address: string,
): string {
  if (point && isValidGeoPoint(point)) {
    return `https://www.google.com/maps/dir/?api=1&destination=${point.lat},${point.lng}`;
  }
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(address)}`;
}
