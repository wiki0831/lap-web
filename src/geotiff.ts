// Minimal in-browser GeoTIFF writer.
// Output: tiled (512x512), Deflate + horizontal predictor, 8-bit RGB or RGBA
// (unassociated alpha), georeferenced in EPSG:3857 via ModelPixelScale +
// ModelTiepoint. North-up, so any GIS / Avenza / QGIS / GDAL can read it.

import type { ExportPlan } from './geo';

export const TILE = 512;

export interface GeoTiffOptions {
  plan: ExportPlan;
  /** 4 = keep transparency outside the map, 3 = flatten onto white. */
  channels: 3 | 4;
  /** Render one RGBA tile (TILE x TILE) for tile column/row. */
  renderTile: (tx: number, ty: number) => Uint8ClampedArray;
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
}

const SHORT = 3;
const LONG = 4;
const DOUBLE = 12;
const ASCII = 2;
const TYPE_SIZE: Record<number, number> = { [ASCII]: 1, [SHORT]: 2, [LONG]: 4, [DOUBLE]: 8 };

interface Entry {
  tag: number;
  type: number;
  values: number[] | string;
}

type Bytes = Uint8Array<ArrayBuffer>;

async function deflate(data: Bytes): Promise<Bytes> {
  // 'deflate' = zlib-wrapped, which is what TIFF Compression=8 expects.
  const stream = new Blob([data]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function packTile(rgba: Uint8ClampedArray, channels: 3 | 4): Bytes {
  const n = TILE * TILE;
  const out = new Uint8Array(n * channels);
  if (channels === 4) {
    out.set(rgba);
  } else {
    for (let i = 0, j = 0; i < n; i++, j += 3) {
      out[j] = rgba[i * 4];
      out[j + 1] = rgba[i * 4 + 1];
      out[j + 2] = rgba[i * 4 + 2];
    }
  }
  // Horizontal differencing predictor (Predictor=2), per row, per sample.
  const row = TILE * channels;
  for (let y = 0; y < TILE; y++) {
    const start = y * row;
    for (let i = start + row - 1; i >= start + channels; i--) {
      out[i] = (out[i] - out[i - channels]) & 0xff;
    }
  }
  return out;
}

export async function writeGeoTiff(opts: GeoTiffOptions): Promise<Blob> {
  const { plan, channels, renderTile, onProgress, signal } = opts;
  const across = Math.ceil(plan.width / TILE);
  const down = Math.ceil(plan.height / TILE);
  const total = across * down;
  const tiles: Bytes[] = new Array(total);

  // Render sequentially (shared canvas), compress concurrently.
  const inFlight = new Set<Promise<void>>();
  let done = 0;
  for (let ty = 0; ty < down; ty++) {
    for (let tx = 0; tx < across; tx++) {
      if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError');
      const index = ty * across + tx;
      const packed = packTile(renderTile(tx, ty), channels);
      const job = deflate(packed).then((bytes) => {
        tiles[index] = bytes;
        done++;
        onProgress?.(done / total);
      });
      inFlight.add(job);
      job.finally(() => inFlight.delete(job));
      if (inFlight.size >= 6) await Promise.race(inFlight);
    }
  }
  await Promise.all(inFlight);

  const geoAscii = 'WGS 84 / Pseudo-Mercator|';
  const geoKeys = [
    1, 1, 0, 5, // version, revision, minor, key count
    1024, 0, 1, 1, // GTModelType = Projected
    1025, 0, 1, 1, // GTRasterType = PixelIsArea
    1026, 34737, geoAscii.length, 0, // GTCitation
    3072, 0, 1, 3857, // ProjectedCSType = EPSG:3857
    3076, 0, 1, 9001, // ProjLinearUnits = metre
  ];

  const entries: Entry[] = [
    { tag: 256, type: LONG, values: [plan.width] },
    { tag: 257, type: LONG, values: [plan.height] },
    { tag: 258, type: SHORT, values: new Array(channels).fill(8) },
    { tag: 259, type: SHORT, values: [8] }, // Deflate
    { tag: 262, type: SHORT, values: [2] }, // RGB
    { tag: 277, type: SHORT, values: [channels] },
    { tag: 284, type: SHORT, values: [1] }, // chunky
    { tag: 305, type: ASCII, values: 'lap-web georeferencer' },
    { tag: 317, type: SHORT, values: [2] }, // horizontal predictor
    { tag: 322, type: LONG, values: [TILE] },
    { tag: 323, type: LONG, values: [TILE] },
    { tag: 324, type: LONG, values: new Array(total).fill(0) }, // filled below
    { tag: 325, type: LONG, values: tiles.map((t) => t.length) },
    ...(channels === 4 ? [{ tag: 338, type: SHORT, values: [2] }] : []), // unassociated alpha
    { tag: 339, type: SHORT, values: new Array(channels).fill(1) },
    { tag: 33550, type: DOUBLE, values: [plan.res, plan.res, 0] },
    { tag: 33922, type: DOUBLE, values: [0, 0, 0, plan.minX, plan.maxY, 0] },
    { tag: 34735, type: SHORT, values: geoKeys },
    { tag: 34737, type: ASCII, values: geoAscii },
  ];

  const byteLength = (e: Entry) =>
    (typeof e.values === 'string' ? e.values.length + 1 : e.values.length) * TYPE_SIZE[e.type];

  // Layout: header | IFD | out-of-line values | tile data
  const ifdOffset = 8;
  const ifdSize = 2 + entries.length * 12 + 4;
  let cursor = ifdOffset + ifdSize;
  const extraOffsets = new Map<Entry, number>();
  for (const e of entries) {
    const len = byteLength(e);
    if (len > 4) {
      cursor += cursor % 2; // word-align
      extraOffsets.set(e, cursor);
      cursor += len;
    }
  }
  cursor += cursor % 2;
  const headerSize = cursor;

  let dataOffset = headerSize;
  const offsets = entries.find((e) => e.tag === 324)!.values as number[];
  for (let i = 0; i < total; i++) {
    offsets[i] = dataOffset;
    dataOffset += tiles[i].length;
  }
  if (dataOffset > 0xffffffff) {
    throw new Error('Output is larger than 4 GB. Lower the export resolution.');
  }

  const head = new ArrayBuffer(headerSize);
  const view = new DataView(head);
  const bytes = new Uint8Array(head);
  view.setUint16(0, 0x4949, true); // "II" little-endian
  view.setUint16(2, 42, true);
  view.setUint32(4, ifdOffset, true);

  const writeValues = (e: Entry, at: number) => {
    if (typeof e.values === 'string') {
      for (let i = 0; i < e.values.length; i++) bytes[at + i] = e.values.charCodeAt(i);
      bytes[at + e.values.length] = 0;
      return;
    }
    const size = TYPE_SIZE[e.type];
    e.values.forEach((v, i) => {
      const o = at + i * size;
      if (e.type === SHORT) view.setUint16(o, v, true);
      else if (e.type === LONG) view.setUint32(o, v, true);
      else view.setFloat64(o, v, true);
    });
  };

  view.setUint16(ifdOffset, entries.length, true);
  entries.forEach((e, i) => {
    const o = ifdOffset + 2 + i * 12;
    const count = typeof e.values === 'string' ? e.values.length + 1 : e.values.length;
    view.setUint16(o, e.tag, true);
    view.setUint16(o + 2, e.type, true);
    view.setUint32(o + 4, count, true);
    const extra = extraOffsets.get(e);
    if (extra !== undefined) {
      view.setUint32(o + 8, extra, true);
      writeValues(e, extra);
    } else {
      writeValues(e, o + 8);
    }
  });
  view.setUint32(ifdOffset + 2 + entries.length * 12, 0, true); // no next IFD

  return new Blob([head, ...tiles], { type: 'image/tiff' });
}
