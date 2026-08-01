/**
 * Shared, dependency-free polygon geometry for plot drawing & spatial filtering.
 * All functions are pure and operate on {latitude, longitude} rings. Distances
 * use an equirectangular projection around the ring's latitude — accurate to
 * well under 1% at plot / neighbourhood scale (a few km), which is all these
 * features ever cover.
 */

export type LatLng = { latitude: number; longitude: number };

const EARTH_R = 6371000; // metres
const DEG = Math.PI / 180;

/** Local metres-per-degree at a given latitude (equirectangular). */
function metresPerDegree(lat: number): { x: number; y: number } {
  return {
    x: EARTH_R * DEG * Math.cos(lat * DEG), // lon
    y: EARTH_R * DEG, // lat
  };
}

/** Great-circle distance in metres. */
export function haversineM(a: LatLng, b: LatLng): number {
  const dLat = (b.latitude - a.latitude) * DEG;
  const dLon = (b.longitude - a.longitude) * DEG;
  const la1 = a.latitude * DEG;
  const la2 = b.latitude * DEG;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.sin(dLon / 2) ** 2 * Math.cos(la1) * Math.cos(la2);
  return EARTH_R * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}

/** Strip a trailing point equal to the first (an explicitly closed ring). */
function openRing(ring: LatLng[]): LatLng[] {
  if (ring.length >= 2) {
    const a = ring[0];
    const b = ring[ring.length - 1];
    if (
      Math.abs(a.latitude - b.latitude) < 1e-12 &&
      Math.abs(a.longitude - b.longitude) < 1e-12
    ) {
      return ring.slice(0, -1);
    }
  }
  return ring;
}

/** Signed planar area (m²) via the shoelace formula in local metres. */
function signedAreaM2(ring: LatLng[]): number {
  const pts = openRing(ring);
  if (pts.length < 3) return 0;
  const lat0 = pts.reduce((s, p) => s + p.latitude, 0) / pts.length;
  const { x: mx, y: my } = metresPerDegree(lat0);
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    sum += a.longitude * mx * (b.latitude * my) - b.longitude * mx * (a.latitude * my);
  }
  return sum / 2;
}

/** Absolute polygon area in square metres. */
export function polygonAreaM2(ring: LatLng[]): number {
  return Math.abs(signedAreaM2(ring));
}

/** Total edge length (m) of the closed ring. */
export function perimeterM(ring: LatLng[]): number {
  const pts = openRing(ring);
  if (pts.length < 2) return 0;
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    sum += haversineM(pts[i], pts[(i + 1) % pts.length]);
  }
  return sum;
}

/** Length of each side (m), in ring order. */
export function sideLengthsM(ring: LatLng[]): number[] {
  const pts = openRing(ring);
  const out: number[] = [];
  for (let i = 0; i < pts.length; i++) {
    out.push(haversineM(pts[i], pts[(i + 1) % pts.length]));
  }
  return out;
}

/** Arithmetic mean of the vertices. */
export function centroid(ring: LatLng[]): LatLng {
  const pts = openRing(ring);
  const n = pts.length || 1;
  let la = 0;
  let lo = 0;
  for (const p of pts) {
    la += p.latitude;
    lo += p.longitude;
  }
  return { latitude: la / n, longitude: lo / n };
}

