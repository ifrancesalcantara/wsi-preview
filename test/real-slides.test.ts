// Opt-in check against real public slides from the OpenSlide test data
// (https://openslide.cs.cmu.edu/download/openslide-testdata/). Files are read over
// HTTP Range requests, exactly as the browser would: nothing is downloaded whole or
// written to disk. Run with: npm run test:real
import { describe, expect, it } from 'vitest';
import { openSlide, pickPreviewLevel, urlSource, type TiledImage } from '../src';

const BASE = 'https://openslide.cs.cmu.edu/download/openslide-testdata/';

interface Expected {
  format: string;
  levels: number;
  preview: string;
  associated: string[];
  codec: string;
}

const CASES: Record<string, Expected> = {
  'Aperio/CMU-1.svs': { format: 'svs', levels: 3, preview: '2875x2057', associated: ['label', 'macro', 'thumbnail'], codec: 'jpeg/rgb' },
  'Aperio/CMU-1-Small-Region.svs': { format: 'svs', levels: 1, preview: '2220x2967', associated: ['label', 'macro', 'thumbnail'], codec: 'jpeg/rgb' },
  'Aperio/CMU-1-JP2K-33005.svs': { format: 'svs', levels: 3, preview: '2875x2055', associated: ['label', 'macro', 'thumbnail'], codec: 'jpeg2000/rgb' },
  'Generic-TIFF/CMU-1.tiff': { format: 'tiff', levels: 9, preview: '359x257', associated: [], codec: 'jpeg/ycbcr' },
  'Hamamatsu/CMU-1.ndpi': { format: 'ndpi', levels: 4, preview: '800x596', associated: ['macro'], codec: 'jpeg/ycbcr' },
  'Hamamatsu/Hamamatsu-2.ndpi': { format: 'ndpi', levels: 6, preview: '960x1224', associated: ['macro'], codec: 'jpeg/ycbcr' },
  'Philips-TIFF/Philips-1.tiff': { format: 'philips-tiff', levels: 8, preview: '512x512', associated: [], codec: 'jpeg/ycbcr' },
  'Philips-TIFF/Philips-4.tiff': { format: 'philips-tiff', levels: 9, preview: '512x512', associated: ['macro'], codec: 'jpeg/ycbcr' },
  'Philips-TIFF/Philips-2.tiff': { format: 'philips-tiff', levels: 10, preview: '512x512', associated: ['macro'], codec: 'jpeg/ycbcr' },
  'Argos/Argos-1.avs': { format: 'tiff', levels: 8, preview: '1019x448', associated: ['image-9', 'thumbnail'], codec: 'jpeg/ycbcr' },
  'Huron/Huron-1.tif': { format: 'tiff', levels: 3, preview: '377x657', associated: ['label', 'macro', 'thumbnail'], codec: 'jpeg/ycbcr' },
  'Ventana/Ventana-1.bif': { format: 'tiff', levels: 8, preview: '384x336', associated: ['image-1', 'label'], codec: 'jpeg/ycbcr' },
  'Leica/Leica-1.scn': { format: 'leica-scn', levels: 5, preview: '576x600', associated: ['macro'], codec: 'jpeg/ycbcr' },
  'Leica/Leica-3.scn': { format: 'leica-scn', levels: 6, preview: '607x414', associated: ['macro', 'region-2', 'region-3', 'region-4', 'region-5', 'region-6', 'region-7', 'region-8'], codec: 'jpeg/ycbcr' },
  'Leica/Leica-Fluorescence-1.scn': { format: 'leica-scn', levels: 4, preview: '296x396', associated: ['macro', 'macro-2'], codec: 'jpeg/minisblack' },
};

async function firstTile(image: TiledImage) {
  for (let row = 0; row < image.tilesDown; row++) {
    for (let col = 0; col < image.tilesAcross; col++) {
      const tile = await image.readTile(col, row);
      if (tile) return tile;
    }
  }
  return null;
}

describe.skipIf(!process.env.WSI_REAL)('real slides (OpenSlide test data, over HTTP Range)', () => {
  for (const [path, expected] of Object.entries(CASES)) {
    it(path, async () => {
      let bytes = 0;
      const remote = await urlSource(BASE + path);
      const source = { ...remote, read: async (o: number, l: number, s?: AbortSignal) => { const d = await remote.read(o, l, s); bytes += d.length; return d; } };
      const slide = await openSlide(source);
      const level = pickPreviewLevel(slide);
      expect(slide.format).toBe(expected.format);
      expect(slide.levels).toHaveLength(expected.levels);
      expect(`${level.width}x${level.height}`).toBe(expected.preview);
      expect(Object.keys(slide.associated).sort()).toEqual(expected.associated);
      const tile = (await firstTile(level))!;
      expect(`${tile.codec}/${tile.photometric}`).toBe(expected.codec);
      expect(bytes).toBeLessThan(Math.max(remote.size * 0.05, 256 * 1024)); // headers + one tile
    }, 120_000);
  }

  it('reports NDPI files over 4 GB as unsupported', async () => {
    const remote = await urlSource(BASE + 'Hamamatsu/Hamamatsu-1.ndpi');
    await expect(openSlide(remote)).rejects.toMatchObject({ code: 'UNSUPPORTED_FORMAT' });
  }, 60_000);
});
