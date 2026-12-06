import { describe, expect, it } from 'vitest';
import { buildJpeg } from '../src';

const SOI = [0xff, 0xd8];
const EOI = [0xff, 0xd9];
const DQT = [0xff, 0xdb, 0x00, 0x04, 0x01, 0x02];
const JFIF = [0xff, 0xe0, 0x00, 0x06, 0x4a, 0x46, 0x49, 0x46];
const SOS = [0xff, 0xda, 0x00, 0x02, 0x11, 0x22];

describe('buildJpeg', () => {
  it('merges JPEGTables into abbreviated tiles', () => {
    const out = buildJpeg({
      data: Uint8Array.from([...SOI, ...SOS, ...EOI]),
      jpegTables: Uint8Array.from([...SOI, ...DQT, ...EOI]),
      photometric: 'ycbcr',
      samplesPerPixel: 3,
    });
    expect(Array.from(out)).toEqual([...SOI, ...DQT, ...SOS, ...EOI]);
  });

  it('marks RGB-encoded JPEG with an Adobe segment and drops JFIF', () => {
    const out = Array.from(
      buildJpeg({ data: Uint8Array.from([...SOI, ...JFIF, ...DQT, ...SOS, ...EOI]), photometric: 'rgb', samplesPerPixel: 3 }),
    );
    expect(out.slice(0, 4)).toEqual([...SOI, 0xff, 0xee]);
    expect(String.fromCharCode(...out.slice(6, 11))).toBe('Adobe');
    expect(out[17]).toBe(0); // transform = 0 (no YCbCr)
    expect(out.slice(18)).toEqual([...DQT, ...SOS, ...EOI]);
  });
});
