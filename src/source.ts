import { SlideError } from './errors';

/**
 * Anything that can hand out byte ranges. Whole-slide images are designed for random
 * access, so a preview only needs a few small reads, never the whole file.
 *
 * Implement this yourself to read from IndexedDB, the File System Access API, a
 * signed-URL service, etc.
 */
export interface RandomAccessSource {
  /** File name (used for format hints and messages). */
  readonly name: string;
  /** Total size in bytes. */
  readonly size: number;
  /** Read `length` bytes starting at `offset`. May return fewer bytes at end of file. */
  read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array>;
}

export type SlideSourceItem = Blob | string | URL | RandomAccessSource;

/**
 * What `openSlide`, `renderPreview` and `<SlidePreview source>` accept:
 * a File/Blob, a URL (fetched with HTTP Range requests), a custom RandomAccessSource,
 * or a list of them (multi-file formats such as DICOM WSI: one file per level).
 */
export type SlideInput = SlideSourceItem | FileList | Iterable<SlideSourceItem>;

export function isRandomAccessSource(value: unknown): value is RandomAccessSource {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as RandomAccessSource).read === 'function' &&
    typeof (value as RandomAccessSource).size === 'number'
  );
}

function isBlob(value: unknown): value is Blob {
  return typeof Blob !== 'undefined' && value instanceof Blob;
}

/** Random access over a File/Blob. `Blob.slice` is lazy: only the requested bytes are read. */
export function blobSource(blob: Blob, name?: string): RandomAccessSource {
  return {
    name: name ?? (blob as Partial<File>).name ?? 'blob',
    size: blob.size,
    async read(offset, length, signal) {
      signal?.throwIfAborted();
      const end = Math.min(offset + length, blob.size);
      if (end <= offset) return new Uint8Array(0);
      const buffer = await blob.slice(offset, end).arrayBuffer();
      signal?.throwIfAborted();
      return new Uint8Array(buffer);
    },
  };
}

export interface UrlSourceOptions {
  headers?: HeadersInit;
  credentials?: RequestCredentials;
  signal?: AbortSignal;
}

function parseContentRangeTotal(header: string | null): number | undefined {
  const match = header?.match(/\/(\d+)\s*$/);
  return match ? Number(match[1]) : undefined;
}

/**
 * Random access over HTTP using Range requests. Works with any static host that
 * supports ranges (S3, GCS, nginx, GitHub Pages…). For cross-origin URLs the server
 * must allow the `Range` header and expose `Content-Range`.
 * If the server ignores ranges, the whole file is downloaded once and kept in memory.
 */
export async function urlSource(url: string | URL, options: UrlSourceOptions = {}): Promise<RandomAccessSource> {
  const href = String(url);
  const base = typeof location !== 'undefined' ? location.href : 'http://localhost/';
  const name = decodeURIComponent(new URL(href, base).pathname.split('/').pop() || href);
  const init = (signal: AbortSignal | undefined, range: string): RequestInit => ({
    headers: { ...Object.fromEntries(new Headers(options.headers)), Range: range },
    credentials: options.credentials,
    signal,
  });

  const probeLength = 65536;
  let probe: Response;
  try {
    probe = await fetch(href, init(options.signal, `bytes=0-${probeLength - 1}`));
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new SlideError('SOURCE_ERROR', `Could not fetch ${href}`, { cause: error });
  }
  if (!probe.ok) throw new SlideError('SOURCE_ERROR', `HTTP ${probe.status} while fetching ${href}`);
  if (probe.status !== 206) {
    // Server ignored the Range header: we already have the whole body.
    return blobSource(await probe.blob(), name);
  }
  const head = new Uint8Array(await probe.arrayBuffer());
  let size = parseContentRangeTotal(probe.headers.get('Content-Range'));
  if (size === undefined) {
    const response = await fetch(href, { method: 'HEAD', headers: options.headers, credentials: options.credentials, signal: options.signal });
    const length = response.headers.get('Content-Length');
    if (length) size = Number(length);
  }
  if (size === undefined) {
    throw new SlideError(
      'SOURCE_ERROR',
      `Unknown size for ${href}: expose Content-Range (Access-Control-Expose-Headers) or Content-Length`,
    );
  }
  const total = size;
  return withBlockCache({
    name,
    size: total,
    async read(offset, length, signal) {
      const end = Math.min(offset + length, total);
      if (end <= offset) return new Uint8Array(0);
      if (end <= head.length) return head.subarray(offset, end);
      const response = await fetch(href, init(signal, `bytes=${offset}-${end - 1}`));
      if (response.status !== 206) {
        throw new SlideError('SOURCE_ERROR', `Range request failed for ${href} (HTTP ${response.status})`);
      }
      return new Uint8Array(await response.arrayBuffer());
    },
  });
}

