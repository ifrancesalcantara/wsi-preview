import { isAbortError, SlideError, type SlideErrorCode } from '../errors';
import { openSlide } from '../open';
import { renderAssociated, renderPreview, type PreviewOptions } from '../render';
import type { SlideInput } from '../source';
import { summarizeSlide, type SlideSummary } from '../summary';

export interface SlideCheckOptions extends Omit<PreviewOptions, 'signal'> {
  /** Associated images to render as well. Default ['label', 'macro']. */
  associated?: readonly string[];
  signal?: AbortSignal;
}

/** Everything an upload screen needs about one slide. Plain data and bitmaps: it crosses worker boundaries. */
export interface SlideCheck {
  summary: SlideSummary;
  /** The preview, unless it could not be rendered (see `previewError`). */
  bitmap?: ImageBitmap;
  /** Pyramid level the preview was rendered from (absent when the stored thumbnail was used). */
  level?: { index: number; width: number; height: number; downsample: number };
  /** Why there is no preview, e.g. a JPEG 2000 slide with no decoder registered. */
  previewError?: { code?: SlideErrorCode; message: string };
  /** The requested associated images that the slide has and that could be rendered. */
  associated: Record<string, ImageBitmap>;
}

const describeError = (error: unknown): { code?: SlideErrorCode; message: string } => ({
  code: error instanceof SlideError ? error.code : undefined,
  message: error instanceof Error ? error.message : String(error),
});

/**
 * Opens a slide and renders its preview plus its label and macro. Only failing to open the
 * file throws (it is not a slide we can read). A preview or label that cannot be rendered is
 * reported in the result instead, so the rest still shows.
 */
export async function checkSlide(input: SlideInput, options: SlideCheckOptions = {}): Promise<SlideCheck> {
  const { associated: names = ['label', 'macro'], signal, ...renderOptions } = options;
  const slide = await openSlide(input, { signal });
  const result: SlideCheck = { summary: summarizeSlide(slide), associated: {} };
  const settle = async <T>(task: () => Promise<T>, onError?: (error: unknown) => void): Promise<T | undefined> => {
    try {
      return await task();
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error;
      onError?.(error);
      return undefined;
    }
  };
  await Promise.all([
    settle(
      async () => {
        const preview = await renderPreview(slide, { ...renderOptions, signal });
        result.bitmap = preview.bitmap;
        if (preview.level) {
          const { index, width, height, downsample } = preview.level;
          result.level = { index, width, height, downsample };
        }
      },
      (error) => (result.previewError = describeError(error)),
    ),
    ...names
      .filter((name) => name in slide.associated)
      .map((name) =>
        settle(async () => {
          result.associated[name] = await renderAssociated(slide, name, {
            signal,
            maxPixels: renderOptions.maxPixels,
            concurrency: renderOptions.concurrency,
          });
        }),
      ),
  ]);
  return result;
}
