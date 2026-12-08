import { describe, expect, it } from 'vitest';
import { decodeToRGBA, openSlide, pickPreviewLevel } from '../src';
import { fixture, pattern } from './helpers';

describe('TIFF reader (fixtures written by tifffile / Pillow)', () => {
  it('finds an OME-TIFF pyramid stored in SubIFDs', async () => {
    const slide = await openSlide(fixture('pyramid-deflate.ome.tif'));
    expect(slide.format).toBe('ome-tiff');
    expect(slide.levels.map((l) => [l.width, l.height, l.downsample])).toEqual([
      [640, 480, 1],
      [320, 240, 2],
      [160, 120, 4],
    ]);
    expect(pickPreviewLevel(slide, 0).width).toBe(160);
    expect(pickPreviewLevel(slide, 300).width).toBe(320);
    expect(pickPreviewLevel(slide, 5000).width).toBe(640);
  });

  it('decodes deflate + predictor tiles to the exact pixels', async () => {
    const slide = await openSlide(fixture('pyramid-deflate.ome.tif'));
    const level = slide.levels[2]; // base[::4, ::4] of a 640×480 pattern
    expect([level.tilesAcross, level.tilesDown]).toEqual([2, 1]);
    const tile = (await level.readTile(1, 0))!;
    expect(tile.codec).toBe('deflate');
    expect(tile.predictor).toBe(2);
    const rgba = await decodeToRGBA(tile);
    for (const [x, y] of [[0, 0], [5, 7], [31, 119]]) {
      const i = (y * tile.width + x) * 4;
      expect([rgba[i], rgba[i + 1], rgba[i + 2]]).toEqual(pattern((128 + x) * 4, y * 4, 640, 480));
    }
  });

  it('decodes striped LZW (odd sizes)', async () => {
    const slide = await openSlide(fixture('stripped-lzw.tif'));
    expect(slide.levels).toHaveLength(1);
    const level = slide.levels[0];
    let checked = 0;
    for (let row = 0; row < level.tilesDown; row++) {
      const tile = (await level.readTile(0, row))!;
      expect(tile.codec).toBe('lzw');
      const rgba = await decodeToRGBA(tile);
      for (let y = 0; y < tile.height; y++) {
        for (let x = 0; x < tile.width; x++) {
          const i = (y * tile.width + x) * 4;
          expect([rgba[i], rgba[i + 1], rgba[i + 2]]).toEqual(pattern(x, row * level.tileHeight + y, 97, 61));
          checked++;
        }
      }
    }
    expect(checked).toBe(97 * 61);
  });

  it('decodes grayscale deflate', async () => {
    const slide = await openSlide(fixture('gray-deflate.tif'));
    const tile = (await slide.levels[0].readTile(0, 0))!;
    const rgba = await decodeToRGBA(tile);
    const i = (10 * 50 + 20) * 4;
    expect([rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]]).toEqual([pattern(20, 10, 50, 40)[0], pattern(20, 10, 50, 40)[0], pattern(20, 10, 50, 40)[0], 255]);
  });

  it('rejects unknown files with a clear error', async () => {
    await expect(openSlide(new File(['hello'], 'notes.txt'))).rejects.toMatchObject({ code: 'UNSUPPORTED_FORMAT' });
    await expect(openSlide(new File(['x'], 'slide.mrxs'))).rejects.toThrow(/MIRAX/);
  });
});
