// Loading trail-map sources: images (JPEG/PNG/WebP, HEIC natively or via WASM) and PDFs.

import type { MapImage } from './state';

export interface LoadedImage extends MapImage {
  /** GPS position from EXIF, if the photo has one. */
  gps?: { lat: number; lng: number };
}

/** Largest bitmap we try to decode; iOS Safari tends to fail above this. */
const MAX_DECODE_PIXELS = 120_000_000;
const IOS_SAFE_PIXELS = 16_000_000;
/** Map display copy (GPU texture) long-edge limit. */
const DISPLAY_LONG_EDGE = 4096;

export function baseName(fileName: string) {
  return fileName.replace(/\.[^.]+$/, '') || 'trail-map';
}

export async function loadFile(
  file: File,
  onStatus?: (message: string) => void,
): Promise<LoadedImage> {
  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
  if (isPdf) return loadPdf(file);

  let blob: Blob = file;
  let bitmap: ImageBitmap;
  try {
    bitmap = await decode(file);
  } catch (err) {
    // Only Safari decodes HEIC natively; elsewhere convert it to JPEG once and
    // keep that, so the overlay, export and restore all work in this browser.
    if (!(await isHeif(file))) throw err;
    onStatus?.('Converting HEIC…');
    blob = await heicToJpeg(file);
    bitmap = await decode(blob);
  }
  const loaded: LoadedImage = {
    blob,
    name: baseName(file.name),
    width: bitmap.width,
    height: bitmap.height,
  };
  bitmap.close();
  try {
    // Read from the original file: a converted HEIC has no EXIF.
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

const HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1']);

/** Sniff the ISO-BMFF `ftyp` box rather than trusting the name or MIME type. */
async function isHeif(blob: Blob): Promise<boolean> {
  const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  const text = String.fromCharCode(...head);
  return text.slice(4, 8) === 'ftyp' && HEIF_BRANDS.has(text.slice(8, 12));
}

/** HEIC → JPEG via libheif (WASM). Loaded only when a HEIC actually needs it. */
async function heicToJpeg(blob: Blob): Promise<Blob> {
  const { heicTo } = await import('heic-to');
  return heicTo({ blob, type: 'image/jpeg', quality: 0.92 });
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

/** A smaller copy for drawing on the map (GPU texture limits). */
export async function displayUrl(bitmap: ImageBitmap): Promise<string> {
  const long = Math.max(bitmap.width, bitmap.height);
  const s = Math.min(1, DISPLAY_LONG_EDGE / long);
  const w = Math.max(1, Math.round(bitmap.width * s));
  const h = Math.max(1, Math.round(bitmap.height * s));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, w, h);
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not encode preview'))), 'image/png'),
  );
  return URL.createObjectURL(blob);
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
  const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const maxPixels = isIOS ? IOS_SAFE_PIXELS : 64_000_000;
  let scale = 8000 / Math.max(base.width, base.height);
  scale = Math.min(scale, Math.sqrt(maxPixels / (base.width * base.height)));
  const viewport = page.getViewport({ scale });

  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport }).promise;
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not render PDF'))), 'image/png'),
  );
  const result: LoadedImage = {
    blob,
    name: baseName(file.name),
    width: canvas.width,
    height: canvas.height,
  };
  canvas.width = canvas.height = 0;
  await doc.destroy();
  return result;
}
