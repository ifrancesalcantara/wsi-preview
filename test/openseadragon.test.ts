import { describe, expect, it } from 'vitest';
import { openSlide, type Slide, type SlideLevel } from '../src';
import { createTileSource } from '../src/openseadragon';
import { fixture } from './helpers';

/** Stand-in for OpenSeadragon: its TileSource copies the options onto the instance. */
const FakeOpenSeadragon = {
  TileSource: class {
    constructor(options: object) {
      Object.assign(this, options);
    }
  },
};

type Source = {
  maxLevel: number;
  getLevelScale(level: number): number;
  getTileWidth(level: number): number;
  getNumTiles(level: number): { x: number; y: number };
  getTileUrl(level: number, x: number, y: number): string;
  downloadTileStart(job: object): void;
  downloadTileAbort(job: object): void;
};

function level(index: number, width: number, height: number, downsample: number, tile = 256, read?: SlideLevel['readTile']): SlideLevel {
  return {
    index,
    width,
    height,
    downsample,
    tileWidth: tile,
    tileHeight: tile,
    tilesAcross: Math.ceil(width / tile),
    tilesDown: Math.ceil(height / tile),
    readTile: read ?? (async () => null),
  };
}

function slideOf(width: number, height: number, levels: SlideLevel[]): Slide {
  return { format: 'tiff', width, height, levels, associated: {}, metadata: { properties: {} }, files: ['x.tif'] };
}

describe('OpenSeadragon tile source', () => {
  it("maps the slide's own levels, smallest first", async () => {
    const slide = await openSlide(fixture('pyramid-deflate.ome.tif'));
    const source = createTileSource(FakeOpenSeadragon, slide) as unknown as Source;
    expect(source.maxLevel).toBe(2);
    expect([0, 1, 2].map((l) => source.getLevelScale(l))).toEqual([1 / 4, 1 / 2, 1]);
    expect([0, 1, 2].map((l) => source.getNumTiles(l))).toEqual(
      [2, 1, 0].map((i) => ({ x: slide.levels[i].tilesAcross, y: slide.levels[i].tilesDown })),
    );
  });

  it('keeps non power-of-two downsamples (SVS 1, 4, 16)', () => {
    const slide = slideOf(10000, 8000, [level(0, 10000, 8000, 1), level(1, 2500, 2000, 4), level(2, 625, 500, 16)]);
    const source = createTileSource(FakeOpenSeadragon, slide) as unknown as Source;
    expect(source.getLevelScale(0)).toBe(1 / 16);
    expect(source.getNumTiles(0)).toEqual({ x: 3, y: 2 });
    expect(source.getNumTiles(2)).toEqual({ x: 40, y: 32 });
  });

  it('drops the tiles of padded levels that fall outside the slide (Philips)', () => {
    // 1000 px wide slide, level downsample 8 → 125 px of image, but stored padded to 512 px.
    const slide = slideOf(1000, 600, [level(0, 1000, 600, 1), level(1, 512, 512, 8)]);
    const source = createTileSource(FakeOpenSeadragon, slide) as unknown as Source;
    expect(source.getNumTiles(0)).toEqual({ x: 1, y: 1 });
  });

  it('reads the stored tile of the right level and cancels on abort', async () => {
    const reads: [number, number, number][] = [];
    const reader = (index: number): SlideLevel['readTile'] => async (x, y, signal) => {
      reads.push([index, x, y]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      signal?.throwIfAborted();
      return null;
    };
    const slide = slideOf(2048, 2048, [level(0, 2048, 2048, 1, 256, reader(0)), level(1, 512, 512, 4, 256, reader(1))]);
    const source = createTileSource(FakeOpenSeadragon, slide) as unknown as Source;

    const results: string[] = [];
    const job = (level: number, x: number, y: number) => ({
      src: source.getTileUrl(level, x, y),
      userData: {},
      finish: () => results.push(`finish ${level}`),
      fail: (message: string) => results.push(`fail ${level}: ${message}`),
    });
    const aborted = job(1, 7, 3);
    source.downloadTileStart(job(0, 1, 0));
    source.downloadTileStart(aborted);
    source.downloadTileAbort(aborted);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(reads).toEqual([[1, 1, 0], [0, 7, 3]]);
    // Node has no canvas, so the first job fails after reading; the aborted one stays silent.
    expect(results).toHaveLength(1);
    expect(results[0]).toMatch(/^fail 0/);
  });
});
