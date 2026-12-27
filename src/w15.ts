// "W15": global Web Mercator pixels at zoom 15, top-left origin, y down. The
// target space of all of auto-align's matching (see matching.ts): Web Mercator
// (geo.ts) shifted and scaled to zoom-15 pixels.

import { applyT, rotScale, type Affine } from './affine';
import { EARTH_RADIUS, fromMercator, mercatorScale, toMercator } from './geo';

const W15_SIZE = 256 * 2 ** 15;
/** Web Mercator meters per W15 pixel. */
const MERCATOR_PER_W15 = (2 * Math.PI * EARTH_RADIUS) / W15_SIZE;

export function lngLatToW15(lng: number, lat: number): [number, number] {
  const [x, y] = toMercator(lng, lat);
  return [W15_SIZE / 2 + x / MERCATOR_PER_W15, W15_SIZE / 2 - y / MERCATOR_PER_W15];
}

export function w15ToLngLat(x: number, y: number) {
  return fromMercator((x - W15_SIZE / 2) * MERCATOR_PER_W15, (W15_SIZE / 2 - y) * MERCATOR_PER_W15);
}

export function groundMetersPerW15(lat: number) {
  return MERCATOR_PER_W15 / mercatorScale(lat);
}

/**
 * The app's placement (center, ground size, clockwise rotation) as an affine from a
 * w×h map's pixels to W15: the inverse of what the worker does with a result.
 */
export function placementTransform(
  center: [number, number],
  widthM: number,
  heightM: number,
  rotationDeg: number,
  w: number,
  h: number,
): Affine {
  const g = groundMetersPerW15(w15ToLngLat(center[0], center[1]).lat);
  const R = rotScale((rotationDeg * Math.PI) / 180, widthM / w / g, heightM / h / g, 0, 0);
  const [cx, cy] = applyT(R, (w - 1) / 2, (h - 1) / 2);
  return { ...R, tx: center[0] - cx, ty: center[1] - cy };
}
