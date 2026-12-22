// Reading GeoTIFFs (via geotiff.js): pixels as RGBA plus the georeferencing,
// turned into the app's Placement. No DOM here, so it also runs in Node.
//
// Coordinate systems: Web Mercator (EPSG:3857 and aliases), geographic
// lat/lon (WGS 84, NAD83, ETRS89), and UTM zones on WGS 84 / NAD83 / ETRS89.
// Rasters in other systems get a message with the GDAL command to reproject.

import type { GeoTIFFImage } from 'geotiff';
import { clampLat, fromMercator, mercatorScale, normalizeDeg, toMercator, type Placement, type XY } from './geo';

export interface GeoTiffRaster {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  /** Size of the full-resolution raster (pixels may be a reduced copy). */
  fullWidth: number;
  fullHeight: number;
  /** Where it goes; undefined for a plain TIFF without georeferencing. */
  placement?: Placement;
  /** e.g. "EPSG:32614". */
  crs?: string;
  hasAlpha: boolean;
}

export class UnsupportedCrsError extends Error {}

const MERCATOR_CODES = new Set([3857, 900913, 3785, 102100, 102113]);
const GEOGRAPHIC_CODES = new Set([4326, 4269, 4258, 4283, 4617]);
const USER_DEFINED = 32767;

const SUBFILE_REDUCED = 1;
const SUBFILE_MASK = 4;
const PHOTOMETRIC_MASK = 4;
const PIXEL_IS_POINT = 2;

/** Decode a TIFF, at most `maxPixels` pixels (overviews are used when present). */
export async function readGeoTiff(data: Blob | ArrayBuffer, maxPixels: number): Promise<GeoTiffRaster> {
  const { fromArrayBuffer } = await import('geotiff');
  const tiff = await fromArrayBuffer(data instanceof Blob ? await data.arrayBuffer() : data);
  const count = await tiff.getImageCount();
  const images: GeoTIFFImage[] = [];
  for (let i = 0; i < count; i++) images.push(await tiff.getImage(i));
  const main = images[0];
  const fullWidth = main.getWidth();
  const fullHeight = main.getHeight();

  const georef = georeference(main);

  // Output size, then the smallest overview at least that large.
  const s = Math.min(1, Math.sqrt(maxPixels / (fullWidth * fullHeight)));
  const width = Math.max(1, Math.round(fullWidth * s));
  const height = Math.max(1, Math.round(fullHeight * s));
  const subfile = (im: GeoTIFFImage) => Number(im.fileDirectory.getValue('NewSubfileType') ?? 0);
  const isMask = (im: GeoTIFFImage) =>
    (subfile(im) & SUBFILE_MASK) !== 0 && Number(im.fileDirectory.getValue('PhotometricInterpretation')) === PHOTOMETRIC_MASK;
  const source =
    images
      .filter((im) => im === main || ((subfile(im) & SUBFILE_REDUCED) !== 0 && !isMask(im)))
      .filter((im) => im.getWidth() >= width && im.getHeight() >= height)
      .sort((a, b) => a.getWidth() - b.getWidth())[0] ?? main;

  const { rgba, hasAlpha: alphaBand } = await toRgba(source, width, height);

  // GDAL internal mask (what our own exports and `gdal_translate -mask` write).
  let hasAlpha = alphaBand;
  const mask = images
    .filter(isMask)
    .filter((im) => im.getWidth() >= width)
    .sort((a, b) => a.getWidth() - b.getWidth())[0];
  if (mask) {
    const [m] = (await mask.readRasters({ width, height, resampleMethod: 'nearest' })) as unknown as ArrayLike<number>[];
    for (let i = 0; i < width * height; i++) if (!m[i]) rgba[i * 4 + 3] = 0;
    hasAlpha = true;
  }

  return { rgba, width, height, fullWidth, fullHeight, ...georef, hasAlpha };
}

// ---------------------------------------------------------------- pixels

