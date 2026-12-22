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
  type Gray,
  type Mosaic,
} from './align';
import { IMAGERY_TILES } from './basemaps';
import { normalizeDeg, type Placement } from './geo';

export interface AlignRequest {
  /** The map image, already scaled to the working size. */
  bitmap: ImageBitmap;
  /** Where to search around, and the photo's GPS if it has one. */
  center: { lat: number; lng: number };
  gps?: { lat: number; lng: number };
  radiusM: number;
}

export type AlignMessage =
  | { type: 'progress'; stage: string; fraction: number }
  | { type: 'result'; placement: Placement; confident: boolean; medianErrorM: number; inliers: number }
  | { type: 'none' }
  | { type: 'error'; message: string };

const TILE = 256;
const PARALLEL_FETCHES = 8;
/** Give up if more of the imagery than this is missing (e.g. offline). */
const MAX_MISSING = 0.2;

const post = (m: AlignMessage) => postMessage(m);

self.onmessage = async (e: MessageEvent<AlignRequest>) => {
  try {
    post(await run(e.data));
  } catch (err) {
    post({ type: 'error', message: (err as Error).message || String(err) });
  }
};

async function run({ bitmap, center, gps, radiusM }: AlignRequest): Promise<AlignMessage> {
  const { width: w, height: h } = bitmap;
  const rgba = pixels(bitmap, w, h);
  bitmap.close();

  const result = await align({
    map: rgbaToGray(rgba, w, h),
    mask: overlayMask(rgba, w, h),
    center: lngLatToW15(center.lng, center.lat),
    inside: gps && lngLatToW15(gps.lng, gps.lat),
    radiusM,
    fetchMosaic,
    onProgress: (stage, fraction) => post({ type: 'progress', stage, fraction }),
  });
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
    medianErrorM: result.quality.medianErrorM,
    inliers: result.quality.inliers,
  };
}

function pixels(source: CanvasImageSource, w: number, h: number) {
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(source, 0, 0);
  return ctx.getImageData(0, 0, w, h).data;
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
  const worker = async () => {
    while (next < jobs.length) {
      const [tx, ty] = jobs[next++];
      try {
        const url = IMAGERY_TILES.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty));
        const res = await fetch(url);
        if (!res.ok) throw new Error(String(res.status));
        const tile = await createImageBitmap(await res.blob());
        ctx.drawImage(tile, (tx - tx0) * TILE, (ty - ty0) * TILE);
        tile.close();
      } catch {
        missing++;
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_FETCHES }, worker));
  if (missing > MAX_MISSING * jobs.length) {
    throw new Error(navigator.onLine ? 'Couldn’t load satellite imagery.' : 'Satellite imagery for this area isn’t available offline.');
  }
  const gray: Gray = rgbaToGray(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height);
  return { gray, z, ox: tx0 * TILE, oy: ty0 * TILE };
}