/** Ray-casting point-in-polygon test (ring may be open or closed). */
export function pointInPolygon(pt: LatLng, ring: LatLng[]): boolean {
  const pts = openRing(ring);
  if (pts.length < 3) return false;
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const yi = pts[i].latitude;
    const xi = pts[i].longitude;
    const yj = pts[j].latitude;
    const xj = pts[j].longitude;
    const intersect =
      yi > pt.latitude !== yj > pt.latitude &&
      pt.longitude < ((xj - xi) * (pt.latitude - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function onSegment(p: LatLng, q: LatLng, r: LatLng): boolean {
  return (
    Math.min(p.longitude, r.longitude) <= q.longitude &&
    q.longitude <= Math.max(p.longitude, r.longitude) &&
    Math.min(p.latitude, r.latitude) <= q.latitude &&
    q.latitude <= Math.max(p.latitude, r.latitude)
  );
}
function orient(a: LatLng, b: LatLng, c: LatLng): number {
  const v =
    (b.latitude - a.latitude) * (c.longitude - a.longitude) -
    (b.longitude - a.longitude) * (c.latitude - a.latitude);
  if (Math.abs(v) < 1e-14) return 0;
  return v > 0 ? 1 : 2;
}
/** True if segments p1p2 and p3p4 properly intersect. */
export function segmentsIntersect(
  p1: LatLng,
  p2: LatLng,
  p3: LatLng,
  p4: LatLng,
): boolean {
  const o1 = orient(p1, p2, p3);
  const o2 = orient(p1, p2, p4);
  const o3 = orient(p3, p4, p1);
  const o4 = orient(p3, p4, p2);
  if (o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && onSegment(p1, p3, p2)) return true;
  if (o2 === 0 && onSegment(p1, p4, p2)) return true;
  if (o3 === 0 && onSegment(p3, p1, p4)) return true;
  if (o4 === 0 && onSegment(p3, p2, p4)) return true;
  return false;
}

/** True if any two non-adjacent edges of the ring cross (a "bowtie"). */
export function isSelfIntersecting(ring: LatLng[]): boolean {
  const pts = openRing(ring);
  const n = pts.length;
  if (n < 4) return false;
  for (let i = 0; i < n; i++) {
    const a1 = pts[i];
    const a2 = pts[(i + 1) % n];
    for (let j = i + 1; j < n; j++) {
      // Skip shared-vertex (adjacent) edges.
      if (i === j) continue;
      if ((i + 1) % n === j || (j + 1) % n === i) continue;
      const b1 = pts[j];
      const b2 = pts[(j + 1) % n];
      if (segmentsIntersect(a1, a2, b1, b2)) return true;
    }
  }
  return false;
}

/**
 * Order scattered points into a simple (non-self-intersecting) polygon by
 * sorting them counter-clockwise around their centroid. Guarantees a valid
 * convex-ordered ring no matter what order the user tapped the corners in —
 * so a 4-corner plot can never come out as a bowtie.
 */
export function orderRingByAngle(points: LatLng[]): LatLng[] {
  if (points.length < 3) return points.slice();
  const c = centroid(points);
  const { x: mx, y: my } = metresPerDegree(c.latitude);
  return points
    .map((p) => ({
      p,
      a: Math.atan2((p.latitude - c.latitude) * my, (p.longitude - c.longitude) * mx),
    }))
    .sort((u, v) => u.a - v.a)
    .map((e) => e.p);
}

/** Douglas–Peucker path simplification with a metre tolerance. */
export function simplifyPath(path: LatLng[], toleranceM = 6): LatLng[] {
  if (path.length <= 2) return path.slice();
  const lat0 = path[0].latitude;
  const { x: mx, y: my } = metresPerDegree(lat0);
  const toXY = (p: LatLng) => ({ x: p.longitude * mx, y: p.latitude * my });

  const dp = (pts: LatLng[], first: number, last: number, out: boolean[]) => {
    let maxDist = 0;
    let idx = -1;
    const A = toXY(pts[first]);
    const B = toXY(pts[last]);
    const dx = B.x - A.x;
    const dy = B.y - A.y;
    const len2 = dx * dx + dy * dy;
    for (let i = first + 1; i < last; i++) {
      const P = toXY(pts[i]);
      let dist: number;
      if (len2 === 0) {
        dist = Math.hypot(P.x - A.x, P.y - A.y);
      } else {
        const t = ((P.x - A.x) * dx + (P.y - A.y) * dy) / len2;
        const projX = A.x + t * dx;
        const projY = A.y + t * dy;
        dist = Math.hypot(P.x - projX, P.y - projY);
      }
      if (dist > maxDist) {
        maxDist = dist;
        idx = i;
      }
    }
    if (maxDist > toleranceM && idx !== -1) {
      dp(pts, first, idx, out);
      dp(pts, idx, last, out);
    } else {
      out[first] = true;
      out[last] = true;
    }
  };

  const keep: boolean[] = new Array(path.length).fill(false);
  dp(path, 0, path.length - 1, keep);
  return path.filter((_, i) => keep[i]);
}

export type PolygonValidation = {
  valid: boolean;
  reason?: "too_few_points" | "too_small" | "self_intersecting" | "too_large";
  areaM2: number;
  perimeterM: number;
  centroid: LatLng;
  vertices: number;
};

/**
 * Enterprise validation for a drawn area: enough points, sane size, and not a
 * self-crossing shape. Returns the geometry facts too, so callers can show a
 * live, explainable verdict ("valid · 420 m²").
 */
export function validatePolygon(
  ring: LatLng[],
  opts: { minAreaM2?: number; maxAreaM2?: number } = {},
): PolygonValidation {
  const pts = openRing(ring);
  const minAreaM2 = opts.minAreaM2 ?? 25; // ~5×5 m — reject accidental taps
  const maxAreaM2 = opts.maxAreaM2 ?? 50_000_000; // 50 km² guardrail
  const areaM2 = polygonAreaM2(pts);
  const base: Omit<PolygonValidation, "valid" | "reason"> = {
    areaM2,
    perimeterM: perimeterM(pts),
    centroid: centroid(pts),
    vertices: pts.length,
  };
  if (pts.length < 3) return { ...base, valid: false, reason: "too_few_points" };
  if (areaM2 < minAreaM2) return { ...base, valid: false, reason: "too_small" };
  if (areaM2 > maxAreaM2) return { ...base, valid: false, reason: "too_large" };
  if (isSelfIntersecting(pts))
    return { ...base, valid: false, reason: "self_intersecting" };
  return { ...base, valid: true };
}
