// Placement model mirrors the iOS app (BaseMapLayer): a center coordinate,
// ground width/height in meters measured at the center latitude, and a
// clockwise rotation in degrees. All geometry is done in Web Mercator
// (EPSG:3857), the same space the map renders in and the GeoTIFF is written in.

export const EARTH_RADIUS = 6_378_137;
const MAX_LAT = 85.05112878;

export interface Placement {
  lng: number;
  lat: number;
  widthM: number;
  heightM: number;
  rotation: number; // degrees, clockwise
}

export type XY = [number, number];

export interface Corners {
  tl: XY;
  tr: XY;
  br: XY;
  bl: XY;
}

const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;

export function clampLat(lat: number) {
  return Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
}

export function wrapLng(lng: number) {
  return ((((lng + 180) % 360) + 360) % 360) - 180;
}

export function normalizeDeg(d: number) {
  const n = d % 360;
  return n < 0 ? n + 360 : n;
}

/** An angle as the equivalent turn in [−180, 180): the short way round. */
export function signedDeg(d: number) {
  return (((d % 360) + 540) % 360) - 180;
}

export function toMercator(lng: number, lat: number): XY {
  return [
    EARTH_RADIUS * rad(lng),
    EARTH_RADIUS * Math.log(Math.tan(Math.PI / 4 + rad(clampLat(lat)) / 2)),
  ];
}

export function fromMercator(x: number, y: number): { lng: number; lat: number } {
  return {
    lng: deg(x / EARTH_RADIUS),
    lat: deg(2 * Math.atan(Math.exp(y / EARTH_RADIUS)) - Math.PI / 2),
  };
}

/** Mercator units per ground meter at a latitude. */
export function mercatorScale(lat: number) {
  return 1 / Math.cos(rad(clampLat(lat)));
}

/** Corners in Web Mercator meters (y up). */
export function mercatorCorners(p: Placement): Corners {
  const [cx, cy] = toMercator(p.lng, p.lat);
  const k = mercatorScale(p.lat);
  const hw = (p.widthM * k) / 2;
  const hh = (p.heightM * k) / 2;
  const a = rad(p.rotation);
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  // dx to the right, dy downward (screen convention), rotated clockwise.
  const at = (dx: number, dy: number): XY => [
    cx + dx * cos - dy * sin,
    cy - (dx * sin + dy * cos),
  ];
  return { tl: at(-hw, -hh), tr: at(hw, -hh), br: at(hw, hh), bl: at(-hw, hh) };
}

/** Corners as [lng, lat] in MapLibre image-source order: TL, TR, BR, BL. */
export function lngLatCorners(p: Placement): [[number, number], [number, number], [number, number], [number, number]] {
  const c = mercatorCorners(p);
  const ll = (xy: XY): [number, number] => {
    const { lng, lat } = fromMercator(xy[0], xy[1]);
    return [lng, lat];
  };
  return [ll(c.tl), ll(c.tr), ll(c.br), ll(c.bl)];
}

/** Ground meters per CSS pixel for a MapLibre (512px tile) zoom. */
export function metersPerPixel(lat: number, zoom: number) {
  return (2 * Math.PI * EARTH_RADIUS * Math.cos(rad(lat))) / (512 * 2 ** zoom);
}

/** Ground distance in meters; accurate over the few km the app works across. */
export function distanceM(a: { lng: number; lat: number }, b: { lng: number; lat: number }) {
  const [ax, ay] = toMercator(a.lng, a.lat);
  const [bx, by] = toMercator(b.lng, b.lat);
  return Math.hypot(bx - ax, by - ay) / mercatorScale((a.lat + b.lat) / 2);
}

/** Move a placement by ground meters east/north. */
export function offsetMeters(p: Placement, east: number, north: number): Placement {
  const [x, y] = toMercator(p.lng, p.lat);
  const k = mercatorScale(p.lat);
  const { lng, lat } = fromMercator(x + east * k, y + north * k);
  return { ...p, lng, lat };
}

/**
 * Placement of part of an image (x, y, w, h as fractions of it), so that part stays
 * exactly where it was: same rotation, ground scale and position.
 */
export function cropPlacement(p: Placement, r: { x: number; y: number; w: number; h: number }): Placement {
  // Offset of the crop's center from the image center, meters along the image's axes (y down).
  const dx = (r.x + r.w / 2 - 0.5) * p.widthM;
  const dy = (r.y + r.h / 2 - 0.5) * p.heightM;
  const a = (p.rotation * Math.PI) / 180;
  const east = dx * Math.cos(a) - dy * Math.sin(a);
  const south = dx * Math.sin(a) + dy * Math.cos(a);
  const q = offsetMeters(p, east, -south);
  // Sizes are ground meters at the center; keep the same extent on the map at the new center.
  const k = mercatorScale(p.lat) / mercatorScale(q.lat);
  return { ...q, widthM: r.w * p.widthM * k, heightM: r.h * p.heightM * k, rotation: p.rotation };
}

export interface ExportPlan {
  width: number;
  height: number;
  /** Output pixel size in mercator meters. */
  res: number;
  /** Ground meters per pixel at the image center. */
  groundRes: number;
  minX: number;
  maxY: number;
  /** Canvas transform mapping source image pixels -> output pixels. */
  transform: [number, number, number, number, number, number];
}

/**
 * Plan a north-up output raster that contains the rotated image. Pixels are
 * square; size defaults to the source image's native resolution.
 */
export function planExport(
  p: Placement,
  imgW: number,
  imgH: number,
  scale = 1,
): ExportPlan {
  const c = mercatorCorners(p);
  const xs = [c.tl[0], c.tr[0], c.br[0], c.bl[0]];
  const ys = [c.tl[1], c.tr[1], c.br[1], c.bl[1]];
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);

  const sx = Math.hypot(c.tr[0] - c.tl[0], c.tr[1] - c.tl[1]) / imgW;
  const sy = Math.hypot(c.bl[0] - c.tl[0], c.bl[1] - c.tl[1]) / imgH;
  const res = Math.sqrt(sx * sy) / scale;

  const width = Math.max(1, Math.ceil((maxX - minX) / res));
  const height = Math.max(1, Math.ceil((maxY - minY) / res));

  // Output pixel = ((X - minX) / res, (maxY - Y) / res), with X,Y linear in (u, v).
  const a = (c.tr[0] - c.tl[0]) / imgW / res;
  const b = -(c.tr[1] - c.tl[1]) / imgW / res;
  const cc = (c.bl[0] - c.tl[0]) / imgH / res;
  const d = -(c.bl[1] - c.tl[1]) / imgH / res;
  const e = (c.tl[0] - minX) / res;
  const f = (maxY - c.tl[1]) / res;

  return {
    width,
    height,
    res,
    groundRes: res / mercatorScale(p.lat),
    minX,
    maxY,
    transform: [a, b, cc, d, e, f],
  };
}
