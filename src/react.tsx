import { useEffect, useRef, useState, type CSSProperties, type HTMLAttributes, type ReactNode } from 'react';
import { isAbortError } from './errors';
import { renderPreview, type PreviewOptions, type PreviewResult } from './render';
import type { SlideInput } from './source';

export type SlidePreviewSource = SlideInput | ((signal: AbortSignal) => Promise<SlideInput>);
export type SlidePreviewStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface SlidePreviewProps
  extends Omit<HTMLAttributes<HTMLDivElement>, 'onLoad' | 'onError'>,
    Pick<PreviewOptions, 'targetSize' | 'maxPixels' | 'background' | 'concurrency'> {
  /**
   * The slide: File/Blob, URL, RandomAccessSource, a list of them (multi-file formats),
   * or an async function that resolves to one. Functions receive an AbortSignal that
   * fires when the source changes or the component unmounts.
   * Memoise functions (useCallback): a new function identity triggers a new load.
   */
  source: SlidePreviewSource | null | undefined;
  /** How the image fits its box. Default 'contain'. */
  fit?: CSSProperties['objectFit'];
  /** Shown while loading. Default: a small "Loading…" label. */
  loadingFallback?: ReactNode;
  /** Shown on error. Default: the error message. */
  errorFallback?: ReactNode | ((error: Error) => ReactNode);
  onLoad?: (result: PreviewResult) => void;
  onError?: (error: Error) => void;
  onStatusChange?: (status: SlidePreviewStatus) => void;
}

const overlay: CSSProperties = {
  position: 'absolute',
  inset: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  textAlign: 'center',
  padding: 8,
  font: 'inherit',
};

/** Renders the lowest-detail pyramid level of a whole-slide image, entirely client-side. */
export function SlidePreview({
  source,
  targetSize,
  maxPixels,
  background,
  concurrency,
  fit = 'contain',
  loadingFallback,
  errorFallback,
  onLoad,
  onError,
  onStatusChange,
  style,
  ...rest
}: SlidePreviewProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [status, setStatus] = useState<SlidePreviewStatus>('idle');
  const [error, setError] = useState<Error>();
  const callbacks = useRef({ onLoad, onError, onStatusChange });
  callbacks.current = { onLoad, onError, onStatusChange };

  useEffect(() => {
    const update = (next: SlidePreviewStatus) => {
      setStatus(next);
      callbacks.current.onStatusChange?.(next);
    };
    if (source == null) {
      update('idle');
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    let bitmap: ImageBitmap | undefined;
    update('loading');
    setError(undefined);
    (async () => {
      const input = typeof source === 'function' ? await source(signal) : source;
      const result = await renderPreview(input, { signal, targetSize, maxPixels, background, concurrency });
      bitmap = result.bitmap;
      if (signal.aborted) return bitmap.close();
      const canvas = canvasRef.current;
      if (canvas) {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
      }
      update('ready');
      callbacks.current.onLoad?.(result);
    })().catch((reason: unknown) => {
      if (signal.aborted || isAbortError(reason)) return;
      const err = reason instanceof Error ? reason : new Error(String(reason));
      setError(err);
      update('error');
      callbacks.current.onError?.(err);
    });
    return () => {
      controller.abort();
      bitmap?.close();
    };
  }, [source, targetSize, maxPixels, background, concurrency]);

  return (
    <div
      data-status={status}
      aria-busy={status === 'loading'}
      style={{ position: 'relative', overflow: 'hidden', ...style }}
      {...rest}
    >
      <canvas
        ref={canvasRef}
        role="img"
        aria-label="Slide preview"
        style={{
          display: 'block',
          width: '100%',
          height: '100%',
          objectFit: fit,
          visibility: status === 'ready' ? 'visible' : 'hidden',
        }}
      />
      {status === 'loading' && (
        <div role="status" style={overlay}>
          {loadingFallback ?? 'Loading…'}
        </div>
      )}
      {status === 'error' && error && (
        <div role="alert" style={overlay}>
          {typeof errorFallback === 'function' ? errorFallback(error) : (errorFallback ?? error.message)}
        </div>
      )}
    </div>
  );
}

export default SlidePreview;
