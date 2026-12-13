import { decodeTile } from './decode';
import { SlideError } from './errors';
import { openSlide } from './open';
import type { SlideInput } from './source';
import type { Slide, SlideLevel, TiledImage } from './types';

export interface RenderOptions {
  signal?: AbortSignal;
  /** Parallel tile reads/decodes. Default 6. */
  concurrency?: number;
  /** Fill colour behind missing tiles. Default white (glass). */
  background?: string;
  /**
   * Refuse to render images larger than this many pixels. Protects against files
   * without a pyramid, whose only level is the full-resolution image. Default 4096².
   */
  maxPixels?: number;
}

export interface PreviewOptions extends RenderOptions {
  /**
   * Pick the smallest level whose longest side is at least this many pixels.
   * Default 256: the top of the pyramid, unless that level is tinier. 0 = always the top.
   */
  targetSize?: number;
  /** When the smallest level is too large, fall back to the stored thumbnail. Default true. */
  allowThumbnailFallback?: boolean;
}

export interface PreviewResult {
  slide: Slide;
  /** The level that was rendered, or undefined if the stored thumbnail was used. */
  level?: SlideLevel;
  bitmap: ImageBitmap;
}

const DEFAULT_MAX_PIXELS = 4096 * 4096;

function isSlide(value: unknown): value is Slide {
  return typeof value === 'object' && value !== null && 'levels' in value && 'associated' in value;
}

/** The pyramid level a preview should use. */
/**
 * Default for `targetSize`: the top of the pyramid, unless it is a useless thumbnail-of-a-
 * thumbnail (some Leica / Ventana pyramids end at 38 px).
 */
export const DEFAULT_TARGET_SIZE = 256;

export function pickPreviewLevel(slide: Slide, targetSize = DEFAULT_TARGET_SIZE): SlideLevel {
  const levels = slide.levels;
  for (let i = levels.length - 1; i >= 0; i--) {
    if (Math.max(levels[i].width, levels[i].height) >= targetSize) return levels[i];
  }
  return levels[0];
}

/** @internal */
export function createCanvas(width: number, height: number): OffscreenCanvas | HTMLCanvasElement {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

async function pool<T>(items: T[], concurrency: number, task: (item: T) => Promise<void>) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await task(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}

type Context2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

/**
 * Fluorescence channels are usually dim: the gain that maps the 99.5th percentile of a
 * greyscale channel to full brightness, as viewers do by default. 1 = leave as is.
 * @internal
 */
export function channelGain(ctx: Context2D, width: number, height: number): number {
  const data = ctx.getImageData(0, 0, width, height).data;
  const histogram = new Uint32Array(256);
  for (let i = 0; i < data.length; i += 4) histogram[data[i]]++;
  let high = 255;
  for (let count = 0, limit = (data.length / 4) * 0.005; high > 0 && (count += histogram[high]) < limit; high--);
  return high <= 0 || high >= 255 ? 1 : 255 / high;
}

/**
 * Draws greyscale channel layers on black: each is brightened by its gain, tinted with its
 * colour and added to the others.
 * @internal
 */
export function composeChannels(
  ctx: Context2D,
  width: number,
  height: number,
  layers: { bitmap: CanvasImageSource; color: string; gain: number }[],
) {
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, width, height);
  for (const { bitmap, color, gain } of layers) {
    const tint = createCanvas(width, height);
    const tctx = tint.getContext('2d') as Context2D;
    tctx.drawImage(bitmap, 0, 0);
    if (gain !== 1) {
      const pixels = tctx.getImageData(0, 0, width, height);
      const data = pixels.data;
      for (let i = 0; i < data.length; i += 4) data[i] = data[i + 1] = data[i + 2] = Math.min(255, data[i] * gain);
      tctx.putImageData(pixels, 0, 0);
    }
    tctx.globalCompositeOperation = 'multiply';
    tctx.fillStyle = color;
    tctx.fillRect(0, 0, width, height);
    ctx.globalCompositeOperation = 'lighter';
    ctx.drawImage(tint, 0, 0);
  }
  ctx.globalCompositeOperation = 'source-over';
}

