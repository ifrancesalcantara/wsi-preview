import { decodeTile } from './decode';
import { SlideError } from './errors';
import { channelGain, composeChannels, createCanvas, pickPreviewLevel, renderImage } from './render';
import type { Slide, SlideLevel } from './types';

/**
 * The parts of the OpenSeadragon namespace this module uses. Pass the real one
 * (`import OpenSeadragon from 'openseadragon'`); it is not bundled.
 */
export interface OpenSeadragonLike {
  TileSource: new (options: object) => unknown;
}

export interface TileSourceOptions {
  /** Fill colour behind missing tiles. Default white (glass); black for fluorescence. */
  background?: string;
}

/** The OpenSeadragon image job handed to `downloadTileStart` (OpenSeadragon 5+). */
interface ImageJob {
  userData: { controller?: AbortController };
  postData?: unknown;
  finish(data: unknown, request: null, dataType: string): void;
  fail(message: string, request: null): void;
}

function toBitmap(canvas: OffscreenCanvas | HTMLCanvasElement): Promise<ImageBitmap> | ImageBitmap {
  return 'transferToImageBitmap' in canvas ? canvas.transferToImageBitmap() : createImageBitmap(canvas);
}

/** Image pixels of `level` covered by OpenSeadragon tiles, clipped to the slide (Philips pads its levels). */
function levelGeometry(slide: Slide, level: SlideLevel) {
  const width = slide.width / level.downsample;
  const height = slide.height / level.downsample;
  // 1e-6: downsamples are ratios of integers, so width/downsample can land a hair above a whole tile.
  const across = Math.min(level.tilesAcross, Math.ceil(width / level.tileWidth - 1e-6));
  const down = Math.min(level.tilesDown, Math.ceil(height / level.tileHeight - 1e-6));
  return { across, down };
}

/**
 * Turns a slide opened with `openSlide` into an OpenSeadragon tile source, for full
 * zoom with no tile server. Tiles are read from the slide's own pyramid, one stored tile
 * per OpenSeadragon tile, from a local `File` or over HTTP Range requests.
 *
 * ```ts
 * import OpenSeadragon from 'openseadragon';
 * const slide = await openSlide(files);
 * OpenSeadragon({ element, tileSources: createTileSource(OpenSeadragon, slide) });
 * ```
 *
 * Requires OpenSeadragon 5 or later (custom `downloadTileStart`).
 */
export function createTileSource<O extends OpenSeadragonLike>(
  OpenSeadragon: O,
  slide: Slide,
  options: TileSourceOptions = {},
): InstanceType<O['TileSource']> {
  if (!slide.levels.length) throw new SlideError('INVALID_FILE', 'The slide has no pyramid levels');
  // OpenSeadragon numbers levels from the smallest (0) to full resolution (maxLevel).
  const levels = [...slide.levels].reverse();
  const geometry = levels.map((level) => levelGeometry(slide, level));
  const fluorescent = levels.some((level) => level.channels?.length);
  const background = options.background ?? (fluorescent ? '#000000' : '#ffffff');
  const top = levels[levels.length - 1];
  const id = `${slide.files.join('+')}#${Math.random().toString(36).slice(2)}`;

  // Fluorescence: brighten every tile by the same per-channel gain, measured on the preview
  // level, so that tiles match each other (a per-tile stretch would make a patchwork).
  let gains: Promise<number[]> | undefined;
  const channelGains = () =>
    (gains ??= (async () => {
      const preview = pickPreviewLevel(slide);
      return Promise.all(
        (preview.channels ?? []).map(async ({ image }) => {
          const bitmap = await renderImage(image, { background: '#000000' });
          const { width, height } = bitmap;
          const ctx = createCanvas(width, height).getContext('2d') as OffscreenCanvasRenderingContext2D;
          ctx.drawImage(bitmap, 0, 0);
          bitmap.close();
          return channelGain(ctx, width, height);
        }),
      );
    })());

  async function renderTile(level: SlideLevel, x: number, y: number, signal: AbortSignal): Promise<ImageBitmap> {
    const { tileWidth: width, tileHeight: height } = level;
    const readBitmap = async (image: { readTile: SlideLevel['readTile'] }) => {
      const tile = await image.readTile(x, y, signal);
      return tile ? decodeTile(tile, signal) : undefined;
    };
    if (level.channels?.length) {
      const [g, layers] = await Promise.all([channelGains(), Promise.all(level.channels.map(({ image }) => readBitmap(image)))]);
      signal.throwIfAborted();
      const canvas = createCanvas(width, height);
      composeChannels(
        canvas.getContext('2d') as OffscreenCanvasRenderingContext2D,
        width,
        height,
        level.channels.flatMap(({ color }, i) => {
          const bitmap = layers[i];
          return bitmap ? [{ bitmap, color, gain: g[i] ?? 1 }] : [];
        }),
      );
      for (const bitmap of layers) bitmap?.close();
      return toBitmap(canvas);
    }
    const bitmap = await readBitmap(level);
    signal.throwIfAborted();
    // A stored tile of the full grid size is handed over as is.
    if (bitmap && bitmap.width >= width && bitmap.height >= height) return bitmap;
    // Smaller (edge) or missing tiles get the background behind them.
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D;
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, height);
    if (bitmap) {
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
    }
    return toBitmap(canvas);
  }

  const source = new OpenSeadragon.TileSource({
    width: slide.width,
    height: slide.height,
    tileWidth: top.tileWidth,
    tileHeight: top.tileHeight,
    tileOverlap: 0,
    minLevel: 0,
    maxLevel: levels.length - 1,
    // Own properties override OpenSeadragon's power-of-two pyramid with the slide's levels.
    getLevelScale: (level: number) => 1 / levels[level].downsample,
    getTileWidth: (level: number) => levels[level].tileWidth,
    getTileHeight: (level: number) => levels[level].tileHeight,
    getNumTiles: (level: number) => {
      const { across, down } = geometry[level] ?? { across: 0, down: 0 };
      const Point = (OpenSeadragon as unknown as { Point?: new (x: number, y: number) => unknown }).Point;
      return Point ? new Point(across, down) : { x: across, y: down };
    },
    getTileUrl: (level: number, x: number, y: number) => `wsi-preview://${id}/${level}/${x}_${y}`,
    hasTransparency: () => false,
    downloadTileStart(job: ImageJob & { src?: string }) {
      const match = /\/(\d+)\/(\d+)_(\d+)$/.exec(job.src ?? '');
      if (!match) return job.fail('[wsi-preview] Unexpected tile URL', null);
      const [level, x, y] = match.slice(1).map(Number);
      const controller = new AbortController();
      job.userData.controller = controller;
      renderTile(levels[level], x, y, controller.signal).then(
        (bitmap) => job.finish(bitmap, null, 'imageBitmap'),
        (error: unknown) => {
          if (!controller.signal.aborted) job.fail(`[wsi-preview] ${(error as Error)?.message ?? error}`, null);
        },
      );
    },
    downloadTileAbort(job: ImageJob) {
      job.userData.controller?.abort();
    },
  });
  return source as InstanceType<O['TileSource']>;
}
