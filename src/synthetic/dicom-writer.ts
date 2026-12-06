// Minimal DICOM Part 10 writer (explicit VR little endian, encapsulated JPEG baseline)
// producing VL Whole Slide Microscopy Image instances.

const WSI_SOP_CLASS = '1.2.840.10008.5.1.4.1.1.77.1.6';
const JPEG_BASELINE = '1.2.840.10008.1.2.4.50';
const LONG_VRS = new Set(['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'UC', 'UN', 'UR', 'UT']);

type Element =
  | { tag: number; vr: 'US' | 'UL'; value: number[] }
  | { tag: number; vr: 'SQ'; value: Element[][] }
  | { tag: number; vr: 'OB'; value: Uint8Array }
  | { tag: number; vr: string; value: string | string[] };

export function randomUid(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  return `2.25.${n}`;
}

function encodeValue(el: Element): Uint8Array {
  switch (el.vr) {
    case 'US': {
      const values = el.value as number[];
      const out = new Uint8Array(values.length * 2);
      values.forEach((v, i) => new DataView(out.buffer).setUint16(i * 2, v, true));
      return out;
    }
    case 'UL': {
      const values = el.value as number[];
      const out = new Uint8Array(values.length * 4);
      values.forEach((v, i) => new DataView(out.buffer).setUint32(i * 4, v, true));
      return out;
    }
    case 'OB': {
      const v = el.value as Uint8Array;
      if (v.length % 2 === 0) return v;
      const padded = new Uint8Array(v.length + 1);
      padded.set(v);
      return padded;
    }
    case 'SQ': {
      const items = (el.value as Element[][]).map((item) => {
        const body = concat(item.map(encodeElement));
        const header = new Uint8Array(8);
        const dv = new DataView(header.buffer);
        dv.setUint16(0, 0xfffe, true);
        dv.setUint16(2, 0xe000, true);
        dv.setUint32(4, body.length, true);
        return concat([header, body]);
      });
      return concat(items);
    }
    default: {
      const text = Array.isArray(el.value) ? el.value.join('\\') : String(el.value);
      const bytes = new TextEncoder().encode(text);
      if (bytes.length % 2 === 0) return bytes;
      const padded = new Uint8Array(bytes.length + 1);
      padded.set(bytes);
      padded[bytes.length] = el.vr === 'UI' ? 0 : 0x20;
      return padded;
    }
  }
}

function encodeElement(el: Element): Uint8Array {
  const value = encodeValue(el);
  const long = LONG_VRS.has(el.vr);
  const header = new Uint8Array(long ? 12 : 8);
  const dv = new DataView(header.buffer);
  dv.setUint16(0, el.tag >>> 16, true);
  dv.setUint16(2, el.tag & 0xffff, true);
  header[4] = el.vr.charCodeAt(0);
  header[5] = el.vr.charCodeAt(1);
  if (long) dv.setUint32(8, value.length, true);
  else dv.setUint16(6, value.length, true);
  return concat([header, value]);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function item(tag: number, data: Uint8Array): Uint8Array {
  const header = new Uint8Array(8);
  const dv = new DataView(header.buffer);
  dv.setUint16(0, tag >>> 16, true);
  dv.setUint16(2, tag & 0xffff, true);
  dv.setUint32(4, data.length, true);
  return concat([header, data]);
}

export interface DicomInstanceSpec {
  kind: 'VOLUME' | 'LABEL' | 'OVERVIEW' | 'THUMBNAIL';
  studyUid: string;
  seriesUid: string;
  frameOfReferenceUid: string;
  instanceNumber: number;
  totalWidth: number;
  totalHeight: number;
  tileWidth: number;
  tileHeight: number;
  /** JPEG baseline frames, row-major. */
  frames: Uint8Array[];
  /** Pixel spacing in mm at this level. */
  pixelSpacingMm?: number;
  /** Omit the basic offset table (exercises readers' fallback paths). */
  emptyOffsetTable?: boolean;
  derived?: boolean;
}

/** Serialises one DICOM WSI instance into file parts, ready for `new File(parts, name)`. */
export function writeDicomInstance(spec: DicomInstanceSpec): Uint8Array[] {
  const sopInstanceUid = randomUid();
  const meta = concat(
    [
      { tag: 0x00020001, vr: 'OB', value: Uint8Array.of(0, 1) },
      { tag: 0x00020002, vr: 'UI', value: WSI_SOP_CLASS },
      { tag: 0x00020003, vr: 'UI', value: sopInstanceUid },
      { tag: 0x00020010, vr: 'UI', value: JPEG_BASELINE },
      { tag: 0x00020012, vr: 'UI', value: '2.25.1029384756' },
      { tag: 0x00020013, vr: 'SH', value: 'WSI_PREVIEW' },
    ].map((el) => encodeElement(el as Element)),
  );
  const groupLength = encodeElement({ tag: 0x00020000, vr: 'UL', value: [meta.length] });

  const imageType =
    spec.kind === 'VOLUME'
      ? [spec.derived ? 'DERIVED' : 'ORIGINAL', 'PRIMARY', 'VOLUME', spec.derived ? 'RESAMPLED' : 'NONE']
      : ['ORIGINAL', 'PRIMARY', spec.kind, 'NONE'];
  const elements: Element[] = [
    { tag: 0x00080008, vr: 'CS', value: imageType },
    { tag: 0x00080016, vr: 'UI', value: WSI_SOP_CLASS },
    { tag: 0x00080018, vr: 'UI', value: sopInstanceUid },
    { tag: 0x00080060, vr: 'CS', value: 'SM' },
    { tag: 0x00080070, vr: 'LO', value: 'wsi-preview synthetic' },
    { tag: 0x00100010, vr: 'PN', value: 'Synthetic^Slide' },
    { tag: 0x0020000d, vr: 'UI', value: spec.studyUid },
    { tag: 0x0020000e, vr: 'UI', value: spec.seriesUid },
    { tag: 0x00200013, vr: 'IS', value: String(spec.instanceNumber) },
    { tag: 0x00200052, vr: 'UI', value: spec.frameOfReferenceUid },
    { tag: 0x00209311, vr: 'CS', value: 'TILED_FULL' },
    { tag: 0x00280002, vr: 'US', value: [3] },
    { tag: 0x00280004, vr: 'CS', value: 'YBR_FULL_422' },
    { tag: 0x00280006, vr: 'US', value: [0] },
    { tag: 0x00280008, vr: 'IS', value: String(spec.frames.length) },
    { tag: 0x00280010, vr: 'US', value: [spec.tileHeight] },
    { tag: 0x00280011, vr: 'US', value: [spec.tileWidth] },
    { tag: 0x00280100, vr: 'US', value: [8] },
    { tag: 0x00280101, vr: 'US', value: [8] },
    { tag: 0x00280102, vr: 'US', value: [7] },
    { tag: 0x00280103, vr: 'US', value: [0] },
    { tag: 0x00282110, vr: 'CS', value: '01' },
    { tag: 0x00400512, vr: 'LO', value: 'SYNTHETIC-0001' },
    { tag: 0x00480006, vr: 'UL', value: [spec.totalWidth] },
    { tag: 0x00480007, vr: 'UL', value: [spec.totalHeight] },
    { tag: 0x00480303, vr: 'UL', value: [1] },
  ];
  if (spec.pixelSpacingMm) {
    const spacing = spec.pixelSpacingMm.toPrecision(6);
    elements.push({
      tag: 0x52009229,
      vr: 'SQ',
      value: [[{ tag: 0x00289110, vr: 'SQ', value: [[{ tag: 0x00280030, vr: 'DS', value: [spacing, spacing] }]] }]],
    });
  }

  // Encapsulated pixel data: offset table item, one fragment per frame, sequence delimiter.
  const fragments = spec.frames.map((frame) => item(0xfffee000, encodeValue({ tag: 0, vr: 'OB', value: frame })));
  const offsets = new Uint8Array(spec.emptyOffsetTable ? 0 : fragments.length * 4);
  let running = 0;
  fragments.forEach((fragment, i) => {
    if (!spec.emptyOffsetTable) new DataView(offsets.buffer).setUint32(i * 4, running, true);
    running += fragment.length;
  });
  const pixelHeader = Uint8Array.of(0xe0, 0x7f, 0x10, 0x00, 0x4f, 0x42, 0, 0, 0xff, 0xff, 0xff, 0xff); // (7FE0,0010) OB undefined
  const delimiter = Uint8Array.of(0xfe, 0xff, 0xdd, 0xe0, 0, 0, 0, 0);

  return [
    new Uint8Array(128),
    new TextEncoder().encode('DICM'),
    groupLength,
    meta,
    ...elements.map(encodeElement),
    pixelHeader,
    item(0xfffee000, offsets),
    ...fragments,
    delimiter,
  ];
}
