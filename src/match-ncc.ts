// The built-in matching provider: masked normalized cross-correlation against
// aerial imagery (align.ts). Local, offline-capable once the imagery is cached,
// and made for maps drawn over aerial imagery: drawn lines and labels are masked out
// and the imagery beneath them is what gets matched.

import { align, overlayMask } from './align';
import { combineMasks } from './alignment-mask';
import { distanceM } from './geo';
import { rgbaToGray } from './gray';
import type { MatchProvider } from './matching';
import { lngLatToW15, placementTransform } from './w15';

export const nccProvider: MatchProvider = {
  async match({ image, mask, placement, gps, radiusM, fetchMosaic, onProgress }) {
    const { rgba, width: w, height: h } = image;
    const center = lngLatToW15(placement.lng, placement.lat);
    const result = await align({
      map: rgbaToGray(rgba, w, h),
      // Its own mask (drawn lines and labels) and the user's exclusions, both 0.
      mask: combineMasks(overlayMask(rgba, w, h), mask),
      center,
      // Where the photo was taken, unless the overlay was moved well away from it on purpose.
      inside: gps && distanceM(gps, placement) < 0.5 * radiusM ? lngLatToW15(gps.lng, gps.lat) : undefined,
      radiusM,
      rotationDeg: placement.rotation,
      guess: placementTransform(center, placement.widthM, placement.heightM, placement.rotation, w, h),
      fetchMosaic,
      onProgress,
    });
    return result && { kind: 'fit', ...result };
  },
};
