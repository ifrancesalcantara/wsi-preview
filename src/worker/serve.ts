import { SlideError } from '../errors';
import { checkSlide } from './job';
import type { FromWorker, ToWorker } from './protocol';

interface WorkerScope {
  addEventListener(type: 'message', listener: (event: MessageEvent<ToWorker>) => void): void;
  postMessage(message: FromWorker, transfer: Transferable[]): void;
}

/**
 * Answers `createPreviewPool` requests inside a worker. The bundled worker calls it for you;
 * call it yourself in your own worker module when you need custom decoders there:
 *
 * ```ts
 * // my-preview-worker.ts
 * import { registerDecoder } from 'wsi-preview';
 * import { servePreviews } from 'wsi-preview/worker';
 * registerDecoder('jpeg2000', myDecoder);
 * servePreviews();
 * ```
 */
export function servePreviews(scope: WorkerScope = self as unknown as WorkerScope): void {
  const jobs = new Map<number, AbortController>();
  scope.addEventListener('message', async ({ data: message }) => {
    if (message.type === 'abort') {
      jobs.get(message.id)?.abort();
      return;
    }
    if (message.type !== 'check') return;
    const controller = new AbortController();
    jobs.set(message.id, controller);
    try {
      const result = await checkSlide(message.input, { ...message.options, signal: controller.signal });
      const bitmaps = [result.bitmap, ...Object.values(result.associated)].filter((b): b is ImageBitmap => !!b);
      scope.postMessage({ type: 'result', id: message.id, result }, bitmaps);
    } catch (error) {
      const name = error instanceof Error ? error.name : 'Error';
      scope.postMessage(
        {
          type: 'error',
          id: message.id,
          error: {
            name,
            code: error instanceof SlideError ? error.code : undefined,
            message: error instanceof Error ? error.message : String(error),
          },
        },
        [],
      );
    } finally {
      jobs.delete(message.id);
    }
  });
}
