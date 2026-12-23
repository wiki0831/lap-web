// In-browser Cloud Optimized GeoTIFF (COG) encoder.
// Tiled 512×512, north-up, georeferenced in EPSG:3857 via ModelPixelScale +
// ModelTiepoint, so GDAL, QGIS and mobile map apps read it without rotation support.
//
// COG layout: internal overviews halving down to one tile; all IFDs (full
// resolution, its mask, each overview, its mask) before any tile data; tile
// data from the smallest overview to full resolution, as GDAL's COG driver writes it.
//
// Tiles are YCbCr JPEG (like GDAL COMPRESS=JPEG). JPEG has no alpha, so the
// area outside the map is a GDAL-style internal 1-bit mask in a second IFD —
// the same layout `gdal_translate -b 1 -b 2 -b 3 -mask 4` writes.

import type { ExportPlan } from './geo';
import { assembleTiff, FieldType, type Bytes, type Field } from './tiff';

export const TILE = 512;

export type TileContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export interface GeoTiffOptions {
  plan: ExportPlan;
  /**
   * Draw tile (tx, ty) of the level reduced `factor` times (1 = full
   * resolution, 2, 4, … = overviews) onto a transparent TILE×TILE canvas and
   * return its context.
   */
  renderTile: (tx: number, ty: number, factor: number) => TileContext;
  onProgress?: (fraction: number) => void;
}

const JPEG_QUALITY = 0.9;
/** Tiles being compressed at once. */
const CONCURRENCY = 6;
/** Fill for masked-out pixels; white keeps JPEG edges clean. */
const OUTSIDE_FILL = '#fff';

enum Tag {
  NewSubfileType = 254,
  ImageWidth = 256,
  ImageLength = 257,
  BitsPerSample = 258,
  Compression = 259,
  Photometric = 262,
  SamplesPerPixel = 277,
  PlanarConfig = 284,
  Software = 305,
  TileWidth = 322,
  TileLength = 323,
  SampleFormat = 339,
  YCbCrSubsampling = 530,
  ModelPixelScale = 33550,
  ModelTiepoint = 33922,
  GeoKeyDirectory = 34735,
  GeoAsciiParams = 34737,
}

const COMPRESSION_JPEG = 7;
const COMPRESSION_DEFLATE = 8;
const PHOTOMETRIC_MASK = 4;
const PHOTOMETRIC_YCBCR = 6;
const SUBFILE_REDUCED = 1;
const SUBFILE_MASK = 4;

interface EncodedTile {
  image: Bytes;
  mask: Bytes;
}

interface Level {
  factor: number;
  width: number;
  height: number;
  across: number;
  down: number;
  tiles: EncodedTile[];
}

/** Full resolution, then overviews halving until one fits in a single tile. */
function pyramid(plan: ExportPlan): Level[] {
  const levels: Level[] = [];
  for (let factor = 1; ; factor *= 2) {
    const width = Math.ceil(plan.width / factor);
    const height = Math.ceil(plan.height / factor);
    const across = Math.ceil(width / TILE);
    const down = Math.ceil(height / TILE);
    levels.push({ factor, width, height, across, down, tiles: new Array(across * down) });
    if (across === 1 && down === 1) return levels;
  }
}

export async function writeGeoTiff({ plan, renderTile, onProgress }: GeoTiffOptions): Promise<Blob> {
  const levels = pyramid(plan);
  const total = levels.reduce((n, l) => n + l.tiles.length, 0);

  // Tiles share one canvas: encodeTile reads it before its first await, so the
  // next tile can be drawn while earlier ones are still compressing.
  const inFlight = new Set<Promise<void>>();
  let done = 0;
  for (const level of levels) {
    for (let ty = 0; ty < level.down; ty++) {
      for (let tx = 0; tx < level.across; tx++) {
        const index = ty * level.across + tx;
        const job = encodeTile(renderTile(tx, ty, level.factor)).then((tile) => {
          level.tiles[index] = tile;
          onProgress?.(++done / total);
        });
        inFlight.add(job);
        void job.finally(() => inFlight.delete(job));
        if (inFlight.size >= CONCURRENCY) await Promise.race(inFlight);
      }
    }
  }
  await Promise.all(inFlight);

  const ifds = levels.flatMap((level, i) => {
    const images = level.tiles.map((t) => t.image);
    const reduced = i > 0;
    return [
      {
        fields: [...imageFields(level, images, reduced), ...(reduced ? [] : geoFields(plan))],
        tiles: images,
      },
      { fields: maskFields(level, reduced), tiles: level.tiles.map((t) => t.mask) },
    ];
  });
  // IFDs go full resolution first; tile data smallest overview first, each
  // level's imagery before its mask.
  const dataOrder = levels.map((_, i) => i).reverse().flatMap((i) => [2 * i, 2 * i + 1]);
  return assembleTiff(ifds, dataOrder);
}

// ---------------------------------------------------------------- tiles

/** Reads the canvas synchronously, before the first await. */
async function encodeTile(ctx: TileContext): Promise<EncodedTile> {
  const mask = packMask(ctx.getImageData(0, 0, TILE, TILE).data);
  fillBehind(ctx, OUTSIDE_FILL);
  const image = encodeJpeg(ctx); // snapshots the canvas now
  return { image: await image, mask: await deflate(mask) };
}

