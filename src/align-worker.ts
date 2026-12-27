// Web Worker for auto-align: fetches imagery tiles, runs the chosen matching
// provider (matching.ts) and turns its fit into a placement, off the main thread.
// Cancel by terminating.

import { applyT, decompose } from './affine';
import type { Mosaic } from './align';
import { dropNearExcluded, rasterizeMask, toWholeImage, type AlignmentMask, type WorkingFrame } from './alignment-mask';
import { REFERENCE_IMAGERY } from './basemaps';
import { cropPlacement, normalizeDeg, type Placement } from './geo';
import { rgbaToGray } from './gray';
import { nccProvider } from './match-ncc';
import { remoteProvider } from './match-remote';
import { estimate, type MatchProvider, type TileCanvas } from './matching';
import type { RemoteConfig } from './remote';
import { groundMetersPerW15, w15ToLngLat } from './w15';

export type ProviderId = 'ncc' | 'remote';

export interface AlignRequest {
  /** The usable part of the map image (see `frame`), scaled to the working size. */
  bitmap: ImageBitmap;
  /** Which pixels of the original image the bitmap was cut from. */
  frame: WorkingFrame;
  /** The user's Alignment Mask; the bitmap already leaves out what's outside its crop. */
  mask?: AlignmentMask;
  /**
   * The overlay's current placement (of the whole image): refined directly if it's roughly
   * right, else the search is centered on it, tries its rotation first, then ±30° around that.
   */
  placement: Placement;
  /** Where the photo was taken, if it has EXIF GPS. */
  gps?: { lat: number; lng: number };
  /** How far around the placement to search, meters. */
  radiusM: number;
  /** Which matcher to use; the built-in NCC one by default. */
  provider?: ProviderId;
  /** For 'remote': the endpoint and its token. */
  remote?: RemoteConfig;
}

export type AlignMessage =
  | { type: 'progress'; stage: string; fraction: number }
  /** placement: of the whole image, like the request's. */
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
/**
 * Matches this close to an exclusion are dropped: px at the input size learned
 * matchers typically resize to (MODEL_INPUT_PX on the long edge).
 */
const EDGE_MARGIN_MODEL_PX = 8;
const MODEL_INPUT_PX = 640;

const post = (m: AlignMessage) => postMessage(m);

self.onmessage = async (e: MessageEvent<AlignRequest>) => {
  try {
    post(await run(e.data));
  } catch (err) {
    post({ type: 'error', message: (err as Error).message || String(err) });
  }
};

function providerFor({ provider = 'ncc', remote }: AlignRequest): MatchProvider {
  if (provider === 'ncc') return nccProvider;
  if (!remote) throw new Error('No remote matcher is set up.');
  return remoteProvider(remote);
}

async function run(request: AlignRequest): Promise<AlignMessage> {
  const { bitmap, frame, mask, placement, gps, radiusM } = request;
  const { width: w, height: h } = bitmap;
  const rgba = pixels(bitmap, w, h);
  bitmap.close();

  // Providers work on the cut-out region: give them its placement and its mask.
  const region = cropPlacement(placement, {
    x: frame.x / frame.imageWidth,
    y: frame.y / frame.imageHeight,
    w: frame.w / frame.imageWidth,
    h: frame.h / frame.imageHeight,
  });
  const weights = mask && rasterizeMask(mask, frame, w, h);

  const outcome = await providerFor(request).match({
    image: { rgba, width: w, height: h },
    mask: weights,
    placement: region,
    gps,
    radiusM,
    fetchMosaic,
    fetchTiles,
    onProgress: (stage, fraction) => post({ type: 'progress', stage, fraction }),
  });
  const fit =
    outcome?.kind === 'matches'
      ? estimate(
          weights ? dropNearExcluded(outcome.matches, weights, (EDGE_MARGIN_MODEL_PX * Math.max(w, h)) / MODEL_INPUT_PX) : outcome.matches,
          {
            width: w,
            height: h,
            groundPerW15: groundMetersPerW15(region.lat),
            thresholdM: outcome.thresholdM,
          },
        )
      : outcome;
  if (!fit) return { type: 'none' };

  // Working-image pixels → W15, as a fit of the whole image (at working scale).
  const { transform: T, width: W, height: H } = toWholeImage(fit.transform, frame, w, h);
  // → the app's placement (center, ground size, rotation).
  const c = applyT(T, (W - 1) / 2, (H - 1) / 2);
  const { lng, lat } = w15ToLngLat(c[0], c[1]);
  const { theta, sx, sy } = decompose(T);
  const g = groundMetersPerW15(lat);
  return {
    type: 'result',
    placement: { lng, lat, widthM: W * sx * g, heightM: H * sy * g, rotation: normalizeDeg((theta * 180) / Math.PI) },
    confident: fit.quality.confident,
    score: fit.quality.score,
    medianErrorM: fit.quality.medianErrorM,
    inliers: fit.quality.inliers,
  };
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
  const { canvas, ox, oy } = await fetchTiles(REFERENCE_IMAGERY.tiles, z, lo, hi);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  const gray = rgbaToGray(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height);
  return { gray, z, ox, oy };
}

/** Stitch the tiles of an XYZ source covering a W15 box at zoom z. */
async function fetchTiles(template: string, z: number, lo: [number, number], hi: [number, number]): Promise<TileCanvas> {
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
      const url = template.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty));
      const tile = await fetchTile(url);
      if (tile) {
        ctx.drawImage(tile, (tx - tx0) * TILE, (ty - ty0) * TILE);
        tile.close();
      } else missing++;
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_FETCHES }, worker));
  if (missing > MAX_MISSING * jobs.length) {
    throw new Error(
      navigator.onLine
        ? 'Couldn’t load imagery for this area. USGS imagery covers only the US.'
        : 'Imagery for this area isn’t available offline.',
    );
  }
  return { canvas, ox: tx0 * TILE, oy: ty0 * TILE };
}
