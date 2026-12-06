import { SlideError } from './errors';
import { isDicom, openDicom } from './formats/dicom';
import { isTiff, openTiff } from './formats/tiff';
import { resolveSources, withBlockCache, type SlideInput } from './source';
import type { Slide } from './types';

export interface OpenOptions {
  signal?: AbortSignal;
}

const UNSUPPORTED_EXTENSIONS: Record<string, string> = {
  mrxs: '3DHISTECH MIRAX (.mrxs)',
  vms: 'Hamamatsu VMS',
  vmu: 'Hamamatsu VMU',
  isyntax: 'Philips iSyntax',
  czi: 'Zeiss CZI',
  scn: 'Leica SCN',
};

/**
 * Opens a whole-slide image from one or several files and reads only its headers.
 * Single-file formats (SVS, TIFF, OME-TIFF, NDPI) take one file; DICOM WSI takes
 * every instance of the series (one per level, plus label/overview), in any order.
 */
export async function openSlide(input: SlideInput, options: OpenOptions = {}): Promise<Slide> {
  const { signal } = options;
  const sources = (await resolveSources(input, signal)).map((s) => withBlockCache(s, 16 * 1024, 256));
  const sniffed = await Promise.all(
    sources.map(async (source) => ({ source, head: await source.read(0, Math.min(132, source.size), signal) })),
  );

  const dicom = sniffed.filter(({ head }) => isDicom(head));
  if (dicom.length) return openDicom(dicom.map((d) => d.source), signal);

  const tiffs = sniffed.filter(({ head }) => isTiff(head));
  if (tiffs.length) {
    // Several TIFFs: take the biggest (companion files are usually small).
    const main = tiffs.reduce((a, b) => (b.source.size > a.source.size ? b : a));
    return openTiff(main.source, main.head, signal);
  }

  for (const { source } of sniffed) {
    const extension = source.name.split('.').pop()?.toLowerCase() ?? '';
    const format = UNSUPPORTED_EXTENSIONS[extension];
    if (format) throw new SlideError('UNSUPPORTED_FORMAT', `${format} is not supported yet`);
  }
  throw new SlideError(
    'UNSUPPORTED_FORMAT',
    `Unrecognised file${sources.length > 1 ? 's' : ''}: ${sources.map((s) => s.name).join(', ')}. ` +
      'Supported: Aperio SVS, (OME/pyramidal) TIFF, NDPI, DICOM WSI.',
  );
}
