// Matching provider for a bring-your-own endpoint (remote.ts): uploads the map and
// reference imagery of the area around the overlay's current placement, and turns
// the endpoint's pixel matches into W15 correspondences for the shared estimator.
// Unlike NCC it doesn't search widely: the overlay must already be roughly in place.

import { fillExcluded } from './alignment-mask';
import { REFERENCE_IMAGERY } from './basemaps';
import type { MatchProvider } from './matching';
import { callRemote, type RemoteConfig } from './remote';
import { groundMetersPerW15, lngLatToW15 } from './w15';

/** Reference box side, as a multiple of the overlay's diagonal: room for a rough placement. */
const REFERENCE_SPAN = 1.6;
/** Longest side of the reference image sent, px (matchers resize to well under this). */
const MAX_REFERENCE_PX = 2048;
const MAX_MATCHES = 5000;
const JPEG_QUALITY = 0.9;

export function remoteProvider(config: RemoteConfig): MatchProvider {
  return {
    async match({ image, mask, placement, fetchTiles, onProgress }) {
      const { width: w, height: h } = image;
      // The endpoint takes no mask: blend exclusions away (the caller drops matches there).
      const rgba = mask ? fillExcluded(image.rgba, mask) : image.rgba;
      const source = REFERENCE_IMAGERY;

      // A square around the overlay, at the deepest zoom that keeps it under MAX_REFERENCE_PX.
      const center = lngLatToW15(placement.lng, placement.lat);
      const g = groundMetersPerW15(placement.lat);
      const half = (REFERENCE_SPAN * Math.hypot(placement.widthM, placement.heightM)) / 2 / g;
      let z: number = source.maxZoom;
      while (z > 1 && 2 * half * 2 ** (z - 15) > MAX_REFERENCE_PX) z--;
      const k = 2 ** (z - 15);
      onProgress?.('Loading imagery…', NaN);
      const tiles = await fetchTiles(source.tiles, z, [center[0] - half, center[1] - half], [center[0] + half, center[1] + half]);
      // Crop the tiles to the square (world px at zoom z).
      const x0 = Math.max(0, Math.floor((center[0] - half) * k - tiles.ox));
      const y0 = Math.max(0, Math.floor((center[1] - half) * k - tiles.oy));
      const x1 = Math.min(tiles.canvas.width, Math.ceil((center[0] + half) * k - tiles.ox));
      const y1 = Math.min(tiles.canvas.height, Math.ceil((center[1] + half) * k - tiles.oy));
      const ref = new OffscreenCanvas(x1 - x0, y1 - y0);
      ref.getContext('2d')!.drawImage(tiles.canvas, -x0, -y0);

      const mapCanvas = new OffscreenCanvas(w, h);
      mapCanvas.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0);
      const [sourceBlob, targetBlob] = await Promise.all([
        mapCanvas.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY }),
        ref.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY }),
      ]);

      const matches = await callRemote(config, {
        source: sourceBlob,
        sourceSize: [w, h],
        target: targetBlob,
        targetSize: [ref.width, ref.height],
        maxMatches: MAX_MATCHES,
        onStage: (stage) => onProgress?.(stage, NaN),
      });

      // Reference pixel X (center at X) is world pixel ox + X at zoom z, i.e. W15 (ox + X + 0.5) / k.
      const ox = tiles.ox + x0;
      const oy = tiles.oy + y0;
      return {
        kind: 'matches',
        matches: matches.map((m) => ({
          ...m,
          target: [(ox + m.target[0] + 0.5) / k, (oy + m.target[1] + 0.5) / k] as [number, number],
        })),
        // A few reference pixels: dense matchers are accurate to about one.
        thresholdM: Math.max(8, (3 * g) / k),
      };
    },
  };
}
