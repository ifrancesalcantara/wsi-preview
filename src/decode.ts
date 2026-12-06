import { SlideError } from './errors';
import type { Codec, EncodedTile } from './types';

/**
 * A decoder turns an encoded tile into something drawable. Register your own for codecs
 * browsers cannot decode natively (e.g. JPEG 2000 through an OpenJPEG WASM build).
 */
export type TileDecoder = (tile: EncodedTile, signal?: AbortSignal) => Promise<ImageBitmap | ImageData>;

const decoders = new Map<Codec, TileDecoder>();

export function registerDecoder(codec: Codec, decoder: TileDecoder): void {
  decoders.set(codec, decoder);
}

// ---------------------------------------------------------------------------- JPEG

function segments(data: Uint8Array): { marker: number; start: number; end: number }[] {
  const out: { marker: number; start: number; end: number }[] = [];
  let pos = 2; // after SOI
  while (pos + 4 <= data.length && data[pos] === 0xff) {
    const marker = data[pos + 1];
    if (marker === 0xda) break; // start of scan: entropy-coded data follows
    const length = (data[pos + 2] << 8) | data[pos + 3];
    out.push({ marker, start: pos, end: pos + 2 + length });
    pos += 2 + length;
  }
  return out;
}

const ADOBE_RGB = Uint8Array.of(
  0xff, 0xee, 0x00, 0x0e,
  0x41, 0x64, 0x6f, 0x62, 0x65, // "Adobe"
  0x00, 0x64, 0x00, 0x00, 0x00, 0x00,
  0x00, // transform 0: components are RGB, no YCbCr conversion
);

/**
 * Builds a self-contained JPEG from a TIFF/DICOM tile:
 * - merges TIFF JPEGTables into abbreviated streams;
 * - for RGB-encoded JPEG (Aperio, DICOM "RGB"), adds an Adobe APP14 marker so that
 *   browsers do not apply a YCbCr→RGB conversion (which would give wrong colours).
 */
export function buildJpeg(tile: Pick<EncodedTile, 'data' | 'jpegTables' | 'photometric' | 'samplesPerPixel'>): Uint8Array {
  let data = tile.data;
  const tables = tile.jpegTables;
  if (tables && tables.length > 4) {
    let tablesEnd = tables.length;
    if (tables[tablesEnd - 2] === 0xff && tables[tablesEnd - 1] === 0xd9) tablesEnd -= 2;
    const body = data[0] === 0xff && data[1] === 0xd8 ? data.subarray(2) : data;
    const merged = new Uint8Array(tablesEnd + body.length);
    merged.set(tables.subarray(0, tablesEnd));
    merged.set(body, tablesEnd);
    data = merged;
  }
  if (tile.photometric === 'rgb' && tile.samplesPerPixel === 3) {
    const segs = segments(data);
    const hasAdobe = segs.some((s) => s.marker === 0xee && data[s.start + 4] === 0x41);
    if (!hasAdobe) {
      // A JFIF marker would force YCbCr, so drop it.
      const jfif = segs.filter((s) => s.marker === 0xe0);
      const keep: Uint8Array[] = [data.subarray(0, 2), ADOBE_RGB];
      let pos = 2;
      for (const s of jfif) {
        keep.push(data.subarray(pos, s.start));
        pos = s.end;
      }
      keep.push(data.subarray(pos));
      const out = new Uint8Array(keep.reduce((n, k) => n + k.length, 0));
      let at = 0;
      for (const k of keep) {
        out.set(k, at);
        at += k.length;
      }
      data = out;
    }
  }
  return data;
}

async function decodeWithBrowser(bytes: Uint8Array, type: string): Promise<ImageBitmap> {
  if (typeof createImageBitmap === 'undefined') {
    throw new SlideError('UNSUPPORTED_CODEC', 'createImageBitmap is not available in this environment');
  }
  return createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>], { type }));
}

// ------------------------------------------------------------- raw / LZW / deflate

