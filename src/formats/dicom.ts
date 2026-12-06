import { SlideError } from '../errors';
import type { RandomAccessSource } from '../source';
import type { Codec, EncodedTile, Photometric, Slide, SlideLevel, SlideMetadata, TiledImage } from '../types';

// Minimal DICOM Part 10 reader for VL Whole Slide Microscopy images (one file per
// pyramid level, plus LABEL / OVERVIEW / THUMBNAIL instances). Only the header up to
// Pixel Data is parsed; frames are located lazily.

export function isDicom(head: Uint8Array): boolean {
  return head.length >= 132 && head[128] === 0x44 && head[129] === 0x49 && head[130] === 0x43 && head[131] === 0x4d;
}

const LONG_VRS = new Set(['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'UC', 'UN', 'UR', 'UT', 'SV', 'UV']);
// Sequences we need to descend into when the transfer syntax is implicit VR.
const SEQUENCE_TAGS = new Set(['52009229', '52009230', '0048021A', '00289110', '00480105']);

const PIXEL_DATA = '7FE00010';
const ITEM = 0xfffee000;
const ITEM_END = 0xfffee00d;
const SEQUENCE_END = 0xfffee0dd;

type Dataset = Map<string, Element>;
interface Element {
  vr: string;
  bytes?: Uint8Array;
  items?: Dataset[];
}

const PER_FRAME = '52009230';
/** Binary values bigger than this (ICC profiles, thumbnails…) are skipped, never read. */
const SKIP_VALUES_OVER = 64 * 1024;

/** A sliding window over the file: header parsing reads it in chunks, at any offset. */
class Window {
  private base = 0;
  private bytes: Uint8Array = new Uint8Array(0);
  private view = new DataView(this.bytes.buffer);
  constructor(
    readonly source: RandomAccessSource,
    private readonly signal?: AbortSignal,
  ) {}
  async ensure(pos: number, n: number): Promise<void> {
    if (pos >= this.base && pos + n <= this.base + this.bytes.length) return;
    if (pos + n > this.source.size) throw new SlideError('INVALID_FILE', `${this.source.name}: truncated DICOM`);
    const length = Math.min(Math.max(n, 64 * 1024), this.source.size - pos);
    this.bytes = await this.source.read(pos, length, this.signal);
    this.base = pos;
    this.view = new DataView(this.bytes.buffer, this.bytes.byteOffset, this.bytes.byteLength);
  }
  u8(pos: number) {
    return this.bytes[pos - this.base];
  }
  u16(pos: number) {
    return this.view.getUint16(pos - this.base, true);
  }
  u32(pos: number) {
    return this.view.getUint32(pos - this.base, true);
  }
  copy(pos: number, n: number) {
    return this.bytes.slice(pos - this.base, pos - this.base + n);
  }
}

interface ParseContext {
  explicit: boolean;
  pixelData?: { offset: number; length: number | undefined };
  /** Per-frame functional groups, located but not parsed (can be MBs on big levels). */
  perFrame?: { offset: number; length: number; explicit: boolean };
}

function tagKey(group: number, element: number): string {
  return ((group << 16) | element).toString(16).toUpperCase().padStart(8, '0');
}

async function parseItems(w: Window, pos: number, length: number, explicit: boolean, ctx: ParseContext): Promise<{ items: Dataset[]; pos: number }> {
  const items: Dataset[] = [];
  const end = length === 0xffffffff ? Infinity : pos + length;
  while (pos < end) {
    await w.ensure(pos, 8);
    const tag = ((w.u16(pos) << 16) | w.u16(pos + 2)) >>> 0;
    const itemLength = w.u32(pos + 4);
    pos += 8;
    if (tag === SEQUENCE_END) break;
    if (tag !== ITEM) throw new SlideError('INVALID_FILE', `${w.source.name}: malformed DICOM sequence`);
    const item: Dataset = new Map();
    if (itemLength === 0xffffffff) {
      pos = await parseDataset(w, pos, Infinity, explicit, false, item, ctx);
      pos += 8; // item delimiter
    } else {
      await parseDataset(w, pos, pos + itemLength, explicit, false, item, ctx);
      pos += itemLength;
    }
    items.push(item);
  }
  return { items, pos };
}

async function parseDataset(w: Window, pos: number, end: number, explicit: boolean, top: boolean, out: Dataset, ctx: ParseContext): Promise<number> {
  while (pos < end) {
    if (top && pos + 8 > w.source.size) return pos;
    await w.ensure(pos, 12 <= w.source.size - pos ? 12 : 8);
    const group = w.u16(pos);
    const element = w.u16(pos + 2);
    const tag = ((group << 16) | element) >>> 0;
    if (tag === ITEM_END || tag === SEQUENCE_END) return pos; // caller handles delimiters
    let vr: string;
    let length: number;
    let headerLength: number;
    if (explicit && group !== 0xfffe) {
      vr = String.fromCharCode(w.u8(pos + 4), w.u8(pos + 5));
      if (LONG_VRS.has(vr)) {
        length = w.u32(pos + 8);
        headerLength = 12;
      } else {
        length = w.u16(pos + 6);
        headerLength = 8;
      }
    } else {
      vr = 'UN';
      length = w.u32(pos + 4);
      headerLength = 8;
    }
    const key = tagKey(group, element);
    pos += headerLength;
    const undefinedLength = length === 0xffffffff;

    if (top && key === PIXEL_DATA) {
      ctx.pixelData = { offset: pos, length: undefinedLength ? undefined : length };
      return Infinity; // stop: pixel data is located lazily
    }
    const isSequence = vr === 'SQ' || (!explicit && SEQUENCE_TAGS.has(key)) || (vr === 'UN' && undefinedLength);
    const itemExplicit = vr === 'UN' && explicit ? false : explicit;
    if (isSequence) {
      if (top && key === PER_FRAME && !undefinedLength) {
        ctx.perFrame = { offset: pos, length, explicit: itemExplicit };
        pos += length;
        continue;
      }
      const parsed = await parseItems(w, pos, length, itemExplicit, ctx);
      out.set(key, { vr: 'SQ', items: parsed.items });
      pos = parsed.pos;
      continue;
    }
    if (undefinedLength) throw new SlideError('INVALID_FILE', `${w.source.name}: unexpected undefined length for ${key}`);
    if (length > SKIP_VALUES_OVER) {
      out.set(key, { vr }); // e.g. a large ICC profile: not needed for a preview
    } else {
      await w.ensure(pos, length);
      out.set(key, { vr, bytes: w.copy(pos, length) });
    }
    pos += length;
  }
  return pos;
}

const latin1 = new TextDecoder('latin1');
function str(ds: Dataset, key: string): string {
  const el = ds.get(key);
  return el?.bytes ? latin1.decode(el.bytes).replace(/[\0 ]+$/, '').trim() : '';
}
function strings(ds: Dataset, key: string): string[] {
  return str(ds, key).split('\\').map((s) => s.trim());
}
function num(ds: Dataset, key: string, explicitVr: string | undefined = undefined): number | undefined {
  const el = ds.get(key);
  if (!el?.bytes || el.bytes.length === 0) return undefined;
  const vr = el.vr === 'UN' ? explicitVr : el.vr;
  const view = new DataView(el.bytes.buffer, el.bytes.byteOffset, el.bytes.byteLength);
  switch (vr) {
    case 'US': return view.getUint16(0, true);
    case 'SS': return view.getInt16(0, true);
    case 'UL': return view.getUint32(0, true);
    case 'SL': return view.getInt32(0, true);
    case 'FL': return view.getFloat32(0, true);
    case 'FD': return view.getFloat64(0, true);
    default: {
      const n = parseFloat(str(ds, key));
      return Number.isFinite(n) ? n : undefined;
    }
  }
}

interface DicomHeader {
  source: RandomAccessSource;
  transferSyntax: string;
  dataset: Dataset;
  pixelData: { offset: number; length: number | undefined };
  perFrame?: { offset: number; length: number; explicit: boolean };
}

async function readHeader(source: RandomAccessSource, signal?: AbortSignal): Promise<DicomHeader | null> {
  const w = new Window(source, signal);
  // File meta group: always explicit VR little endian.
  const meta: Dataset = new Map();
  const metaCtx: ParseContext = { explicit: true };
  let pos = 132;
  for (;;) {
    await w.ensure(pos, 8);
    if (w.u16(pos) !== 0x0002) break;
    pos = await parseDataset(w, pos, pos + 1, true, false, meta, metaCtx); // one element at a time
  }
  const transferSyntax = str(meta, '00020010');
  if (transferSyntax === '1.2.840.10008.1.2.1.99' || transferSyntax === '1.2.840.10008.1.2.2') {
    throw new SlideError('UNSUPPORTED_FORMAT', `${source.name}: DICOM transfer syntax ${transferSyntax} is not supported`);
  }
  const explicit = transferSyntax !== '1.2.840.10008.1.2';
  const dataset: Dataset = new Map();
  const ctx: ParseContext = { explicit };
  await parseDataset(w, pos, Infinity, explicit, true, dataset, ctx);
  if (!ctx.pixelData) return null; // no pixel data: DICOMDIR, structured report…
  return { source, transferSyntax, dataset, pixelData: ctx.pixelData, perFrame: ctx.perFrame };
}

function codecFor(transferSyntax: string): Codec {
  switch (transferSyntax) {
    case '1.2.840.10008.1.2':
    case '1.2.840.10008.1.2.1':
      return 'none';
    case '1.2.840.10008.1.2.4.50':
    case '1.2.840.10008.1.2.4.51':
      return 'jpeg';
    case '1.2.840.10008.1.2.4.57':
    case '1.2.840.10008.1.2.4.70':
      return 'jpeg-lossless';
    case '1.2.840.10008.1.2.4.80':
    case '1.2.840.10008.1.2.4.81':
      return 'jpeg-ls';
    case '1.2.840.10008.1.2.4.90':
    case '1.2.840.10008.1.2.4.91':
      return 'jpeg2000';
    case '1.2.840.10008.1.2.4.201':
    case '1.2.840.10008.1.2.4.202':
    case '1.2.840.10008.1.2.4.203':
      return 'htj2k';
    case '1.2.840.10008.1.2.4.110':
    case '1.2.840.10008.1.2.4.111':
    case '1.2.840.10008.1.2.4.112':
      return 'jpegxl';
    case '1.2.840.10008.1.2.5':
      return 'rle';
    default:
      return `dicom:${transferSyntax}`;
  }
}

function photometricOf(value: string): Photometric {
  if (value === 'RGB') return 'rgb';
  if (value.startsWith('YBR')) return 'ycbcr';
  if (value === 'MONOCHROME2') return 'minisblack';
  if (value === 'MONOCHROME1') return 'miniswhite';
  if (value === 'PALETTE COLOR') return 'palette';
  return 'other';
}

interface Fragment {
  offset: number;
  length: number;
}

/** Walks encapsulated Pixel Data items and groups fragments into frames. */
async function frameTable(header: DicomHeader, frames: number, signal?: AbortSignal): Promise<Fragment[][]> {
  const { source } = header;
  let pos = header.pixelData.offset;
  const readItem = async (at: number) => {
    const bytes = await source.read(at, 10, signal);
    if (bytes.length < 8) throw new SlideError('INVALID_FILE', `${source.name}: truncated pixel data`);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const tag = ((view.getUint16(0, true) << 16) | view.getUint16(2, true)) >>> 0;
    return { tag, length: view.getUint32(4, true), soi: bytes[8] === 0xff && bytes[9] === 0xd8 };
  };
  const bot = await readItem(pos);
  if (bot.tag !== ITEM) throw new SlideError('INVALID_FILE', `${source.name}: malformed encapsulated pixel data`);
  pos += 8;
  let botOffsets: number[] = [];
  if (bot.length > 0) {
    const raw = await source.read(pos, bot.length, signal);
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    botOffsets = Array.from({ length: bot.length / 4 }, (_, i) => view.getUint32(i * 4, true));
    pos += bot.length;
  }
  const firstFragment = pos;
  const fragments: (Fragment & { relative: number; soi: boolean })[] = [];
  while (pos < source.size) {
    const item = await readItem(pos);
    if (item.tag === SEQUENCE_END) break;
    if (item.tag !== ITEM) throw new SlideError('INVALID_FILE', `${source.name}: malformed pixel data item`);
    fragments.push({ offset: pos + 8, length: item.length, relative: pos - firstFragment, soi: item.soi });
    pos += 8 + item.length;
  }
  const table: Fragment[][] = [];
  if (botOffsets.length === frames) {
    let f = 0;
    for (let i = 0; i < frames; i++) {
      const end = i + 1 < frames ? botOffsets[i + 1] : Infinity;
      const frame: Fragment[] = [];
      while (f < fragments.length && fragments[f].relative < end) frame.push(fragments[f++]);
      table.push(frame);
    }
  } else if (fragments.length === frames) {
    for (const fragment of fragments) table.push([fragment]);
  } else {
    // No offset table and several fragments per frame: split at JPEG start-of-image markers.
    for (const fragment of fragments) {
      if (fragment.soi || table.length === 0) table.push([]);
      table[table.length - 1].push(fragment);
    }
  }
  return table;
}

async function readFragments(source: RandomAccessSource, fragments: Fragment[], signal?: AbortSignal): Promise<Uint8Array> {
  if (fragments.length === 1) return source.read(fragments[0].offset, fragments[0].length, signal);
  const parts = await Promise.all(fragments.map((f) => source.read(f.offset, f.length, signal)));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

interface Instance {
  header: DicomHeader;
  kind: string; // VOLUME, LABEL, OVERVIEW, THUMBNAIL
  series: string;
  instanceNumber: number;
  width: number;
  height: number;
  image: TiledImage;
}

function makeInstance(header: DicomHeader): Instance {
  const ds = header.dataset;
  const imageType = strings(ds, '00080008');
  const kind = (imageType[2] || 'VOLUME').toUpperCase();
  const tileWidth = num(ds, '00280011', 'US') ?? 0;
  const tileHeight = num(ds, '00280010', 'US') ?? 0;
  const width = num(ds, '00480006', 'UL') ?? tileWidth;
  const height = num(ds, '00480007', 'UL') ?? tileHeight;
  if (!tileWidth || !tileHeight) throw new SlideError('INVALID_FILE', `${header.source.name}: missing Rows/Columns`);
  const frames = num(ds, '00280008', 'IS') ?? 1;
  const samplesPerPixel = num(ds, '00280002', 'US') ?? 1;
  const bitsAllocated = num(ds, '00280100', 'US') ?? 8;
  const photometric = photometricOf(str(ds, '00280004'));
  const codec = codecFor(header.transferSyntax);
  const tilesAcross = Math.ceil(width / tileWidth);
  const tilesDown = Math.ceil(height / tileHeight);

  // TILED_SPARSE: frame positions come from the per-frame functional groups,
  // parsed on first use (only the level being rendered pays for it).
  const sparse = str(ds, '00209311') === 'TILED_SPARSE';
  let positions: Promise<Map<number, number>> | undefined;
  const framePositions = async (signal?: AbortSignal) => {
    let groups = ds.get(PER_FRAME)?.items;
    if (!groups && header.perFrame) {
      const { offset, length, explicit } = header.perFrame;
      groups = (await parseItems(new Window(header.source, signal), offset, length, explicit, { explicit })).items;
    }
    const map = new Map<number, number>();
    groups?.forEach((group, frame) => {
      const plane = group.get('0048021A')?.items?.[0];
      if (!plane) return;
      const col = Math.floor(((num(plane, '0048021E', 'SL') ?? 1) - 1) / tileWidth);
      const row = Math.floor(((num(plane, '0048021F', 'SL') ?? 1) - 1) / tileHeight);
      const index = row * tilesAcross + col;
      if (!map.has(index)) map.set(index, frame); // first focal plane / optical path wins
    });
    return map;
  };

  let table: Promise<Fragment[][]> | undefined;
  const frameBytes = tileWidth * tileHeight * samplesPerPixel * (bitsAllocated / 8);
  const image: TiledImage = {
    width,
    height,
    tileWidth,
    tileHeight,
    tilesAcross,
    tilesDown,
    async readTile(col, row, signal) {
      if (col < 0 || row < 0 || col >= tilesAcross || row >= tilesDown) return null;
      const index = row * tilesAcross + col;
      let frame: number | undefined = index;
      if (sparse) {
        positions ??= framePositions(signal);
        positions.catch(() => (positions = undefined));
        frame = (await positions).get(index);
      }
      if (frame === undefined || frame >= frames) return null;
      let data: Uint8Array;
      if (header.pixelData.length !== undefined) {
        data = await header.source.read(header.pixelData.offset + frame * frameBytes, frameBytes, signal);
      } else {
        table ??= frameTable(header, frames, signal);
        table.catch(() => (table = undefined));
        const fragments = (await table)[frame];
        if (!fragments?.length) return null;
        data = await readFragments(header.source, fragments, signal);
      }
      const tile: EncodedTile = {
        data,
        codec,
        width: tileWidth,
        height: tileHeight,
        samplesPerPixel,
        bitsPerSample: bitsAllocated,
        photometric,
      };
      return tile;
    },
  };
  return {
    header,
    kind,
    series: str(ds, '0020000E'),
    instanceNumber: num(ds, '00200013', 'IS') ?? 0,
    width,
    height,
    image,
  };
}

export async function openDicom(sources: RandomAccessSource[], signal?: AbortSignal): Promise<Slide> {
  const headers = (await Promise.all(sources.map((s) => readHeader(s, signal)))).filter((h): h is DicomHeader => !!h);
  if (!headers.length) throw new SlideError('INVALID_FILE', 'No DICOM image found among the given files');
  const instances = headers.map(makeInstance);
  const volumes = instances.filter((i) => i.kind === 'VOLUME');
  if (!volumes.length) throw new SlideError('INVALID_FILE', 'DICOM files contain no VOLUME image (pyramid level)');

  // Keep the series that holds the largest level; one series = one slide pyramid.
  volumes.sort((a, b) => b.width - a.width || a.instanceNumber - b.instanceNumber);
  const series = volumes[0].series;
  const pyramid = volumes.filter((v) => v.series === series);
  const unique = pyramid.filter((v, i) => i === 0 || v.width !== pyramid[i - 1].width);
  const base = unique[0];

  const levels: SlideLevel[] = unique.map((v, index) => ({
    ...v.image,
    index,
    downsample: base.width / v.width,
  }));

  const associated: Record<string, TiledImage> = {};
  const names: Record<string, string> = { LABEL: 'label', OVERVIEW: 'macro', THUMBNAIL: 'thumbnail' };
  for (const instance of instances) {
    const name = names[instance.kind];
    if (name) associated[name] ??= instance.image;
  }

  const ds = base.header.dataset;
  const metadata: SlideMetadata = { properties: {} };
  const manufacturer = str(ds, '00080070');
  if (manufacturer) metadata.vendor = manufacturer;
  const spacing = ds.get('52009229')?.items?.[0]?.get('00289110')?.items?.[0];
  const pixelSpacing = spacing ? parseFloat(strings(spacing, '00280030')[0]) : NaN;
  if (pixelSpacing > 0) metadata.mpp = pixelSpacing * 1000;
  const objective = ds.get('00480105')?.items?.[0];
  const magnification = objective ? num(objective, '00480112', 'DS') : undefined;
  if (magnification) metadata.magnification = magnification;
  for (const [key, label] of [
    ['0020000D', 'StudyInstanceUID'],
    ['0020000E', 'SeriesInstanceUID'],
    ['00400512', 'ContainerIdentifier'],
    ['00081090', 'ManufacturerModelName'],
  ] as const) {
    const value = str(ds, key);
    if (value) metadata.properties[label] = value;
  }
  metadata.properties.TransferSyntaxUID = base.header.transferSyntax;

  return {
    format: 'dicom',
    width: base.width,
    height: base.height,
    levels,
    associated,
    metadata,
    files: headers.map((h) => h.source.name),
  };
}
