// Renders the placed image into a north-up EPSG:3857 raster and encodes it as GeoTIFF.

import { planExport, type ExportPlan } from './geo';
import { TILE, writeGeoTiff } from './geotiff';
import { decode } from './image';
import type { Doc } from './state';

/** Refuse outputs beyond this; they exhaust memory on phones and most laptops. */
export const MAX_EXPORT_MEGAPIXELS = 600;

export type Background = 'transparent' | 'white';

export interface ExportOptions {
  /** Fraction of the source image's native resolution (1, 0.5, 0.25). */
  scale: number;
  background: Background;
  onProgress?: (fraction: number) => void;
}

export function previewExport(doc: Doc, scale: number): ExportPlan & { tooLarge: boolean } {
  const plan = planExport(doc.placement, doc.width, doc.height, scale);
  return { ...plan, tooLarge: (plan.width * plan.height) / 1e6 > MAX_EXPORT_MEGAPIXELS };
}

export async function exportGeoTiff(doc: Doc, opts: ExportOptions): Promise<File> {
  const bitmap = await decode(doc.blob);
  try {
    const plan = planExport(doc.placement, bitmap.width, bitmap.height, opts.scale);
    const opaque = opts.background === 'white';
    const ctx = createTileContext();
    const [a, b, c, d, e, f] = plan.transform;

    const blob = await writeGeoTiff({
      plan,
      channels: opaque ? 3 : 4,
      onProgress: opts.onProgress,
      renderTile: (tx, ty) => {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, TILE, TILE);
        if (opaque) {
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, TILE, TILE);
        }
        ctx.setTransform(a, b, c, d, e - tx * TILE, f - ty * TILE);
        ctx.drawImage(bitmap, 0, 0);
        return ctx.getImageData(0, 0, TILE, TILE).data;
      },
    });
    return new File([blob], tiffFilename(doc.name), { type: 'image/tiff' });
  } finally {
    bitmap.close();
  }
}

function createTileContext() {
  const canvas =
    typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(TILE, TILE)
      : Object.assign(document.createElement('canvas'), { width: TILE, height: TILE });
  const ctx = canvas.getContext('2d', { willReadFrequently: true }) as
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null;
  if (!ctx) throw new Error('Canvas is not available');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  return ctx;
}

function tiffFilename(name: string) {
  return `${name.replace(/[\\/:*?"<>|]+/g, '-').trim() || 'trail-map'}.tif`;
}