/** TIFF LZW (MSB-first codes, "early change"). */
export function lzwDecode(input: Uint8Array, expectedLength?: number): Uint8Array {
  let out = new Uint8Array(expectedLength ?? input.length * 4);
  let outPos = 0;
  const prefix = new Int32Array(4096);
  const suffix = new Uint8Array(4096);
  const lengths = new Int32Array(4096);
  for (let i = 0; i < 256; i++) {
    prefix[i] = -1;
    suffix[i] = i;
    lengths[i] = 1;
  }
  let next = 258;
  let width = 9;
  let bitPos = 0;
  let previous = -1;
  const totalBits = input.length * 8;

  const ensure = (extra: number) => {
    if (outPos + extra <= out.length) return;
    const grown = new Uint8Array(Math.max(out.length * 2, outPos + extra));
    grown.set(out);
    out = grown;
  };
  const write = (code: number) => {
    const length = lengths[code];
    ensure(length);
    let c = code;
    for (let i = length - 1; i >= 0; i--) {
      out[outPos + i] = suffix[c];
      c = prefix[c];
    }
    outPos += length;
  };
  const firstByte = (code: number) => {
    let c = code;
    while (prefix[c] !== -1) c = prefix[c];
    return suffix[c];
  };

  while (bitPos + width <= totalBits) {
    const byte = bitPos >> 3;
    const chunk = (input[byte] << 16) | ((input[byte + 1] ?? 0) << 8) | (input[byte + 2] ?? 0);
    const code = (chunk >> (24 - (bitPos & 7) - width)) & ((1 << width) - 1);
    bitPos += width;
    if (code === 257) break;
    if (code === 256) {
      next = 258;
      width = 9;
      previous = -1;
      continue;
    }
    if (previous === -1) {
      write(code);
    } else {
      const isKnown = code < next;
      const k = firstByte(isKnown ? code : previous);
      if (next < 4096) {
        prefix[next] = previous;
        suffix[next] = k;
        lengths[next] = lengths[previous] + 1;
        next++;
      }
      write(code);
    }
    previous = code;
    if (next + 1 >= 1 << width && width < 12) width++;
  }
  return out.subarray(0, outPos);
}

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new SlideError('UNSUPPORTED_CODEC', 'DecompressionStream is not available in this environment');
  }
  const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Decompresses a non-JPEG tile into tightly packed RGBA pixels. Pure, usable off the main thread. */
export async function decodeToRGBA(tile: EncodedTile): Promise<Uint8ClampedArray> {
  const { width, height, samplesPerPixel: spp, bitsPerSample, photometric } = tile;
  let samples: Uint8Array;
  switch (tile.codec) {
    case 'none':
      samples = tile.data;
      break;
    case 'lzw':
      samples = lzwDecode(tile.data, width * height * spp);
      break;
    case 'deflate':
      samples = await inflate(tile.data);
      break;
    default:
      throw new SlideError('UNSUPPORTED_CODEC', `No decoder for codec "${tile.codec}"`);
  }
  if (bitsPerSample !== 8) {
    throw new SlideError('UNSUPPORTED_CODEC', `${bitsPerSample}-bit samples are not supported yet`);
  }
  if (tile.predictor === 2) {
    samples = samples.slice();
    for (let y = 0; y < height; y++) {
      const row = y * width * spp;
      for (let i = spp; i < width * spp; i++) samples[row + i] = (samples[row + i] + samples[row + i - spp]) & 0xff;
    }
  }
  const pixels = width * height;
  const rgba = new Uint8ClampedArray(pixels * 4);
  const available = Math.min(pixels, Math.floor(samples.length / spp));
  for (let i = 0; i < available; i++) {
    const s = i * spp;
    const o = i * 4;
    if (spp >= 3) {
      if (photometric === 'ycbcr') {
        const Y = samples[s];
        const cb = samples[s + 1] - 128;
        const cr = samples[s + 2] - 128;
        rgba[o] = Y + 1.402 * cr;
        rgba[o + 1] = Y - 0.344136 * cb - 0.714136 * cr;
        rgba[o + 2] = Y + 1.772 * cb;
      } else {
        rgba[o] = samples[s];
        rgba[o + 1] = samples[s + 1];
        rgba[o + 2] = samples[s + 2];
      }
      rgba[o + 3] = spp >= 4 ? samples[s + 3] : 255;
    } else {
      const v = photometric === 'miniswhite' ? 255 - samples[s] : samples[s];
      rgba[o] = rgba[o + 1] = rgba[o + 2] = v;
      rgba[o + 3] = spp === 2 ? samples[s + 1] : 255;
    }
  }
  for (let i = available; i < pixels; i++) rgba[i * 4 + 3] = 0;
  return rgba;
}

/** Decodes any tile into an ImageBitmap using a registered decoder or the built-ins. */
export async function decodeTile(tile: EncodedTile, signal?: AbortSignal): Promise<ImageBitmap> {
  const custom = decoders.get(tile.codec);
  let result: ImageBitmap | ImageData;
  if (custom) {
    result = await custom(tile, signal);
  } else if (tile.codec === 'jpeg') {
    result = await decodeWithBrowser(buildJpeg(tile), 'image/jpeg');
  } else if (tile.codec === 'webp') {
    result = await decodeWithBrowser(tile.data, 'image/webp');
  } else if (tile.codec === 'none' || tile.codec === 'lzw' || tile.codec === 'deflate') {
    const rgba = await decodeToRGBA(tile);
    result = new ImageData(rgba as Uint8ClampedArray<ArrayBuffer>, tile.width, tile.height);
  } else {
    throw new SlideError(
      'UNSUPPORTED_CODEC',
      `Tiles are encoded with "${tile.codec}", which browsers cannot decode natively. ` +
        `Use registerDecoder("${tile.codec}", …) to plug in a decoder.`,
    );
  }
  return result instanceof ImageData ? createImageBitmap(result) : result;
}
