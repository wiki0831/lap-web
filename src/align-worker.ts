// Web Worker for auto-align: fetches imagery tiles, prepares the map image and
// runs the registration in align.ts off the main thread. Cancel by terminating.

import {
  align,
  applyT,
  decompose,
  groundMetersPerW15,
  lngLatToW15,
  overlayMask,
  rgbaToGray,
  w15ToLngLat,
  placementTransform,
  type Gray,
  type Mosaic,
} from './align';
import { IMAGERY_TILES } from './basemaps';
import { normalizeDeg, type Placement } from './geo';

export interface AlignRequest {
  /** The map image, already scaled to the working size. */
  bitmap: ImageBitmap;
  /**
   * The overlay's current placement: refined directly if it's roughly right, else the
   * search is centered on it, tries its rotation first, then ±30° around that.
   */
  placement: Placement;
  /** Where the photo was taken, if it has EXIF GPS. */
  gps?: { lat: number; lng: number };
  /** How far around the placement to search, meters. */
  radiusM: number;
}

export type AlignMessage =
  | { type: 'progress'; stage: string; fraction: number }
  | { type: 'log'; message: string }
  | { type: 'result'; placement: Placement; confident: boolean; score: number; medianErrorM: number; inliers: number }
  | { type: 'none' }
  | { type: 'error'; message: string };

const TILE = 256;
const PARALLEL_FETCHES = 8;
/** A stalled tile request must not hold up the whole run (mobile networks). */
const TILE_TIMEOUT_MS = 12_000;
const TILE_ATTEMPTS = 2;
/** Give up if more of the imagery than this is missing (e.g. offline). */
const MAX_MISSING = 0.2;

const post = (m: AlignMessage) => postMessage(m);
const log = (message: string) => post({ type: 'log', message });

self.onmessage = async (e: MessageEvent<AlignRequest>) => {
  try {
    post(await run(e.data));
  } catch (err) {
    post({ type: 'error', message: (err as Error).message || String(err) });
  }
};

async function run({ bitmap, placement, gps, radiusM }: AlignRequest): Promise<AlignMessage> {
  const { width: w, height: h } = bitmap;
  let t = performance.now();
  const rgba = pixels(bitmap, w, h);
  bitmap.close();
  const mapGray = rgbaToGray(rgba, w, h);
  const mapMask = overlayMask(rgba, w, h);
  log(`prepare map ${w}x${h}: ${Math.round(performance.now() - t)} ms`);
  t = performance.now();

  const center = lngLatToW15(placement.lng, placement.lat);
  const result = await align({
    map: mapGray,
    mask: mapMask,
    center,
    // Where the photo was taken, unless the overlay was moved well away from it on purpose.
    inside: gps && distanceM(gps, placement) < 0.5 * radiusM ? lngLatToW15(gps.lng, gps.lat) : undefined,
    radiusM,
    rotationDeg: placement.rotation,
    guess: placementTransform(center, placement.widthM, placement.heightM, placement.rotation, w, h),
    fetchMosaic,
    onProgress: (stage, fraction) => post({ type: 'progress', stage, fraction }),
    log,
  });
  log(`align total: ${Math.round(performance.now() - t)} ms`);
  if (!result) return { type: 'none' };

  // Working-image pixels → W15 → the app's placement (center, ground size, rotation).
  const T = result.transform;
  const c = applyT(T, (w - 1) / 2, (h - 1) / 2);
  const { lng, lat } = w15ToLngLat(c[0], c[1]);
  const { theta, sx, sy } = decompose(T);
  const g = groundMetersPerW15(lat);
  return {
    type: 'result',
    placement: { lng, lat, widthM: w * sx * g, heightM: h * sy * g, rotation: normalizeDeg((theta * 180) / Math.PI) },
    confident: result.quality.confident,
    score: result.quality.score,
    medianErrorM: result.quality.medianErrorM,
    inliers: result.quality.inliers,
  };
}

/** Rough ground distance, meters. */
function distanceM(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const k = (Math.PI / 180) * 6371000;
  return Math.hypot((a.lng - b.lng) * k * Math.cos((a.lat * Math.PI) / 180), (a.lat - b.lat) * k);
}

function pixels(source: CanvasImageSource, w: number, h: number) {
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(source, 0, 0);
  return ctx.getImageData(0, 0, w, h).data;
}

async function fetchTile(url: string): Promise<ImageBitmap | undefined> {
  for (let attempt = 0; attempt < TILE_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(TILE_TIMEOUT_MS) });
      if (!res.ok) throw new Error(String(res.status));
      return await createImageBitmap(await res.blob());
    } catch {
      // Retry once, then count it missing.
    }
  }
  return undefined;
}

/** Stitch the imagery tiles covering a W15 box at zoom z into one grayscale grid. */
async function fetchMosaic(z: number, lo: [number, number], hi: [number, number]): Promise<Mosaic> {
  const k = 2 ** (z - 15);
  const n = 2 ** z;
  const tx0 = Math.max(0, Math.floor((lo[0] * k) / TILE));
  const ty0 = Math.max(0, Math.floor((lo[1] * k) / TILE));
  const tx1 = Math.min(n - 1, Math.floor((hi[0] * k) / TILE));
  const ty1 = Math.min(n - 1, Math.floor((hi[1] * k) / TILE));
  const cols = tx1 - tx0 + 1;
  const rows = ty1 - ty0 + 1;
  const canvas = new OffscreenCanvas(cols * TILE, rows * TILE);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;

  const jobs: [number, number][] = [];
  for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) jobs.push([tx, ty]);
  let missing = 0;
  let next = 0;
  const t0 = performance.now();
  const worker = async () => {
    while (next < jobs.length) {
      const [tx, ty] = jobs[next++];
      const url = IMAGERY_TILES.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty));
      const tile = await fetchTile(url);
      if (tile) {
        ctx.drawImage(tile, (tx - tx0) * TILE, (ty - ty0) * TILE);
        tile.close();
      } else missing++;
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_FETCHES }, worker));
  if (missing > MAX_MISSING * jobs.length) {
    throw new Error(navigator.onLine ? 'Couldn’t load satellite imagery.' : 'Satellite imagery for this area isn’t available offline.');
  }
  const t1 = performance.now();
  const gray: Gray = rgbaToGray(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height);
  log(`mosaic z${z} ${jobs.length} tiles: fetch+draw ${Math.round(t1 - t0)} ms, read ${Math.round(performance.now() - t1)} ms`);
  return { gray, z, ox: tx0 * TILE, oy: ty0 * TILE };
}