async function drawTiles(
  image: TiledImage,
  ctx: Context2D,
  concurrency: number,
  signal?: AbortSignal,
) {
  const cells: [number, number][] = [];
  for (let row = 0; row < image.tilesDown; row++) {
    for (let col = 0; col < image.tilesAcross; col++) cells.push([col, row]);
  }
  await pool(cells, concurrency, async ([col, row]) => {
    signal?.throwIfAborted();
    const tile = await image.readTile(col, row, signal);
    if (!tile) return;
    const bitmap = await decodeTile(tile, signal);
    ctx.drawImage(bitmap, col * image.tileWidth, row * image.tileHeight);
    bitmap.close();
  });
}

/** Reads every tile of an image and composes it into one bitmap. */
export async function renderImage(image: TiledImage, options: RenderOptions = {}): Promise<ImageBitmap> {
  const { signal, concurrency = 6, background = '#ffffff', maxPixels = DEFAULT_MAX_PIXELS } = options;
  const { width, height } = image;
  if (width * height > maxPixels) {
    throw new SlideError(
      'PREVIEW_TOO_LARGE',
      `Image is ${width}×${height}px (over the ${maxPixels.toLocaleString('en')} px limit). ` +
        'The file probably has no pyramid; raise `maxPixels` to render it anyway.',
    );
  }
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d') as Context2D | null;
  if (!ctx) throw new SlideError('UNSUPPORTED_CODEC', 'Canvas 2D is not available');
  if (image.channels?.length) {
    // Fluorescence: tint each greyscale channel with its colour and add them on black.
    const layers = [];
    for (const { image: channel, color } of image.channels) {
      const bitmap = await renderImage(channel, { ...options, background: '#000000' });
      const lctx = createCanvas(width, height).getContext('2d') as Context2D;
      lctx.drawImage(bitmap, 0, 0);
      layers.push({ bitmap, color, gain: channelGain(lctx, width, height) });
    }
    composeChannels(ctx, width, height, layers);
    for (const layer of layers) layer.bitmap.close();
  } else {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, height);
    await drawTiles(image, ctx, concurrency, signal);
  }
  signal?.throwIfAborted();
  return 'transferToImageBitmap' in canvas ? canvas.transferToImageBitmap() : createImageBitmap(canvas);
}

/**
 * Renders the preview of a slide: by default its top pyramid level, i.e. the one with
 * the least detail, which is also the one that needs the fewest bytes.
 */
export async function renderPreview(input: SlideInput | Slide, options: PreviewOptions = {}): Promise<PreviewResult> {
  const { targetSize = DEFAULT_TARGET_SIZE, allowThumbnailFallback = true, ...renderOptions } = options;
  const slide = isSlide(input) ? input : await openSlide(input, { signal: options.signal });
  const level = pickPreviewLevel(slide, targetSize);
  try {
    let bitmap = await renderImage(level, renderOptions);
    // Some levels are padded to whole tiles (Philips): keep only the part that is the slide.
    const width = Math.min(bitmap.width, Math.max(1, Math.round(slide.width / level.downsample)));
    const height = Math.min(bitmap.height, Math.max(1, Math.round(slide.height / level.downsample)));
    if (width < bitmap.width - 1 || height < bitmap.height - 1) {
      const cropped = await createImageBitmap(bitmap, 0, 0, width, height);
      bitmap.close();
      bitmap = cropped;
    }
    return { slide, level, bitmap };
  } catch (error) {
    const thumbnail = slide.associated.thumbnail;
    if (allowThumbnailFallback && thumbnail && error instanceof SlideError && error.code === 'PREVIEW_TOO_LARGE') {
      return { slide, bitmap: await renderImage(thumbnail, renderOptions) };
    }
    throw error;
  }
}

/** Renders an associated image ('label', 'macro', 'thumbnail'…). */
export async function renderAssociated(slide: Slide, name: string, options: RenderOptions = {}): Promise<ImageBitmap> {
  const image = slide.associated[name];
  if (!image) throw new SlideError('INVALID_FILE', `The slide has no "${name}" image`);
  return renderImage(image, options);
}

/** Encodes a bitmap (e.g. a preview) as PNG/JPEG/WebP, handy for upload thumbnails. */
export async function bitmapToBlob(bitmap: ImageBitmap, type = 'image/webp', quality = 0.85): Promise<Blob> {
  const canvas = createCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
  ctx.drawImage(bitmap, 0, 0);
  if ('convertToBlob' in canvas) return canvas.convertToBlob({ type, quality });
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Encoding failed'))), type, quality),
  );
}
