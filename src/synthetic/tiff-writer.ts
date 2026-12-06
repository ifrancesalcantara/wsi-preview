// Minimal little-endian classic TIFF writer (enough for SVS-like pyramids < 4 GB).

export interface TiffImageSpec {
  width: number;
  height: number;
  /** Tiled when set; otherwise striped with `rowsPerStrip`. */
  tileSize?: number;
  rowsPerStrip?: number;
  /** Encoded tiles (row-major) or strips. */
  chunks: Uint8Array[];
  compression: number; // 1 none, 5 LZW, 7 JPEG
  photometric: number; // 2 RGB, 6 YCbCr
  samplesPerPixel?: number;
  description?: string;
  newSubfileType?: number;
}

type Value = { type: 2 | 3 | 4; values: number[] | Uint8Array };

function ascii(text: string): Value {
  const bytes = new TextEncoder().encode(text + '\0');
  return { type: 2, values: bytes };
}

function buildIfd(spec: TiffImageSpec, chunkOffsets: number[], at: number): { bytes: Uint8Array; nextPointer: number } {
  const spp = spec.samplesPerPixel ?? 3;
  const tags = new Map<number, Value>();
  tags.set(254, { type: 4, values: [spec.newSubfileType ?? 0] });
  tags.set(256, { type: 4, values: [spec.width] });
  tags.set(257, { type: 4, values: [spec.height] });
  tags.set(258, { type: 3, values: Array(spp).fill(8) });
  tags.set(259, { type: 3, values: [spec.compression] });
  tags.set(262, { type: 3, values: [spec.photometric] });
  if (spec.description) tags.set(270, ascii(spec.description));
  tags.set(277, { type: 3, values: [spp] });
  tags.set(284, { type: 3, values: [1] });
  const counts = spec.chunks.map((c) => c.length);
  if (spec.tileSize) {
    tags.set(322, { type: 3, values: [spec.tileSize] });
    tags.set(323, { type: 3, values: [spec.tileSize] });
    tags.set(324, { type: 4, values: chunkOffsets });
    tags.set(325, { type: 4, values: counts });
  } else {
    tags.set(273, { type: 4, values: chunkOffsets });
    tags.set(278, { type: 4, values: [spec.rowsPerStrip ?? spec.height] });
    tags.set(279, { type: 4, values: counts });
  }
  if (spec.compression === 7 && spec.photometric === 6) tags.set(530, { type: 3, values: [2, 2] });

  const sorted = [...tags.entries()].sort((a, b) => a[0] - b[0]);
  const tableSize = 2 + sorted.length * 12 + 4;
  const extra: Uint8Array[] = [];
  let extraSize = 0;
  const table = new Uint8Array(tableSize);
  const view = new DataView(table.buffer);
  view.setUint16(0, sorted.length, true);
  sorted.forEach(([tag, value], i) => {
    const p = 2 + i * 12;
    const size = value.type === 2 ? 1 : value.type === 3 ? 2 : 4;
    const count = value.values.length;
    view.setUint16(p, tag, true);
    view.setUint16(p + 2, value.type, true);
    view.setUint32(p + 4, count, true);
    const data = new Uint8Array(count * size);
    const dv = new DataView(data.buffer);
    for (let k = 0; k < count; k++) {
      const v = value.values[k];
      if (size === 1) dv.setUint8(k, v);
      else if (size === 2) dv.setUint16(k * 2, v, true);
      else dv.setUint32(k * 4, v, true);
    }
    if (data.length <= 4) {
      table.set(data, p + 8);
    } else {
      view.setUint32(p + 8, at + tableSize + extraSize, true);
      extra.push(data);
      extraSize += data.length + (data.length % 2);
      if (data.length % 2) extra.push(new Uint8Array(1));
    }
  });
  const bytes = new Uint8Array(tableSize + extraSize);
  bytes.set(table);
  let pos = tableSize;
  for (const e of extra) {
    bytes.set(e, pos);
    pos += e.length;
  }
  return { bytes, nextPointer: tableSize - 4 };
}

/** Serialises images (first = level 0) into TIFF file parts, ready for `new Blob(parts)`. */
export function writeTiff(images: TiffImageSpec[]): Uint8Array[] {
  const header = Uint8Array.of(0x49, 0x49, 42, 0, 0, 0, 0, 0);
  const parts: Uint8Array[] = [header];
  let pos = header.length;
  const ifds: { bytes: Uint8Array; nextPointer: number; at: number }[] = [];
  for (const image of images) {
    const offsets: number[] = [];
    for (const chunk of image.chunks) {
      offsets.push(pos);
      parts.push(chunk);
      pos += chunk.length;
    }
    if (pos % 2) {
      parts.push(new Uint8Array(1));
      pos++;
    }
    const ifd = buildIfd(image, offsets, pos);
    ifds.push({ ...ifd, at: pos });
    parts.push(ifd.bytes);
    pos += ifd.bytes.length;
  }
  if (pos > 0xffffffff) throw new Error('Synthetic TIFF would exceed 4 GB');
  new DataView(header.buffer).setUint32(4, ifds[0].at, true);
  ifds.forEach((ifd, i) => {
    new DataView(ifd.bytes.buffer).setUint32(ifd.nextPointer, ifds[i + 1]?.at ?? 0, true);
  });
  return parts;
}
