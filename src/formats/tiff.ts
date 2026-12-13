import { SlideError } from '../errors';
import type { RandomAccessSource } from '../source';
import type { Codec, EncodedTile, Photometric, Slide, SlideFormat, SlideLevel, SlideMetadata, TiledImage } from '../types';

// TIFF / BigTIFF reader focused on pyramidal whole-slide images.
// Only IFD headers and the offset tables that are actually needed get read; large
// offset arrays (level 0 can have >100k tiles) are read one element at a time.

const TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4, 16: 8, 17: 8, 18: 8 };
const EAGER_LIMIT = 4096; // bytes; bigger values are read lazily

const enum Tag {
  NewSubfileType = 254,
  ImageWidth = 256,
  ImageLength = 257,
  BitsPerSample = 258,
  Compression = 259,
  Photometric = 262,
  ImageDescription = 270,
  Make = 271,
  StripOffsets = 273,
  SamplesPerPixel = 277,
  RowsPerStrip = 278,
  StripByteCounts = 279,
  PlanarConfiguration = 284,
  Software = 305,
  Predictor = 317,
  TileWidth = 322,
  TileLength = 323,
  TileOffsets = 324,
  TileByteCounts = 325,
  SubIFDs = 330,
  JPEGTables = 347,
  XResolution = 282,
  ResolutionUnit = 296,
  NdpiFormatFlag = 65420,
  NdpiSourceLens = 65421,
  NdpiMcuStarts = 65426,
}

interface Entry {
  tag: number;
  type: number;
  count: number;
  /** File offset of the value (or of the inline value inside the IFD). */
  valueOffset: number;
  /** Decoded values when small enough to be read eagerly. */
  values?: number[];
  bytes?: Uint8Array;
}

interface Ifd {
  index: number;
  entries: Map<number, Entry>;
  next: number;
}

export function isTiff(head: Uint8Array): boolean {
  if (head.length < 4) return false;
  const ii = head[0] === 0x49 && head[1] === 0x49 && (head[2] === 42 || head[2] === 43) && head[3] === 0;
  const mm = head[0] === 0x4d && head[1] === 0x4d && head[2] === 0 && (head[3] === 42 || head[3] === 43);
  return ii || mm;
}

class TiffReader {
  readonly little: boolean;
  readonly big: boolean;
  constructor(
    readonly source: RandomAccessSource,
    head: Uint8Array,
  ) {
    this.little = head[0] === 0x49;
    this.big = new DataView(head.buffer, head.byteOffset).getUint16(2, this.little) === 43;
  }