async function toRgba(image: GeoTIFFImage, width: number, height: number) {
  const n = width * height;
  const rgba = new Uint8ClampedArray(n * 4);
  const bits = Number((image.fileDirectory.getValue('BitsPerSample') as number[] | undefined)?.[0] ?? 8);
  const samples = image.getSamplesPerPixel();
  const nodata = image.getGDALNoData();

  if (bits === 8 && (samples >= 3 || Number(image.fileDirectory.getValue('PhotometricInterpretation')) !== 1)) {
    // Color (RGB, YCbCr/JPEG, palette, CMYK…): geotiff.js converts to RGB(A).
    const out = (await image.readRGB({ width, height, interleave: true, enableAlpha: true, resampleMethod: 'bilinear' })) as unknown as ArrayLike<number>;
    const channels = out.length / n;
    let hasAlpha = channels === 4;
    for (let i = 0; i < n; i++) {
      const r = out[i * channels];
      const g = out[i * channels + 1];
      const b = out[i * channels + 2];
      rgba[i * 4] = r;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = b;
      rgba[i * 4 + 3] = channels === 4 ? out[i * 4 + 3] : 255;
      if (nodata !== null && r === nodata && g === nodata && b === nodata) {
        rgba[i * 4 + 3] = 0;
        hasAlpha = true;
      }
    }
    return { rgba, hasAlpha };
  }

  // Single band (gray, or 16-bit / float data such as elevation): stretch min–max to gray.
  const [band] = (await image.readRasters({ width, height, samples: [0], resampleMethod: 'bilinear' })) as unknown as ArrayLike<number>[];
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < n; i++) {
    const v = band[i];
    if (v === nodata || !Number.isFinite(v)) continue;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  const scale = hi > lo ? 255 / (hi - lo) : 1;
  let hasAlpha = false;
  for (let i = 0; i < n; i++) {
    const v = band[i];
    const valid = v !== nodata && Number.isFinite(v);
    const g = bits === 8 ? v : (v - lo) * scale;
    rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = valid ? g : 0;
    rgba[i * 4 + 3] = valid ? 255 : 0;
    if (!valid) hasAlpha = true;
  }
  return { rgba, hasAlpha };
}

// ---------------------------------------------------------------- georeferencing

function georeference(image: GeoTIFFImage): { placement?: Placement; crs?: string } {
  const fd = image.fileDirectory;
  const keys = image.getGeoKeys() ?? {};
  const transform = fd.getValue('ModelTransformation') as number[] | undefined;
  const hasTiepoint = fd.hasTag('ModelTiepoint') && (fd.hasTag('ModelPixelScale') || !!transform);
  if (!transform && !hasTiepoint) return {};

  // Raster pixel (column, row) → model coordinates (CRS units).
  let toModel: (col: number, row: number) => XY;
  if (transform) {
    const t = transform.map(Number);
    toModel = (c, r) => [t[0] * c + t[1] * r + t[3], t[4] * c + t[5] * r + t[7]];
  } else {
    const [ox, oy] = image.getOrigin();
    const [rx, ry] = image.getResolution();
    toModel = (c, r) => [ox + rx * c, oy + ry * r];
  }
  // PixelIsPoint: tiepoints name pixel centers, so the raster edge is half a pixel out.
  const shift = Number(keys.GTRasterTypeGeoKey) === PIXEL_IS_POINT ? -0.5 : 0;
  const { code, toLngLat } = crsOf(keys);

  const W = image.getWidth();
  const H = image.getHeight();
  const corner = (c: number, r: number): XY => {
    const [x, y] = toModel(c + shift, r + shift);
    const { lng, lat } = toLngLat(x, y);
    return toMercator(lng, lat);
  };
  const placement = placementFromCorners(corner(0, 0), corner(W, 0), corner(W, H), corner(0, H));
  return { placement, crs: code ? `EPSG:${code}` : 'user-defined' };
}

/**
 * The app's placement (center, ground width/height, clockwise rotation) that best
 * matches four corners in Web Mercator meters (y up): exact for north-up 3857
 * rasters, a close fit for others (e.g. UTM grids, slightly rotated from north).
 */
export function placementFromCorners(tl: XY, tr: XY, br: XY, bl: XY): Placement {
  const cx = (tl[0] + tr[0] + br[0] + bl[0]) / 4;
  const cy = (tl[1] + tr[1] + br[1] + bl[1]) / 4;
  const wv: XY = [(tr[0] - tl[0] + br[0] - bl[0]) / 2, (tr[1] - tl[1] + br[1] - bl[1]) / 2];
  const hv: XY = [(bl[0] - tl[0] + br[0] - tr[0]) / 2, (bl[1] - tl[1] + br[1] - tr[1]) / 2];
  const { lng, lat } = fromMercator(cx, cy);
  const k = mercatorScale(lat);
  // The width axis points along (cos θ, −sin θ) for a clockwise rotation θ (y up).
  const rotation = normalizeDeg((Math.atan2(-wv[1], wv[0]) * 180) / Math.PI);
  return { lng, lat: clampLat(lat), widthM: Math.hypot(...wv) / k, heightM: Math.hypot(...hv) / k, rotation };
}

