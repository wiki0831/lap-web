// Web Worker for opening GeoTIFFs. Decoding (pure-JS JPEG/LZW/Deflate in
// geotiff.js) and re-encoding the raster for storage take many seconds on a
// phone; on the main thread that froze the page. Cancel by terminating.

import { readGeoTiff, UnsupportedCrsError } from './geotiff-read';
import type { Placement } from './geo';

export interface TiffRequest {
  file: Blob;
  maxPixels: number;
}

export type TiffMessage =
  | { type: 'status'; message: string }
  | {
      type: 'result';
      width: number;
      height: number;
      placement?: Placement;
      crs?: string;
      blob: Blob;
    }
  | { type: 'error'; message: string; unsupportedCrs?: boolean };

const post = (m: TiffMessage) => postMessage(m);

onmessage = async (e: MessageEvent<TiffRequest>) => {
  try {
    const { file, maxPixels } = e.data;
    post({ type: 'status', message: 'Decoding GeoTIFF…' });
    const r = await readGeoTiff(file, maxPixels);
    post({ type: 'status', message: r.hasAlpha ? 'Preparing image (keeping transparency)…' : 'Preparing image…' });
    const canvas = new OffscreenCanvas(r.width, r.height);
    canvas.getContext('2d')!.putImageData(new ImageData(r.rgba as Uint8ClampedArray<ArrayBuffer>, r.width, r.height), 0, 0);
    // Keep transparency (outside the map) losslessly; otherwise JPEG keeps storage small.
    const blob = await canvas.convertToBlob(r.hasAlpha ? { type: 'image/png' } : { type: 'image/jpeg', quality: 0.92 });
    canvas.width = canvas.height = 0;
    post({ type: 'result', width: r.width, height: r.height, placement: r.placement, crs: r.crs, blob });
  } catch (err) {
    post({
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
      unsupportedCrs: err instanceof UnsupportedCrsError,
    });
  }
};
