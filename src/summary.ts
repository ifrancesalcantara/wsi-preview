import type { Slide, SlideFormat } from './types';

/** Plain, serialisable facts about a slide: what an upload form wants to show or validate. */
export interface SlideSummary {
  format: SlideFormat;
  vendor?: string;
  /** Full-resolution size in pixels. */
  width: number;
  height: number;
  /** Microns per pixel at full resolution, when the file says so. */
  mpp?: number;
  magnification?: number;
  /** Scanned area in millimetres, when the resolution is known. */
  physicalSize?: { width: number; height: number };
  /** Number of pyramid levels. 1 means no pyramid: slow to view, a likely export mistake. */
  levels: number;
  /** Names of the non-pyramid images stored with it ('label', 'macro', 'thumbnail'…). */
  associated: string[];
  /**
   * The file contains a label or macro photo of the glass slide. Those usually show the
   * handwritten or printed label: case numbers, sometimes patient names. Look before you share.
   */
  hasLabel: boolean;
  hasMacro: boolean;
  files: string[];
}

export function summarizeSlide(slide: Slide): SlideSummary {
  const { mpp, magnification, vendor } = slide.metadata;
  const associated = Object.keys(slide.associated);
  return {
    format: slide.format,
    vendor,
    width: slide.width,
    height: slide.height,
    mpp,
    magnification,
    physicalSize: mpp ? { width: (slide.width * mpp) / 1000, height: (slide.height * mpp) / 1000 } : undefined,
    levels: slide.levels.length,
    associated,
    hasLabel: associated.includes('label'),
    hasMacro: associated.some((name) => name === 'macro' || name.startsWith('macro-')),
    files: [...slide.files],
  };
}