function crsOf(keys: Record<string, unknown>): { code?: number; toLngLat: (x: number, y: number) => { lng: number; lat: number } } {
  const projected = Number(keys.ProjectedCSTypeGeoKey ?? 0);
  const geographic = Number(keys.GeographicTypeGeoKey ?? 0);
  const model = Number(keys.GTModelTypeGeoKey ?? 0);
  const citation = String(keys.GTCitationGeoKey ?? keys.PCSCitationGeoKey ?? '');

  if (MERCATOR_CODES.has(projected) || (projected === USER_DEFINED && /pseudo.?mercator|web.?mercator/i.test(citation))) {
    return { code: 3857, toLngLat: fromMercator };
  }
  if (projected && projected !== USER_DEFINED) {
    const utm = utmZone(projected);
    if (utm) return { code: projected, toLngLat: (x, y) => utmToLngLat(x, y, utm.zone, utm.south) };
    throw new UnsupportedCrsError(`EPSG:${projected}`);
  }
  if (model === 2 || (!projected && (GEOGRAPHIC_CODES.has(geographic) || !geographic))) {
    if (geographic && !GEOGRAPHIC_CODES.has(geographic) && geographic !== USER_DEFINED) {
      throw new UnsupportedCrsError(`EPSG:${geographic}`);
    }
    return { code: geographic && geographic !== USER_DEFINED ? geographic : 4326, toLngLat: (x, y) => ({ lng: x, lat: y }) };
  }
  throw new UnsupportedCrsError(citation || 'a user-defined projection');
}

/** UTM zones: WGS 84 (326xx N / 327xx S), NAD83 (269xx), ETRS89 (258xx). */
function utmZone(code: number): { zone: number; south: boolean } | undefined {
  if (code > 32600 && code <= 32660) return { zone: code - 32600, south: false };
  if (code > 32700 && code <= 32760) return { zone: code - 32700, south: true };
  if (code > 26900 && code <= 26923) return { zone: code - 26900, south: false };
  if (code > 25800 && code <= 25860) return { zone: code - 25800, south: false };
  return undefined;
}

/** Inverse transverse Mercator on the WGS 84 / GRS 80 ellipsoid (Snyder 1987). */
export function utmToLngLat(easting: number, northing: number, zone: number, south: boolean) {
  const a = 6378137;
  const f = 1 / 298.257223563;
  const k0 = 0.9996;
  const e2 = f * (2 - f);
  const ep2 = e2 / (1 - e2);
  const x = easting - 500000;
  const y = south ? northing - 10000000 : northing;
  const m = y / k0;
  const mu = m / (a * (1 - e2 / 4 - (3 * e2 * e2) / 64 - (5 * e2 ** 3) / 256));
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
  const phi1 =
    mu +
    ((3 * e1) / 2 - (27 * e1 ** 3) / 32) * Math.sin(2 * mu) +
    ((21 * e1 * e1) / 16 - (55 * e1 ** 4) / 32) * Math.sin(4 * mu) +
    ((151 * e1 ** 3) / 96) * Math.sin(6 * mu) +
    ((1097 * e1 ** 4) / 512) * Math.sin(8 * mu);
  const sin1 = Math.sin(phi1);
  const cos1 = Math.cos(phi1);
  const tan1 = Math.tan(phi1);
  const n1 = a / Math.sqrt(1 - e2 * sin1 * sin1);
  const t1 = tan1 * tan1;
  const c1 = ep2 * cos1 * cos1;
  const r1 = (a * (1 - e2)) / (1 - e2 * sin1 * sin1) ** 1.5;
  const d = x / (n1 * k0);
  const lat =
    phi1 -
    ((n1 * tan1) / r1) *
      ((d * d) / 2 -
        ((5 + 3 * t1 + 10 * c1 - 4 * c1 * c1 - 9 * ep2) * d ** 4) / 24 +
        ((61 + 90 * t1 + 298 * c1 + 45 * t1 * t1 - 252 * ep2 - 3 * c1 * c1) * d ** 6) / 720);
  const lng0 = ((zone - 1) * 6 - 180 + 3) * (Math.PI / 180);
  const lng =
    lng0 +
    (d - ((1 + 2 * t1 + c1) * d ** 3) / 6 + ((5 - 2 * c1 + 28 * t1 - 3 * c1 * c1 + 8 * ep2 + 24 * t1 * t1) * d ** 5) / 120) /
      cos1;
  return { lng: (lng * 180) / Math.PI, lat: (lat * 180) / Math.PI };
}