/**
 * Wraps a source with a small block cache so that the many tiny, nearby reads done while
 * parsing headers (TIFF IFDs, DICOM item headers) become a handful of real reads.
 * Large reads (tile data) bypass the cache.
 */
export function withBlockCache(source: RandomAccessSource, blockSize = 64 * 1024, maxBlocks = 64): RandomAccessSource {
  const blocks = new Map<number, Promise<Uint8Array>>();
  const getBlock = (index: number, signal?: AbortSignal) => {
    let block = blocks.get(index);
    if (block) {
      blocks.delete(index); // refresh LRU position
      blocks.set(index, block);
      return block;
    }
    block = source.read(index * blockSize, blockSize, signal);
    block.catch(() => blocks.delete(index));
    blocks.set(index, block);
    if (blocks.size > maxBlocks) blocks.delete(blocks.keys().next().value!);
    return block;
  };
  return {
    name: source.name,
    size: source.size,
    async read(offset, length, signal) {
      const end = Math.min(offset + length, source.size);
      if (end <= offset) return new Uint8Array(0);
      if (end - offset > blockSize * 2) return source.read(offset, end - offset, signal);
      const first = Math.floor(offset / blockSize);
      const last = Math.floor((end - 1) / blockSize);
      if (first === last) {
        const block = await getBlock(first, signal);
        return block.subarray(offset - first * blockSize, end - first * blockSize);
      }
      const parts = await Promise.all(
        Array.from({ length: last - first + 1 }, (_, i) => getBlock(first + i, signal)),
      );
      const out = new Uint8Array(end - offset);
      let written = 0;
      parts.forEach((block, i) => {
        const blockStart = (first + i) * blockSize;
        const from = Math.max(offset, blockStart) - blockStart;
        const to = Math.min(end, blockStart + block.length) - blockStart;
        if (to > from) {
          out.set(block.subarray(from, to), written);
          written += to - from;
        }
      });
      return written === out.length ? out : out.subarray(0, written);
    },
  };
}

async function toSource(item: SlideSourceItem, signal?: AbortSignal): Promise<RandomAccessSource> {
  if (isBlob(item)) return blobSource(item);
  if (typeof item === 'string' || item instanceof URL) return urlSource(item, { signal });
  if (isRandomAccessSource(item)) return item;
  throw new SlideError('NO_INPUT', 'Unsupported input: expected File, Blob, URL or RandomAccessSource');
}

/** Normalises any SlideInput into a list of random-access sources. */
export async function resolveSources(input: SlideInput, signal?: AbortSignal): Promise<RandomAccessSource[]> {
  if (input == null) throw new SlideError('NO_INPUT', 'No input given');
  const items: SlideSourceItem[] =
    isBlob(input) || typeof input === 'string' || input instanceof URL || isRandomAccessSource(input)
      ? [input]
      : Array.from(input as Iterable<SlideSourceItem>);
  if (items.length === 0) throw new SlideError('NO_INPUT', 'No files given');
  return Promise.all(items.map((item) => toSource(item, signal)));
}
