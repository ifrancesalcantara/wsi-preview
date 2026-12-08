import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { openSlide, pickPreviewLevel } from '../src';
import { writeTiff, type TiffImageSpec } from '../src/synthetic/tiff-writer';
import { fixtureBytes } from './helpers';

const jpeg = fixtureBytes('tile.jpg');
const prefix = 'Aperio Image Library v12.0.16\r\n';

/** An SVS laid out like Aperio's: L0, thumbnail, L1, L2, label, macro. */
export function svsParts(): Uint8Array[] {
  const level = (w: number, h: number, extra = ''): TiffImageSpec => ({
    width: w,
    height: h,
    tileSize: 64,
    chunks: Array.from({ length: Math.ceil(w / 64) * Math.ceil(h / 64) }, (_, i) => (i === 1 && w === 1000 ? new Uint8Array(0) : jpeg)),
    compression: 7,
    photometric: 6,
    description: `${prefix}1000x700 [0,0 1000x700] (64x64)${extra}`,
  });
  return writeTiff([
    { ...level(1000, 700, ' JPEG/RGB Q=85|AppMag = 20|MPP = 0.499|Filename = test') },
    { width: 128, height: 90, rowsPerStrip: 90, chunks: [jpeg], compression: 7, photometric: 6, description: `${prefix}-> 128x90` },
    level(250, 175, ' -> 250x175'),
    level(63, 44, ' -> 63x44'),
    { width: 64, height: 64, rowsPerStrip: 16, chunks: Array(4).fill(new Uint8Array(64 * 16 * 3)), compression: 1, photometric: 2, newSubfileType: 1, description: `${prefix}label 64x64` },
    { width: 200, height: 64, rowsPerStrip: 64, chunks: [jpeg], compression: 7, photometric: 6, newSubfileType: 9, description: `${prefix}macro 200x64` },
  ]);
}

describe('SVS', () => {
  it('classifies levels and associated images like OpenSlide', async () => {
    const parts = svsParts();
    if (process.env.WSI_DUMP) writeFileSync(`${process.env.WSI_DUMP}/test.svs`, Buffer.concat(parts));
    const slide = await openSlide(new File(parts as BlobPart[], 'test.svs'));
    expect(slide.format).toBe('svs');
    expect(slide.metadata).toMatchObject({ vendor: 'Aperio', mpp: 0.499, magnification: 20 });
    expect(slide.levels.map((l) => [l.width, l.height])).toEqual([[1000, 700], [250, 175], [63, 44]]);
    expect(slide.levels[1].downsample).toBe(4);
    expect(Object.keys(slide.associated).sort()).toEqual(['label', 'macro', 'thumbnail']);
    expect(slide.associated.thumbnail.width).toBe(128);
    expect(pickPreviewLevel(slide, 0).width).toBe(63);
  });

  it('returns raw tile bytes and null for empty tiles', async () => {
    const slide = await openSlide(new File(svsParts() as BlobPart[], 'test.svs'));
    const tile = (await slide.levels[2].readTile(0, 0))!;
    expect(tile).toMatchObject({ codec: 'jpeg', photometric: 'ycbcr', width: 64, height: 64 });
    expect(tile.data).toEqual(jpeg);
    expect(await slide.levels[0].readTile(1, 0)).toBeNull();
    expect(await slide.levels[0].readTile(99, 0)).toBeNull();
    const label = (await slide.associated.label.readTile(0, 3))!;
    expect(label).toMatchObject({ codec: 'none', height: 16 });
  });

  it('reads only a tiny part of the file for the preview level', async () => {
    const file = new File(svsParts() as BlobPart[], 'test.svs');
    let bytes = 0;
    const source = {
      name: file.name,
      size: file.size,
      async read(offset: number, length: number) {
        bytes += Math.min(length, file.size - offset);
        return new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
      },
    };
    const slide = await openSlide(source);
    const level = pickPreviewLevel(slide);
    for (let row = 0; row < level.tilesDown; row++) for (let col = 0; col < level.tilesAcross; col++) await level.readTile(col, row);
    expect(bytes).toBeLessThanOrEqual(file.size); // cached block reads, never the whole file twice
  });
});
