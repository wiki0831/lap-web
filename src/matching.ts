// Matching providers: anything that finds where points of the map image lie on the
// ground. Providers differ in how they match (local NCC today; learned or remote
// matchers later), but all report correspondences in one convention, and everything
// after matching (estimation, placement, export) is shared and stays on the device.
//
// Coordinates:
//  - source: the working image the provider was given (not the original upload),
//    in index coordinates: pixel i is centered at i, y down.
//  - target: W15, global Web Mercator pixels at zoom 15, y down (see w15.ts).
//    A provider that matched against some reference image converts its matches to
//    W15 itself, since only it knows how that image was cut, scaled or padded.

import type { Affine } from './affine';
import type { Mosaic } from './align';
import { fitMatches, qualityOf, type FitQuality } from './estimate';
import type { Placement } from './geo';
import type { Gray } from './gray';

export interface Correspondence {
  source: [number, number];
  target: [number, number];
}

export interface MatchRequest {
  /** The map image at working size. */
  image: { rgba: Uint8ClampedArray; width: number; height: number };
  /**
   * The user's Alignment Mask at the image's size: 0–1 weights, 0 where nothing may
   * be matched. Absent when nothing is excluded. Providers combine it with any mask
   * of their own (never overriding theirs) or, if they can't take weights, fill the
   * excluded pixels; the caller also drops matches in and near exclusions.
   */
  mask?: Gray;
  /** The overlay's current placement: the prior to refine or search around. */
  placement: Placement;
  /** Where the photo was taken, if it has EXIF GPS. */
  gps?: { lat: number; lng: number };
  /** How far around the placement to search, meters. */
  radiusM: number;
  /** Reference imagery (grayscale) covering a W15 box at zoom z. */
  fetchMosaic: (z: number, minW15: [number, number], maxW15: [number, number]) => Promise<Mosaic>;
  /** Color tiles of any XYZ source ({z}/{x}/{y} URL template) covering a W15 box at zoom z. */
  fetchTiles: (tiles: string, z: number, minW15: [number, number], maxW15: [number, number]) => Promise<TileCanvas>;
  /** fraction is NaN for stages of unknown length (e.g. waiting on a server). */
  onProgress?: (stage: string, fraction: number) => void;
}

/** Stitched tiles: canvas pixel (0, 0) is world pixel (ox, oy) at zoom z. */
export interface TileCanvas {
  canvas: OffscreenCanvas;
  ox: number;
  oy: number;
}

/** A fit of the app's model: working image px → W15. */
export interface Estimate {
  transform: Affine;
  quality: FitQuality;
}

export type MatchOutcome =
  /** Correspondences only: `estimate` fits them. */
  | { kind: 'matches'; matches: Correspondence[]; thresholdM?: number }
  /** From a provider that fits as it matches (coarse to fine, like NCC). */
  | ({ kind: 'fit' } & Estimate);

export interface MatchProvider {
  /** Undefined when nothing matched. */
  match(request: MatchRequest): Promise<MatchOutcome | undefined>;
}

export interface EstimateOptions {
  /** Size of the source (working) image, px. */
  width: number;
  height: number;
  /** Ground meters per W15 unit at the map's latitude. */
  groundPerW15: number;
  /** Outlier threshold, ground meters. */
  thresholdM?: number;
}

/** Default outlier threshold: about what NCC's final pass allows (2 px at ~4 m/px). */
const DEFAULT_THRESHOLD_M = 8;

/** Fit the app's model to a provider's correspondences. */
export function estimate(correspondences: Correspondence[], o: EstimateOptions): Estimate | undefined {
  const valid = correspondences.filter(
    ({ source: [u, v], target: [x, y] }) =>
      [u, v, x, y].every(Number.isFinite) && u >= -0.5 && v >= -0.5 && u <= o.width - 0.5 && v <= o.height - 0.5,
  );
  if (valid.length < 3) return undefined;
  // Fit relative to the targets' centroid: W15 values reach ~10^7, which the
  // least-squares normal equations would square.
  let cx = 0;
  let cy = 0;
  for (const { target } of valid) {
    cx += target[0] / valid.length;
    cy += target[1] / valid.length;
  }
  const ms = valid.map(({ source, target }) => ({ u: source[0], v: source[1], x: target[0] - cx, y: target[1] - cy }));
  const fit = fitMatches(ms, (o.thresholdM ?? DEFAULT_THRESHOLD_M) / o.groundPerW15, o.width, o.height);
  if (!fit) return undefined;
  return {
    transform: { ...fit.T, tx: fit.T.tx + cx, ty: fit.T.ty + cy },
    quality: qualityOf(fit, o.groundPerW15),
  };
}
