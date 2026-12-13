import { describe, expect, it } from 'vitest';
import { groupSlideFiles, openSlide, summarizeSlide } from '../src';
import { createPreviewPool } from '../src/worker';
import { fixture } from './helpers';

const file = (name: string, path = '') => Object.assign(new File([new Uint8Array(4)], name), { webkitRelativePath: path });

describe('upload helpers', () => {
  it('summarises a slide as plain data', async () => {
    const summary = summarizeSlide(await openSlide(fixture('pyramid-deflate.ome.tif')));
    expect(summary).toMatchObject({ format: 'ome-tiff', width: 640, height: 480, levels: 3, hasLabel: false, hasMacro: false });
    expect(JSON.parse(JSON.stringify(summary))).toEqual(JSON.parse(JSON.stringify(summary)));
  });

  it('groups dropped files into slides', () => {
    const groups = groupSlideFiles([
      file('a.svs'),
      file('level-0.dcm', 'case1/slideA/level-0.dcm'),
      file('notes.txt'),
      file('.DS_Store'),
      file('level-1.dcm', 'case1/slideA/level-1.dcm'),
      file('IM000001', 'case1/slideB/IM000001'),
      file('b.ndpi'),
    ]);
    expect(groups.map((g) => g.map((f) => f.name))).toEqual([['a.svs'], ['level-0.dcm', 'level-1.dcm'], ['IM000001'], ['b.ndpi']]);
  });

  it('checks slides on the main thread when there are no workers, reporting preview failures', async () => {
    const pool = createPreviewPool({ workers: 0 });
    expect(pool.workers).toBe(0);
    // Node has no canvas: the slide opens, the preview cannot be drawn, the summary still comes back.
    const result = await pool.check(fixture('pyramid-deflate.ome.tif'));
    expect(result.summary.format).toBe('ome-tiff');
    expect(result.bitmap).toBeUndefined();
    expect(result.previewError?.message).toBeTruthy();
    await expect(pool.check(new File([new Uint8Array(64)], 'notes.bin'))).rejects.toMatchObject({ code: 'UNSUPPORTED_FORMAT' });
  });

  it('cancels queued checks and refuses work after terminate', async () => {
    const pool = createPreviewPool({ workers: 0, concurrency: 1 });
    const controller = new AbortController();
    const first = pool.check(fixture('pyramid-deflate.ome.tif'));
    const second = pool.check(fixture('pyramid-deflate.ome.tif'), { signal: controller.signal });
    controller.abort();
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    await first;
    pool.terminate();
    await expect(pool.check(fixture('pyramid-deflate.ome.tif'))).rejects.toMatchObject({ code: 'SOURCE_ERROR' });
  });
});
