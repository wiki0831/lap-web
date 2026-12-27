// Loading trail-map sources: images (JPEG/PNG/WebP, and HEIC where the browser decodes it),
// PDFs, and GeoTIFFs (which arrive already placed).

import type { Placement } from './geo';
import { DEFAULT_NAME, type MapImage } from './state';
import type { TiffMessage, TiffRequest } from './tiff-worker';
import { runWorker } from './ui';

/** A loaded map; `gps` is set when the photo has an EXIF position. */
export interface LoadedImage extends MapImage {
  /** Where a GeoTIFF says it goes. */
  placement?: Placement;
  /** Its coordinate system, e.g. "EPSG:32614". */
  crs?: string;
}

/** Largest bitmap we try to decode; iOS Safari tends to fail above this. */
const MAX_DECODE_PIXELS = 120_000_000;
const IOS_SAFE_PIXELS = 16_000_000;
/** Map display copy (GPU texture) long-edge limit. */
const DISPLAY_LONG_EDGE = 4096;
/** Enough detail to crop by. */
const PREVIEW_LONG_EDGE = 2048;
const DESKTOP_RASTER_PIXELS = 40_000_000;
const DESKTOP_PDF_PIXELS = 64_000_000;
/** Long edge a PDF page is rendered at, if the pixel budget allows. */
const PDF_LONG_EDGE = 8000;

function baseName(fileName: string) {
  return fileName.replace(/\.[^.]+$/, '') || DEFAULT_NAME;
}

export async function loadFile(
  file: File,
  onStatus?: (message: string) => void,
): Promise<LoadedImage> {
  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
  if (isPdf) return loadPdf(file);
  // Before the browser decoder: Safari would show a TIFF but drop its georeferencing.
  if (await isTiff(file)) {
    onStatus?.('Reading GeoTIFF…');
    return loadTiff(file, onStatus);
  }

  let bitmap: ImageBitmap;
  try {
    bitmap = await decode(file);
  } catch (err) {
    // Only Safari decodes HEIC.
    if (await isHeif(file)) throw new Error('HEIC photos open in Safari only. Convert it to JPEG first.');
    throw err;
  }
  const loaded: LoadedImage = {
    blob: file,
    name: baseName(file.name),
    width: bitmap.width,
    height: bitmap.height,
  };
  bitmap.close();
  try {
    const { gps } = await import('exifr');
    const pos = await gps(file);
    if (pos && Number.isFinite(pos.latitude) && Number.isFinite(pos.longitude)) {
      loaded.gps = { lat: pos.latitude, lng: pos.longitude };
    }
  } catch {
    // No EXIF — fine.
  }
  return loaded;
}

/** "II*\0" / "MM\0*" (classic) or "II+\0" / "MM\0+" (BigTIFF). */
async function isTiff(blob: Blob): Promise<boolean> {
  const b = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
  const le = b[0] === 0x49 && b[1] === 0x49 && (b[2] === 42 || b[2] === 43) && b[3] === 0;
  const be = b[0] === 0x4d && b[1] === 0x4d && b[2] === 0 && (b[3] === 42 || b[3] === 43);
  return le || be;
}

/** Decode and re-encode a GeoTIFF in a worker (src/tiff-worker.ts), keeping the page responsive. */
async function loadTiff(file: File, onStatus?: (message: string) => void): Promise<LoadedImage> {
  const request: TiffRequest = { file, maxPixels: isIOS() ? IOS_SAFE_PIXELS : DESKTOP_RASTER_PIXELS };
  const m = await runWorker<TiffMessage>(new Worker(new URL('./tiff-worker.ts', import.meta.url), { type: 'module' }), request, {
    interim: 'status',
    onInterim: (s) => s.type === 'status' && onStatus?.(s.message),
  }).result;
  if (m?.type === 'result') {
    const { blob, width, height, placement, crs } = m;
    return { blob, name: baseName(file.name), width, height, placement, crs };
  }
  if (m?.type === 'error' && m.unsupportedCrs) {
    throw new Error(`its coordinate system (${m.message}) isn’t supported. Reproject it first, e.g. gdalwarp -t_srs EPSG:3857 in.tif out.tif`);
  }
  throw new Error(m?.type === 'error' ? m.message : 'the GeoTIFF reader stopped');
}

const HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1']);

/** Sniff the ISO-BMFF `ftyp` box rather than trusting the name or MIME type. */
async function isHeif(blob: Blob): Promise<boolean> {
  const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  const text = String.fromCharCode(...head);
  return text.slice(4, 8) === 'ftyp' && HEIF_BRANDS.has(text.slice(8, 12));
}

/** Decode a blob to a bitmap, honoring EXIF orientation, downscaling if huge. */
export async function decode(blob: Blob): Promise<ImageBitmap> {
  const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  if (bitmap.width * bitmap.height <= MAX_DECODE_PIXELS) return bitmap;
  const s = Math.sqrt(MAX_DECODE_PIXELS / (bitmap.width * bitmap.height));
  const resized = await createImageBitmap(bitmap, {
    resizeWidth: Math.floor(bitmap.width * s),
    resizeHeight: Math.floor(bitmap.height * s),
    resizeQuality: 'high',
  });
  bitmap.close();
  return resized;
}

/**
 * A URL for drawing a w × h image on the map. The image itself when it is small
 * enough and needs no EXIF rotation (the map draws files as stored); otherwise
 * a re-encoded copy, decoded only then.
 */
export async function mapImageUrl(blob: Blob, w: number, h: number): Promise<string> {
  if (Math.max(w, h) <= DISPLAY_LONG_EDGE && (await isUpright(blob))) return URL.createObjectURL(blob);
  const bitmap = await decode(blob);
  try {
    return await displayUrl(bitmap);
  } finally {
    bitmap.close();
  }
}

/** No EXIF orientation, or "as stored" (1). */
async function isUpright(blob: Blob): Promise<boolean> {
  try {
    const { orientation } = await import('exifr');
    return ((await orientation(blob)) ?? 1) === 1;
  } catch {
    return false;
  }
}

/**
 * A smaller copy for drawing on the map (GPU texture limits). PNG keeps
 * transparency; `preview` makes a quicker, smaller JPEG (Safari encodes PNG slowly).
 */
export async function displayUrl(bitmap: ImageBitmap, preview = false): Promise<string> {
  const long = Math.max(bitmap.width, bitmap.height);
  const s = Math.min(1, (preview ? PREVIEW_LONG_EDGE : DISPLAY_LONG_EDGE) / long);
  const w = Math.max(1, Math.round(bitmap.width * s));
  const h = Math.max(1, Math.round(bitmap.height * s));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, w, h);
  return URL.createObjectURL(await canvasToBlob(canvas, preview ? 'image/jpeg' : 'image/png', 0.85));
}

async function loadPdf(file: File): Promise<LoadedImage> {
  const pdfjs = await import('pdfjs-dist');
  const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

  const doc = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
  let pageNumber = 1;
  if (doc.numPages > 1) {
    const answer = prompt(`This PDF has ${doc.numPages} pages. Which page is the map?`, '1');
    const n = Number(answer);
    if (Number.isInteger(n) && n >= 1 && n <= doc.numPages) pageNumber = n;
  }
  const page = await doc.getPage(pageNumber);
  const base = page.getViewport({ scale: 1 });

  // Render sharp enough to read trail labels, within canvas limits.
  const maxPixels = isIOS() ? IOS_SAFE_PIXELS : DESKTOP_PDF_PIXELS;
  const scale = Math.min(
    PDF_LONG_EDGE / Math.max(base.width, base.height),
    Math.sqrt(maxPixels / (base.width * base.height)),
  );
  const viewport = page.getViewport({ scale });

  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport }).promise;
  const { width, height } = canvas;
  const blob = await canvasToBlob(canvas, 'image/png');
  await doc.destroy();
  return { blob, name: baseName(file.name), width, height };
}

/**
 * Encode a canvas, then release its pixel memory (iOS caps the total held by
 * canvases, so a lingering one can make the next large image fail).
 */
async function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  try {
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not encode the image'))), type, quality),
    );
  } finally {
    canvas.width = canvas.height = 0;
  }
}

function isIOS() {
  // iPadOS reports a Mac user agent; only the touch screen tells it apart.
  const ua = navigator.userAgent;
  return /iP(hone|ad|od)/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}