function fillBehind(ctx: TileContext, color: string) {
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = 'destination-over';
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, TILE, TILE);
  ctx.restore();
}

async function encodeJpeg(ctx: TileContext): Promise<Bytes> {
  const canvas = ctx.canvas;
  const blob =
    canvas instanceof HTMLCanvasElement
      ? await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY))
      : await canvas.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY });
  if (blob?.type !== 'image/jpeg') throw new Error('This browser cannot encode JPEG.');
  return new Uint8Array(await blob.arrayBuffer());
}

async function deflate(data: Bytes): Promise<Bytes> {
  // 'deflate' is zlib-wrapped, which is what TIFF Compression=8 expects.
  const stream = new Blob([data]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** 1 bit per pixel, MSB first, 1 = inside the map. */
function packMask(rgba: Uint8ClampedArray): Bytes {
  const out = new Uint8Array((TILE * TILE) / 8);
  for (let p = 0; p < TILE * TILE; p++) {
    if (rgba[p * 4 + 3] >= 128) out[p >> 3] |= 0x80 >> (p & 7);
  }
  return out;
}

/** Chroma subsampling of a baseline JPEG, read from its SOF header. */
function jpegSubsampling(jpeg: Bytes): [number, number] {
  let i = 2; // skip SOI
  while (i + 4 < jpeg.length && jpeg[i] === 0xff) {
    const marker = jpeg[i + 1];
    if (marker === 0xc0 || marker === 0xc1) {
      if (jpeg[i + 9] !== 3) break;
      const luma = jpeg[i + 11];
      const chroma = jpeg[i + 14];
      return [(luma >> 4) / (chroma >> 4), (luma & 0xf) / (chroma & 0xf)];
    }
    i += 2 + ((jpeg[i + 2] << 8) | jpeg[i + 3]);
  }
  throw new Error('Unexpected JPEG from the browser.');
}

// ---------------------------------------------------------------- tags

const short = (tag: number, ...values: number[]): Field => ({ tag, type: FieldType.SHORT, values });
const long = (tag: number, ...values: number[]): Field => ({ tag, type: FieldType.LONG, values });

interface Size {
  width: number;
  height: number;
}

function layoutFields(plan: Size, compression: number, photometric: number, bits: number[]): Field[] {
  return [
    long(Tag.ImageWidth, plan.width),
    long(Tag.ImageLength, plan.height),
    short(Tag.BitsPerSample, ...bits),
    short(Tag.Compression, compression),
    short(Tag.Photometric, photometric),
    short(Tag.SamplesPerPixel, bits.length),
    short(Tag.PlanarConfig, 1),
    long(Tag.TileWidth, TILE),
    long(Tag.TileLength, TILE),
  ];
}

function imageFields(level: Size, tiles: Bytes[], reduced: boolean): Field[] {
  // Every tile comes from the same encoder; TIFF needs one subsampling for all.
  const [h, v] = jpegSubsampling(tiles[0]);
  if (tiles.some((t) => jpegSubsampling(t).join() !== `${h},${v}`)) {
    throw new Error('Inconsistent JPEG encoding from the browser.');
  }
  return [
    ...(reduced ? [long(Tag.NewSubfileType, SUBFILE_REDUCED)] : []),
    ...layoutFields(level, COMPRESSION_JPEG, PHOTOMETRIC_YCBCR, [8, 8, 8]),
    short(Tag.SampleFormat, 1, 1, 1),
    short(Tag.YCbCrSubsampling, h, v),
    { tag: Tag.Software, type: FieldType.ASCII, values: 'LAP (Locate, Align, Project)' },
  ];
}

function maskFields(level: Size, reduced: boolean): Field[] {
  const subfile = SUBFILE_MASK | (reduced ? SUBFILE_REDUCED : 0);
  return [long(Tag.NewSubfileType, subfile), ...layoutFields(level, COMPRESSION_DEFLATE, PHOTOMETRIC_MASK, [1])];
}

function geoFields(plan: ExportPlan): Field[] {
  const citation = 'WGS 84 / Pseudo-Mercator|';
  return [
    { tag: Tag.ModelPixelScale, type: FieldType.DOUBLE, values: [plan.res, plan.res, 0] },
    { tag: Tag.ModelTiepoint, type: FieldType.DOUBLE, values: [0, 0, 0, plan.minX, plan.maxY, 0] },
    short(
      Tag.GeoKeyDirectory,
      ...[1, 1, 0, 5], // version, revision, minor, key count
      ...[1024, 0, 1, 1], // GTModelType = projected
      ...[1025, 0, 1, 1], // GTRasterType = PixelIsArea
      ...[1026, Tag.GeoAsciiParams, citation.length, 0], // GTCitation
      ...[3072, 0, 1, 3857], // ProjectedCSType = EPSG:3857
      ...[3076, 0, 1, 9001], // ProjLinearUnits = metre
    ),
    { tag: Tag.GeoAsciiParams, type: FieldType.ASCII, values: citation },
  ];
}