  private view(bytes: Uint8Array) {
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  readNumber(view: DataView, pos: number, type: number): number {
    const le = this.little;
    switch (type) {
      case 1: case 2: case 7: return view.getUint8(pos);
      case 6: return view.getInt8(pos);
      case 3: return view.getUint16(pos, le);
      case 8: return view.getInt16(pos, le);
      case 4: case 13: return view.getUint32(pos, le);
      case 9: return view.getInt32(pos, le);
      case 5: return view.getUint32(pos, le) / (view.getUint32(pos + 4, le) || 1);
      case 10: return view.getInt32(pos, le) / (view.getInt32(pos + 4, le) || 1);
      case 11: return view.getFloat32(pos, le);
      case 12: return view.getFloat64(pos, le);
      case 16: case 18: return Number(view.getBigUint64(pos, le));
      case 17: return Number(view.getBigInt64(pos, le));
      default: return 0;
    }
  }

  async firstIfdOffset(signal?: AbortSignal): Promise<number> {
    const header = await this.source.read(0, 16, signal);
    const view = this.view(header);
    return this.big ? Number(view.getBigUint64(8, this.little)) : view.getUint32(4, this.little);
  }

  async readIfd(offset: number, index: number, signal?: AbortSignal): Promise<Ifd> {
    const countSize = this.big ? 8 : 2;
    const entrySize = this.big ? 20 : 12;
    const pointerSize = this.big ? 8 : 4;
    const countBytes = await this.source.read(offset, countSize, signal);
    if (countBytes.length < countSize) throw new SlideError('INVALID_FILE', `Truncated TIFF (IFD at ${offset})`);
    const countView = this.view(countBytes);
    const count = this.big ? Number(countView.getBigUint64(0, this.little)) : countView.getUint16(0, this.little);
    if (count === 0 || count > 10000) throw new SlideError('INVALID_FILE', `Corrupt TIFF IFD at ${offset}`);
    const tableLength = count * entrySize + pointerSize;
    const table = await this.source.read(offset + countSize, tableLength, signal);
    if (table.length < tableLength) throw new SlideError('INVALID_FILE', `Truncated TIFF (IFD at ${offset})`);
    const view = this.view(table);
    const entries = new Map<number, Entry>();
    const pending: Promise<void>[] = [];
    for (let i = 0; i < count; i++) {
      const p = i * entrySize;
      const tag = view.getUint16(p, this.little);
      const type = view.getUint16(p + 2, this.little);
      const typeSize = TYPE_SIZE[type];
      if (!typeSize) continue;
      const n = this.big ? Number(view.getBigUint64(p + 4, this.little)) : view.getUint32(p + 4, this.little);
      const inlineSize = this.big ? 8 : 4;
      const valuePos = p + (this.big ? 12 : 8);
      const byteLength = n * typeSize;
      const valueOffset =
        byteLength <= inlineSize
          ? offset + countSize + valuePos
          : this.big
            ? Number(view.getBigUint64(valuePos, this.little))
            : view.getUint32(valuePos, this.little);
      const entry: Entry = { tag, type, count: n, valueOffset };
      entries.set(tag, entry);
      if (byteLength <= inlineSize) {
        this.decodeInto(entry, table.subarray(valuePos, valuePos + byteLength));
      } else if (byteLength <= EAGER_LIMIT) {
        pending.push(this.source.read(valueOffset, byteLength, signal).then((bytes) => this.decodeInto(entry, bytes)));
      }
    }
    await Promise.all(pending);
    const nextPos = count * entrySize;
    const next = this.big ? Number(view.getBigUint64(nextPos, this.little)) : view.getUint32(nextPos, this.little);
    return { index, entries, next };
  }

  private decodeInto(entry: Entry, bytes: Uint8Array) {
    if (entry.type === 2 || entry.type === 7 || entry.type === 1) {
      entry.bytes = bytes;
      if (entry.type !== 2) entry.values = Array.from(bytes);
      return;
    }
    const view = this.view(bytes);
    const size = TYPE_SIZE[entry.type];
    entry.values = Array.from({ length: entry.count }, (_, i) => this.readNumber(view, i * size, entry.type));
  }

  /** Reads one element of an array value without loading the whole array. */
  async valueAt(entry: Entry, index: number, signal?: AbortSignal): Promise<number> {
    if (entry.values) return entry.values[index];
    const size = TYPE_SIZE[entry.type];
    const bytes = await this.source.read(entry.valueOffset + index * size, size, signal);
    return this.readNumber(this.view(bytes), 0, entry.type);
  }

  async bytesOf(entry: Entry, maxBytes = Infinity, signal?: AbortSignal): Promise<Uint8Array> {
    if (entry.bytes) return entry.bytes;
    const length = Math.min(entry.count * TYPE_SIZE[entry.type], maxBytes);
    return this.source.read(entry.valueOffset, length, signal);
  }

  async stringOf(entry: Entry | undefined, maxBytes = 64 * 1024, signal?: AbortSignal): Promise<string> {
    if (!entry) return '';
    const bytes = await this.bytesOf(entry, maxBytes, signal);
    return new TextDecoder('latin1').decode(bytes).replace(/\0+$/, '');
  }
}

const COMPRESSION: Record<number, Codec> = {
  1: 'none',
  5: 'lzw',
  7: 'jpeg',
  8: 'deflate',
  32946: 'deflate',
  33003: 'jpeg2000', // Aperio YCbCr
  33005: 'jpeg2000', // Aperio RGB
  34712: 'jpeg2000',
  34892: 'jpeg', // lossy JPEG (DNG)
  50001: 'webp',
  50002: 'jpegxl',
};

const PHOTOMETRIC: Record<number, Photometric> = { 0: 'miniswhite', 1: 'minisblack', 2: 'rgb', 3: 'palette', 6: 'ycbcr' };

interface ImageInfo {
  ifd: Ifd;
  width: number;
  height: number;
  tiled: boolean;
  tileWidth: number;
  tileHeight: number;
  description: string;
  subfileType: number;
  /** NDPI: a single-strip JPEG cut into tiles at its restart markers. */
  ndpi?: NdpiJpeg;
}

/**
 * NDPI stores each level as one huge JPEG with a restart marker every `interval` MCUs,
 * exactly once per `across`-th of an MCU row, plus a table of where every restart interval
 * starts (McuStarts). Tiles are cut from it as standalone JPEGs: the original header with
 * the size patched, then the chosen intervals, renumbered restart markers in between.
 */
interface NdpiJpeg {
  /** JPEG bytes up to the start of the entropy-coded data (SOI…SOS). */
  header: Uint8Array;
  /** Offset of the SOF marker in `header`. */
  sof: number;
  stripOffset: number;
  stripLength: number;
  starts: Entry;
  mcuWidth: number;
  mcuHeight: number;
  /** Width of a restart interval in pixels. */
  intervalWidth: number;
  /** Restart intervals per MCU row, and MCU rows. */
  across: number;
  rows: number;
  /** Restart intervals per tile, horizontally and vertically. */
  columnsPerTile: number;
  rowsPerTile: number;
}

/** Tile size NDPI levels are cut into (roughly; it is rounded to whole restart intervals). */
const NDPI_TILE_WIDTH = 1024;
const NDPI_TILE_HEIGHT = 512;

async function describeNdpi(reader: TiffReader, ifd: Ifd, width: number, height: number, signal?: AbortSignal): Promise<NdpiJpeg | undefined> {
  const e = ifd.entries;
  const starts = e.get(Tag.NdpiMcuStarts);
  const offsets = e.get(Tag.StripOffsets);
  const lengths = e.get(Tag.StripByteCounts);
  if (!starts || !offsets || !lengths || offsets.count !== 1 || first(e.get(Tag.Compression), 1) !== 7) return undefined;
  const stripOffset = await reader.valueAt(offsets, 0, signal);
  const stripLength = await reader.valueAt(lengths, 0, signal);
  const headerLength = await reader.valueAt(starts, 0, signal);
  if (!headerLength || headerLength > 64 * 1024 || headerLength >= stripLength) return undefined;
  const header = await reader.source.read(stripOffset, headerLength, signal);
  let pos = 2;
  let sof = -1;
  let interval = 0;
  let maxH = 1;
  let maxV = 1;
  while (pos + 4 <= header.length && header[pos] === 0xff) {
    const marker = header[pos + 1];
    const length = (header[pos + 2] << 8) | header[pos + 3];
    if (marker === 0xc0 || marker === 0xc1) {
      sof = pos;
      for (let c = 0; c < header[pos + 9]; c++) {
        const sampling = header[pos + 11 + c * 3];
        maxH = Math.max(maxH, sampling >> 4);
        maxV = Math.max(maxV, sampling & 15);
      }
    }
    if (marker === 0xdd) interval = (header[pos + 4] << 8) | header[pos + 5];
    if (marker === 0xda) break;
    pos += 2 + length;
  }
  const mcuWidth = 8 * maxH;
  const mcuHeight = 8 * maxV;
  const mcusAcross = Math.ceil(width / mcuWidth);
  const rows = Math.ceil(height / mcuHeight);
  if (sof < 0 || !interval || mcusAcross % interval) return undefined;
  const across = mcusAcross / interval;
  if (across * rows !== starts.count) return undefined;
  const intervalWidth = interval * mcuWidth;
  return {
    header,
    sof,
    stripOffset,
    stripLength,
    starts,
    mcuWidth,
    mcuHeight,
    intervalWidth,
    across,
    rows,
    columnsPerTile: Math.min(across, Math.max(1, Math.floor(NDPI_TILE_WIDTH / intervalWidth))),
    rowsPerTile: Math.min(rows, Math.max(1, Math.round(NDPI_TILE_HEIGHT / mcuHeight))),
  };
}

/** Restart-interval tiles of an NDPI level. Reads whole bands of rows (one request) and caches a few. */
function makeNdpiImage(reader: TiffReader, jpeg: NdpiJpeg, base: Omit<EncodedTile, 'data' | 'width' | 'height'>, width: number, height: number): TiledImage {
  const { across, rows, columnsPerTile, rowsPerTile, intervalWidth, mcuHeight, starts, stripOffset, stripLength } = jpeg;
  const count = across * rows;
  const bands = new Map<number, Promise<{ table: number[]; data: Uint8Array; base: number }>>();
  const band = (row: number, signal?: AbortSignal) => {
    let cached = bands.get(row);
    if (!cached) {
      cached = (async () => {
        const firstIndex = row * rowsPerTile * across;
        const lastIndex = Math.min(count, (row + 1) * rowsPerTile * across); // exclusive
        const size = TYPE_SIZE[starts.type];
        const raw = await reader.source.read(starts.valueOffset + firstIndex * size, (lastIndex - firstIndex) * size, signal);
        const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        const table = Array.from({ length: lastIndex - firstIndex }, (_, i) => reader.readNumber(view, i * size, starts.type));
        table.push(lastIndex < count ? await reader.valueAt(starts, lastIndex, signal) : stripLength);
        const data = await reader.source.read(stripOffset + table[0], table[table.length - 1] - table[0], signal);
        return { table, data, base: table[0] };
      })();
      cached.catch(() => bands.delete(row));
      bands.set(row, cached);
      if (bands.size > 4) bands.delete(bands.keys().next().value!);
    }
    return cached;
  };

  return {
    width,
    height,
    tileWidth: columnsPerTile * intervalWidth,
    tileHeight: rowsPerTile * mcuHeight,
    tilesAcross: Math.ceil(across / columnsPerTile),
    tilesDown: Math.ceil(rows / rowsPerTile),
    async readTile(col, row, signal) {
      if (col < 0 || row < 0 || col * columnsPerTile >= across || row * rowsPerTile >= rows) return null;
      const { table, data, base: bandStart } = await band(row, signal);
      const c0 = col * columnsPerTile;
      const c1 = Math.min(across, c0 + columnsPerTile);
      const r1 = Math.min(rows - row * rowsPerTile, rowsPerTile);
      const parts: Uint8Array[] = [];
      let restart = 0;
      for (let r = 0; r < r1; r++) {
        for (let c = c0; c < c1; c++) {
          const i = r * across + c;
          let end = table[i + 1] - bandStart;
          // Drop the stored RSTn / EOI that ends the interval; ours are renumbered below.
          if (data[end - 2] === 0xff && (data[end - 1] & 0xf8) === 0xd0) end -= 2;
          else if (data[end - 2] === 0xff && data[end - 1] === 0xd9) end -= 2;
          if (parts.length) parts.push(Uint8Array.of(0xff, 0xd0 + (restart++ & 7)));
          parts.push(data.subarray(table[i] - bandStart, end));
        }
      }
      const tileWidth = (c1 - c0) * intervalWidth;
      const tileHeight = r1 * mcuHeight;
      const header = jpeg.header.slice();
      header[jpeg.sof + 5] = tileHeight >> 8;
      header[jpeg.sof + 6] = tileHeight & 255;
      header[jpeg.sof + 7] = tileWidth >> 8;
      header[jpeg.sof + 8] = tileWidth & 255;
      parts.unshift(header);
      parts.push(Uint8Array.of(0xff, 0xd9));
      const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let at = 0;
      for (const p of parts) {
        out.set(p, at);
        at += p.length;
      }
      return { ...base, data: out, width: tileWidth, height: tileHeight };
    },
  };
}

function first(entry: Entry | undefined, fallback: number): number {
  return entry?.values?.[0] ?? fallback;
}

async function describe(reader: TiffReader, ifd: Ifd, signal?: AbortSignal): Promise<ImageInfo> {
  const e = ifd.entries;
  const width = first(e.get(Tag.ImageWidth), 0);
  const height = first(e.get(Tag.ImageLength), 0);
  const tiled = e.has(Tag.TileOffsets);
  const ndpi = tiled ? undefined : await describeNdpi(reader, ifd, width, height, signal);
  return {
    ndpi,
    ifd,
    width,
    height,
    tiled,
    tileWidth: tiled ? first(e.get(Tag.TileWidth), width) : ndpi ? ndpi.columnsPerTile * ndpi.intervalWidth : width,
    tileHeight: tiled
      ? first(e.get(Tag.TileLength), height)
      : ndpi
        ? ndpi.rowsPerTile * ndpi.mcuHeight
        : Math.min(first(e.get(Tag.RowsPerStrip), height), height),
    description: await reader.stringOf(e.get(Tag.ImageDescription), 64 * 1024, signal),
    subfileType: first(e.get(Tag.NewSubfileType), 0),
  };
}

function makeImage(reader: TiffReader, info: ImageInfo): TiledImage {
  const e = info.ifd.entries;
  const offsets = e.get(info.tiled ? Tag.TileOffsets : Tag.StripOffsets);
  const counts = e.get(info.tiled ? Tag.TileByteCounts : Tag.StripByteCounts);
  const compression = first(e.get(Tag.Compression), 1);
  const codec = COMPRESSION[compression] ?? `tiff:${compression}`;
  const samplesPerPixel = first(e.get(Tag.SamplesPerPixel), 1);
  const bitsPerSample = first(e.get(Tag.BitsPerSample), 1);
  const photometric = PHOTOMETRIC[first(e.get(Tag.Photometric), samplesPerPixel >= 3 ? 2 : 1)] ?? 'other';
  const planar = first(e.get(Tag.PlanarConfiguration), 1);
  const predictor = first(e.get(Tag.Predictor), 1);
  const tablesEntry = e.get(Tag.JPEGTables);
  let tables: Promise<Uint8Array> | undefined;
  const { width, height, tileWidth, tileHeight } = info;
  if (info.ndpi) return makeNdpiImage(reader, info.ndpi, { codec, samplesPerPixel, bitsPerSample, photometric }, width, height);
  const tilesAcross = Math.ceil(width / tileWidth);
  const tilesDown = Math.ceil(height / tileHeight);

  return {
    width,
    height,
    tileWidth,
    tileHeight,
    tilesAcross,
    tilesDown,
    async readTile(col, row, signal) {
      if (!offsets || !counts) throw new SlideError('INVALID_FILE', 'TIFF image without data offsets');
      if (planar === 2 && samplesPerPixel > 1) {
        throw new SlideError('UNSUPPORTED_CODEC', 'Planar (separate-plane) TIFF images are not supported yet');
      }
      if (col < 0 || row < 0 || col >= tilesAcross || row >= tilesDown) return null;
      const index = row * tilesAcross + col;
      const [offset, length] = await Promise.all([
        reader.valueAt(offsets, index, signal),
        reader.valueAt(counts, index, signal),
      ]);
      if (!length) return null;
      if (tablesEntry && !tables) tables = reader.bytesOf(tablesEntry, Infinity, signal);
      const [data, jpegTables] = await Promise.all([reader.source.read(offset, length, signal), tables]);
      return {
        data,
        codec,
        width: tileWidth,
        // Strips: the last one is shorter. Tiles: always full size (padded).
        height: info.tiled ? tileHeight : Math.min(tileHeight, height - row * tileHeight),
        samplesPerPixel,
        bitsPerSample,
        photometric,
        jpegTables,
        predictor,
      };
    },
  };
}

/**
 * Downsample of `candidate` relative to `main` if it looks like a level of the same
 * pyramid, otherwise undefined.
 */
function levelDownsample(main: ImageInfo, candidate: ImageInfo): number | undefined {
  if (candidate.width > main.width) return undefined;
  const ratio = main.width / candidate.width;
  const expectedHeight = main.height / ratio;
  if (Math.abs(candidate.height - expectedHeight) <= Math.max(2, expectedHeight * 0.03)) return ratio;
  // Some vendors (Philips) pad every level to whole tiles: try the nearby powers of two.
  if (candidate.tiled && main.tiled) {
    const pad = (n: number, tile: number) => Math.ceil(n / tile) * tile;
    // Padding shrinks the apparent ratio, so the true downsample can be several powers above it.
    for (let k = Math.floor(Math.log2(ratio)); k <= Math.ceil(Math.log2(ratio)) + 3; k++) {
      const d = 2 ** k;
      if (pad(main.width / d, candidate.tileWidth) === candidate.width && pad(main.height / d, candidate.tileHeight) === candidate.height) {
        return d;
      }
    }
  }
  return undefined;
}

function associatedName(info: ImageInfo): string | undefined {
  const d = info.description.toLowerCase();
  // Aperio "label 387x463", Ventana "Label_Image", "Thumbnail"…
  if (/(^|[^a-z])label/.test(d)) return 'label';
  if (/(^|[^a-z])(macro|overview)/.test(d)) return 'macro';
  if (/(^|[^a-z])thumb/.test(d)) return 'thumbnail';
  return undefined;
}

interface ScnImage {
  /** IFD indices of the pyramid, largest first (first channel / focal plane only). */
  ifds: number[];
  /** Overview of the whole glass slide rather than a scanned tissue region. */
  macro: boolean;
  /** Fluorescence: IFD per channel, for each entry of `ifds`. Empty for brightfield. */
  channels: number[][];
  /** Display colour of each channel ('#rrggbb'). */
  colors: string[];
}

const FALLBACK_CHANNEL_COLORS = ['#0000ff', '#00ff00', '#ff0000', '#ffff00', '#ff00ff', '#00ffff'];

/** Parses the Leica SCN XML: one <image> per macro or tissue region, each with its own pyramid. */
function parseScn(xml: string): ScnImage[] {
  const attr = (tag: string, name: string) => Number(new RegExp(`\\b${name}="(-?\\d+)"`).exec(tag)?.[1] ?? NaN);
  const collection = /<collection\b[^>]*>/.exec(xml)?.[0] ?? '';
  const images: ScnImage[] = [];
  for (const [, body] of xml.matchAll(/<image\b[^>]*>([\s\S]*?)<\/image>/g)) {
    const view = /<view\b[^>]*>/.exec(body)?.[0] ?? '';
    const byRes = new Map<number, Map<number, number>>();
    for (const [dim] of body.matchAll(/<dimension\b[^>]*>/g)) {
      if ((attr(dim, 'z') || 0) !== 0) continue;
      const r = attr(dim, 'r') || 0;
      const c = attr(dim, 'c') || 0;
      if (!byRes.has(r)) byRes.set(r, new Map());
      if (!byRes.get(r)!.has(c)) byRes.get(r)!.set(c, attr(dim, 'ifd'));
    }
    const resolutions = [...byRes.entries()].sort((a, b) => a[0] - b[0]).map(([, byChannel]) => byChannel);
    const ifds = resolutions.map((byChannel) => byChannel.get(0) ?? NaN);
    if (!ifds.length || ifds.some(Number.isNaN)) continue;
    const channelCount = Math.max(...resolutions.map((byChannel) => byChannel.size));
    const channels =
      channelCount > 1
        ? resolutions.map((byChannel) => [...byChannel.entries()].sort((a, b) => a[0] - b[0]).map(([, ifd]) => ifd))
        : [];
    const colors: string[] = [];
    for (const [tag] of body.matchAll(/<channel\b[^>]*>/g)) {
      const index = attr(tag, 'index');
      const rgb = /\brgb="(#[0-9a-fA-F]{6})"/.exec(tag)?.[1];
      if (index >= 0 && rgb) colors[index] = rgb;
    }
    for (let c = 0; c < channelCount; c++) colors[c] ??= FALLBACK_CHANNEL_COLORS[c % FALLBACK_CHANNEL_COLORS.length];
    const macro =
      attr(view, 'offsetX') === 0 && attr(view, 'offsetY') === 0 &&
      attr(view, 'sizeX') === attr(collection, 'sizeX') && attr(view, 'sizeY') === attr(collection, 'sizeY');
    images.push({ ifds, macro, channels, colors });
  }
  return images;
}

function parseAperio(description: string, metadata: SlideMetadata) {
  const [, ...pairs] = description.split('|');
  for (const pair of pairs) {
    const [key, ...rest] = pair.split('=');
    if (!rest.length) continue;
    metadata.properties[key.trim()] = rest.join('=').trim();
  }
  const mpp = Number(metadata.properties.MPP);
  const mag = Number(metadata.properties.AppMag);
  if (mpp > 0) metadata.mpp = mpp;
  if (mag > 0) metadata.magnification = mag;
}

export async function openTiff(source: RandomAccessSource, head: Uint8Array, signal?: AbortSignal): Promise<Slide> {
  const reader = new TiffReader(source, head);
  if (!reader.big && source.size > 0xffffffff && /\.ndpi$/i.test(source.name)) {
    // NDPI keeps the classic 32-bit TIFF layout and stores the high offset bits elsewhere.
    throw new SlideError('UNSUPPORTED_FORMAT', `${source.name}: NDPI files larger than 4 GB are not supported yet`);
  }
  const ifds: Ifd[] = [];
  const seen = new Set<number>();
  let offset = await reader.firstIfdOffset(signal);
  while (offset && !seen.has(offset) && ifds.length < 1024) {
    seen.add(offset);
    const ifd = await reader.readIfd(offset, ifds.length, signal);
    ifds.push(ifd);
    offset = ifd.next;
  }
  if (!ifds.length) throw new SlideError('INVALID_FILE', `${source.name}: TIFF without images`);

  const infos = await Promise.all(ifds.map((ifd) => describe(reader, ifd, signal)));
  const first = infos[0];
  const make = await reader.stringOf(first.ifd.entries.get(Tag.Make), 256, signal);
  const software = await reader.stringOf(first.ifd.entries.get(Tag.Software), 256, signal);

  let format: SlideFormat = 'tiff';
  if (first.description.startsWith('Aperio')) format = 'svs';
  else if (first.description.includes('<OME')) format = 'ome-tiff';
  else if (make.startsWith('Hamamatsu') || first.ifd.entries.has(Tag.NdpiFormatFlag)) format = 'ndpi';
  else if (software.startsWith('Philips')) format = 'philips-tiff';

  const metadata: SlideMetadata = { properties: {} };
  if (make) metadata.vendor = make;
  if (format === 'svs') {
    metadata.vendor = 'Aperio';
    parseAperio(first.description, metadata);
  }

  const scn = first.description.includes('<scn') ? parseScn(first.description) : [];
  if (scn.some((image) => !image.macro)) {
    // Leica SCN: several tissue regions, each a separate pyramid. Preview the largest one.
    metadata.vendor ??= 'Leica';
    const area = (image: ScnImage) => infos[image.ifds[0]].width * infos[image.ifds[0]].height;
    const regions = scn.filter((image) => !image.macro && infos[image.ifds[0]]).sort((a, b) => area(b) - area(a));
    const mainInfo = infos[regions[0].ifds[0]];
    const associated: Record<string, TiledImage> = {};
    for (const [i, image] of scn.filter((image) => image.macro).entries()) {
      if (infos[image.ifds[0]]) associated[i === 0 ? 'macro' : `macro-${i + 1}`] = makeImage(reader, infos[image.ifds[0]]);
    }
    for (const [i, region] of regions.slice(1).entries()) {
      // A preview-sized level of the region, not its full resolution.
      const ifds = region.ifds.filter((ifd) => infos[ifd]);
      const small = [...ifds].reverse().find((ifd) => Math.max(infos[ifd].width, infos[ifd].height) >= 512) ?? ifds[0];
      associated[`region-${i + 2}`] = makeImage(reader, infos[small]);
    }
    const region = regions[0];
    const levels: SlideLevel[] = region.ifds
      .map((ifd, r) => ({ ifd, r }))
      .filter(({ ifd }) => infos[ifd])
      .map(({ ifd, r }, index) => {
        const channelIfds = region.channels[r]?.filter((c) => infos[c]) ?? [];
        const channels = channelIfds.length > 1
          ? channelIfds.map((c, i) => ({ image: makeImage(reader, infos[c]), color: region.colors[i] }))
          : undefined;
        return { ...makeImage(reader, infos[ifd]), index, downsample: mainInfo.width / infos[ifd].width, channels };
      });
    return { format: 'leica-scn', width: mainInfo.width, height: mainInfo.height, levels, associated, metadata, files: [source.name] };
  }

  // The main image is the first one, unless a bigger tiled image comes later
  // (Ventana BIF and Leica SCN store the label / overview first).
  const subIfdEntry = first.ifd.entries.get(Tag.SubIFDs);
  const main = subIfdEntry
    ? first
    : infos.reduce((best, info) =>
        info.tiled && (!best.tiled || info.width * info.height > best.width * best.height) && !associatedName(info) ? info : best,
      first);

  // Pyramid candidates: OME-style SubIFDs of the first image, or the main IFD chain.
  const levelInfos: ImageInfo[] = [main];
  const downsamples = new Map<ImageInfo, number>([[main, 1]]);
  const associated: Record<string, TiledImage> = {};
  if (subIfdEntry) {
    const subOffsets: number[] = [];
    for (let i = 0; i < subIfdEntry.count; i++) subOffsets.push(await reader.valueAt(subIfdEntry, i, signal));
    for (const [i, sub] of subOffsets.entries()) {
      const ifd = await reader.readIfd(sub, 1000 + i, signal);
      const info = await describe(reader, ifd, signal);
      levelInfos.push(info);
      downsamples.set(info, levelDownsample(main, info) ?? main.width / info.width);
    }
  }

  for (const info of infos) {
    if (info === main) continue;
    const lens = info.ifd.entries.get(Tag.NdpiSourceLens)?.values?.[0];
    if (format === 'ndpi' && lens !== undefined && lens <= 0) {
      if (lens === -1) associated.macro ??= makeImage(reader, info);
      continue;
    }
    if (info.subfileType & 4) continue; // transparency mask
    const name = associatedName(info);
    if (name) {
      associated[name] ??= makeImage(reader, info);
      continue;
    }
    const downsample = levelDownsample(main, info);
    if (downsample !== undefined && info.width === main.width) continue; // another focal plane / channel
    if (downsample !== undefined && info.tiled === main.tiled) {
      // With SubIFDs the main chain holds other planes/channels, not levels.
      if (!subIfdEntry) {
        levelInfos.push(info);
        downsamples.set(info, downsample);
      }
    } else if (downsample !== undefined) {
      // e.g. the striped thumbnail Aperio stores right after level 0
      associated.thumbnail ??= makeImage(reader, info);
    } else if (!subIfdEntry) {
      associated[`image-${info.ifd.index}`] = makeImage(reader, info);
    }
  }

  if (!metadata.mpp) {
    // Plain TIFF resolution tags (NDPI and others): pixels per centimetre or per inch.
    const resolution = main.ifd.entries.get(Tag.XResolution)?.values?.[0];
    const unit = main.ifd.entries.get(Tag.ResolutionUnit)?.values?.[0] ?? 2;
    const mpp = resolution && (unit === 3 ? 1e4 / resolution : unit === 2 ? 25400 / resolution : undefined);
    // Ignore the 72/96 dpi defaults of generic writers: slides are well under 20 µm/px.
    if (mpp && mpp > 0.05 && mpp < 20) metadata.mpp = mpp;
  }

  // Largest first, drop duplicates (NDPI focal planes, multi-channel OME planes).
  const size = (info: ImageInfo) => downsamples.get(info) ?? main.width / info.width;
  levelInfos.sort((a, b) => size(a) - size(b) || b.width - a.width);
  const unique = levelInfos.filter(
    (info, i) => i === 0 || (info.width !== levelInfos[i - 1].width || info.height !== levelInfos[i - 1].height) && size(info) !== size(levelInfos[i - 1]),
  );
  const levels: SlideLevel[] = unique.map((info, index) => ({
    ...makeImage(reader, info),
    index,
    downsample: downsamples.get(info) ?? main.width / info.width,
  }));

  return {
    format,
    width: main.width,
    height: main.height,
    levels,
    associated,
    metadata,
    files: [source.name],
  };
}
