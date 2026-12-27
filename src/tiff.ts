// Generic little-endian TIFF assembler: lays out one or more tiled IFDs
// (image file directories), all before any tile data.

export enum FieldType {
  ASCII = 2,
  SHORT = 3,
  LONG = 4,
  DOUBLE = 12,
}

const TYPE_SIZE: Record<FieldType, number> = {
  [FieldType.ASCII]: 1,
  [FieldType.SHORT]: 2,
  [FieldType.LONG]: 4,
  [FieldType.DOUBLE]: 8,
};

export type Bytes = Uint8Array<ArrayBuffer>;

export interface Field {
  tag: number;
  type: FieldType;
  values: number[] | string;
}

export interface Ifd {
  /** All fields except TileOffsets/TileByteCounts, which are added here. */
  fields: Field[];
  tiles: Bytes[];
}

/** NewSubfileType bits and the transparency-mask PhotometricInterpretation. */
export const SUBFILE_REDUCED = 1;
export const SUBFILE_MASK = 4;
export const PHOTOMETRIC_MASK = 4;

const TILE_OFFSETS = 324;
const TILE_BYTE_COUNTS = 325;
const MAX_CLASSIC_TIFF = 0xffffffff;

/** `dataOrder`: the order the IFDs' tile data is written in (indices into `ifds`). */
export function assembleTiff(ifds: Ifd[], dataOrder = ifds.map((_, i) => i)): Blob {
  // Complete each IFD with its tile index; tags must be in ascending order.
  const directories = ifds.map((ifd) => {
    const offsets: Field = { tag: TILE_OFFSETS, type: FieldType.LONG, values: ifd.tiles.map(() => 0) };
    const counts: Field = { tag: TILE_BYTE_COUNTS, type: FieldType.LONG, values: ifd.tiles.map((t) => t.length) };
    const fields = [...ifd.fields, offsets, counts].sort((a, b) => a.tag - b.tag);
    return { fields, offsets: offsets.values as number[], tiles: ifd.tiles, at: 0, extras: new Map<Field, number>() };
  });

  // Pass 1: positions of directories and out-of-line values.
  let cursor = 8;
  for (const dir of directories) {
    dir.at = cursor;
    cursor += 2 + dir.fields.length * 12 + 4;
    for (const field of dir.fields) {
      const size = byteLength(field);
      if (size <= 4) continue;
      cursor += cursor % 2; // word-align
      dir.extras.set(field, cursor);
      cursor += size;
    }
    cursor += cursor % 2;
  }
  const headerSize = cursor;

  // Pass 2: tile data positions.
  for (const d of dataOrder) {
    directories[d].tiles.forEach((tile, i) => {
      directories[d].offsets[i] = cursor;
      cursor += tile.length;
    });
  }
  if (cursor > MAX_CLASSIC_TIFF) throw new Error('Output is larger than 4 GB. Lower the export resolution.');

  // Write header + directories.
  const head = new ArrayBuffer(headerSize);
  const view = new DataView(head);
  view.setUint16(0, 0x4949, true); // "II": little-endian
  view.setUint16(2, 42, true);
  view.setUint32(4, directories[0].at, true);

  directories.forEach((dir, d) => {
    view.setUint16(dir.at, dir.fields.length, true);
    dir.fields.forEach((field, i) => {
      const entry = dir.at + 2 + i * 12;
      view.setUint16(entry, field.tag, true);
      view.setUint16(entry + 2, field.type, true);
      view.setUint32(entry + 4, valueCount(field), true);
      const extra = dir.extras.get(field);
      if (extra !== undefined) view.setUint32(entry + 8, extra, true);
      writeValues(view, field, extra ?? entry + 8);
    });
    const next = directories[d + 1]?.at ?? 0;
    view.setUint32(dir.at + 2 + dir.fields.length * 12, next, true);
  });

  return new Blob([head, ...dataOrder.flatMap((d) => directories[d].tiles)], { type: 'image/tiff' });
}

function valueCount(field: Field) {
  return typeof field.values === 'string' ? field.values.length + 1 : field.values.length;
}

function byteLength(field: Field) {
  return valueCount(field) * TYPE_SIZE[field.type];
}

function writeValues(view: DataView, field: Field, at: number) {
  if (typeof field.values === 'string') {
    for (let i = 0; i < field.values.length; i++) view.setUint8(at + i, field.values.charCodeAt(i));
    view.setUint8(at + field.values.length, 0);
    return;
  }
  const size = TYPE_SIZE[field.type];
  field.values.forEach((v, i) => {
    const o = at + i * size;
    if (field.type === FieldType.SHORT) view.setUint16(o, v, true);
    else if (field.type === FieldType.LONG) view.setUint32(o, v, true);
    else view.setFloat64(o, v, true);
  });
}
