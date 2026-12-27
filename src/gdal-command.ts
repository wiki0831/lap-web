// The GDAL CLI equivalent of the in-app export: pin the image's corners with
// ground control points, then warp to a north-up JPEG COG with a mask.
// Lets people reproduce or batch the export on the original file.

import { mercatorCorners, type ExportPlan } from './geo';
import { DEFAULT_NAME, type Doc } from './state';

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/tiff': 'tif',
  'image/heic': 'heic',
};

export function gdalCommand(doc: Doc, plan: ExportPlan): string {
  const { width: w, height: h } = doc;
  const c = mercatorCorners(doc.placement);
  const gcp = (px: number, py: number, [x, y]: [number, number]) => `-gcp ${px} ${py} ${x.toFixed(3)} ${y.toFixed(3)}`;
  const base = shellName(doc.name);
  const source = `${base}.${EXTENSIONS[doc.blob.type] ?? 'png'}`;
  const res = plan.res.toFixed(6);

  return [
    `gdal_translate -of VRT -a_srs EPSG:3857 \\`,
    `  ${gcp(0, 0, c.tl)} \\`,
    `  ${gcp(w, 0, c.tr)} \\`,
    `  ${gcp(w, h, c.br)} \\`,
    `  ${gcp(0, h, c.bl)} \\`,
    `  ${source} ${base}.vrt`,
    `gdalwarp -order 1 -r bilinear -dstalpha -tr ${res} ${res} \\`,
    `  -of COG -co COMPRESS=JPEG -co QUALITY=90 -co BLOCKSIZE=512 \\`,
    `  ${base}.vrt ${base}.tif`,
  ].join('\n');
}

/** A filename that needs no quoting in a shell. */
function shellName(name: string) {
  return name.replace(/[^\w.-]+/g, '_').replace(/^[-.]+/, '') || DEFAULT_NAME;
}
