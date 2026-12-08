import { mkdirSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { openSlide, pickPreviewLevel } from '../src';
import { randomUid, writeDicomInstance } from '../src/synthetic/dicom-writer';
import { fixtureBytes } from './helpers';

const jpeg = fixtureBytes('tile.jpg');
const tagged = (i: number) => {
  // distinct bytes per frame so we can tell frames apart (JPEG comment segment)
  const comment = new TextEncoder().encode(`frame-${i}`);
  const out = new Uint8Array(jpeg.length + 4 + comment.length);
  out.set(jpeg.subarray(0, 2));
  out.set([0xff, 0xfe, 0, comment.length + 2], 2);
  out.set(comment, 6);
  out.set(jpeg.subarray(2), 6 + comment.length);
  return out;
};

function dicomFiles(): File[] {
  const common = { studyUid: randomUid(), seriesUid: randomUid(), frameOfReferenceUid: randomUid() };
  const levels = [
    [300, 200],
    [150, 100],
    [75, 50],
  ];
  const files = levels.map(([w, h], i) => {
    const frames = Array.from({ length: Math.ceil(w / 64) * Math.ceil(h / 64) }, (_, f) => tagged(f));
    const parts = writeDicomInstance({
      ...common,
      kind: 'VOLUME',
      derived: i > 0,
      instanceNumber: i + 1,
      totalWidth: w,
      totalHeight: h,
      tileWidth: 64,
      tileHeight: 64,
      frames,
      pixelSpacingMm: 0.00025 * 2 ** i,
      emptyOffsetTable: i === 2,
    });
    return new File(parts as BlobPart[], `level-${i}.dcm`);
  });
  files.push(
    new File(
      writeDicomInstance({ ...common, kind: 'LABEL', instanceNumber: 9, totalWidth: 64, totalHeight: 64, tileWidth: 64, tileHeight: 64, frames: [jpeg] }) as BlobPart[],
      'label.dcm',
    ),
  );
  return files;
}

describe('DICOM WSI', () => {
  it('assembles a pyramid from files given in any order', async () => {
    const files = dicomFiles();
    if (process.env.WSI_DUMP) {
      mkdirSync(`${process.env.WSI_DUMP}/dicom`, { recursive: true });
      for (const f of files) writeFileSync(`${process.env.WSI_DUMP}/dicom/${f.name}`, new Uint8Array(await f.arrayBuffer()));
    }
    const slide = await openSlide([files[3], files[2], files[0], files[1], new File(['junk'], 'DICOMDIR.txt')]);
    expect(slide.format).toBe('dicom');
    expect(slide.levels.map((l) => [l.width, l.height, l.downsample])).toEqual([
      [300, 200, 1],
      [150, 100, 2],
      [75, 50, 4],
    ]);
    expect(Object.keys(slide.associated)).toEqual(['label']);
    expect(slide.metadata.mpp).toBeCloseTo(0.25);
    expect(pickPreviewLevel(slide, 0).width).toBe(75);
  });

  it('maps tiles to frames, with and without a basic offset table', async () => {
    const slide = await openSlide(dicomFiles());
    for (const level of [slide.levels[0], slide.levels[2]]) {
      const row = level.tilesDown - 1;
      const tile = (await level.readTile(1, row))!;
      expect(tile).toMatchObject({ codec: 'jpeg', photometric: 'ycbcr', width: 64, height: 64 });
      const expected = tagged(row * level.tilesAcross + 1);
      // DICOM pads odd-length fragments with one zero byte after the JPEG EOI.
      expect(tile.data.length - expected.length).toBeLessThanOrEqual(1);
      expect(tile.data.subarray(0, expected.length)).toEqual(expected);
    }
  });
});
