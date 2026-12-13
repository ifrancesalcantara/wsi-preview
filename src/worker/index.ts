import { SlideError } from '../errors';
import { isRandomAccessSource, type SlideInput, type SlideSourceItem } from '../source';
import PreviewWorker from './entry?worker&inline';
import { checkSlide, type SlideCheck, type SlideCheckOptions } from './job';
import type { FromWorker, ToWorker, WorkerItem } from './protocol';

export { checkSlide, type SlideCheck, type SlideCheckOptions } from './job';
export { servePreviews } from './serve';
export { summarizeSlide, type SlideSummary } from '../summary';
export { groupSlideFiles } from '../files';

export interface PreviewPoolOptions {
  /**
   * Number of workers. Default: 2 (or 1 on single-core machines). 0 runs everything on the
   * main thread, which is also the fallback where workers or OffscreenCanvas are missing.
   */
  workers?: number;
  /** Slides checked at the same time by each worker (they mostly wait for I/O). Default 2. */
  concurrency?: number;
  /**
   * Starts a worker. Default: the worker bundled with this package. Pass your own to register
   * custom decoders inside it (see `servePreviews`), or when your CSP forbids blob: workers.
   */
  createWorker?: () => Worker;
}

export interface PreviewPool {
  /**
   * Checks one slide: summary, preview, label and macro. Calls are queued, so it is fine to
   * call it for every dropped file at once. Rejects only if the input cannot be opened.
   */
  check(input: SlideInput, options?: SlideCheckOptions): Promise<SlideCheck>;
  /** Stops the workers and rejects whatever is still queued. */
  terminate(): void;
  /** Workers actually running (0 = main thread). */
  readonly workers: number;
}

interface Job {
  input: SlideInput;
  options: SlideCheckOptions;
  resolve(result: SlideCheck): void;
  reject(error: unknown): void;
}

interface Slot {
  worker?: Worker;
  running: number;
  pending: Map<number, Job>;
}

const abortError = () => new DOMException('The operation was aborted.', 'AbortError');

/** Plain items a worker can receive: blobs travel by reference, URLs are made absolute. */
function toWorkerItems(input: SlideInput): WorkerItem[] | undefined {
  const items: SlideSourceItem[] =
    input instanceof Blob || typeof input === 'string' || input instanceof URL || isRandomAccessSource(input)
      ? [input]
      : Array.from(input as Iterable<SlideSourceItem>);
  const base = typeof location !== 'undefined' ? location.href : undefined;
  const out: WorkerItem[] = [];
  for (const item of items) {
    if (item instanceof Blob) out.push(item);
    else if (typeof item === 'string' || item instanceof URL) out.push(new URL(String(item), base).href);
    else return undefined; // custom RandomAccessSource: functions cannot be posted
  }
  return out;
}

function workersAvailable(): boolean {
  return typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined';
}

/**
 * A queue of slide checks run in Web Workers, so that previewing dozens of dropped files
 * keeps the page responsive. Decoding, deflate/LZW, fluorescence compositing and canvas
 * work all happen off the main thread; the results come back as transferable ImageBitmaps.
 *
 * Custom decoders registered with `registerDecoder` on the main thread do not exist inside
 * the bundled worker: register them in your own worker (`createWorker` + `servePreviews`).
 */
export function createPreviewPool(options: PreviewPoolOptions = {}): PreviewPool {
  const concurrency = Math.max(1, options.concurrency ?? 2);
  const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 2 : 2;
  const wanted = options.workers ?? Math.min(2, Math.max(1, cores - 1));
  const count = wanted > 0 && (options.createWorker || workersAvailable()) ? wanted : 0;
  const queue: Job[] = [];
  let nextId = 1;
  let terminated = false;

  const start = options.createWorker ?? (() => new PreviewWorker());
  const slots: Slot[] = Array.from({ length: Math.max(1, count) }, () => ({ running: 0, pending: new Map() }));

  const finish = (slot: Slot, id: number) => {
    slot.pending.delete(id);
    slot.running--;
    pump();
  };

  const attach = (slot: Slot) => {
    const worker = start();
    worker.addEventListener('message', ({ data }: MessageEvent<FromWorker>) => {
      const job = slot.pending.get(data.id);
      if (!job) return;
      finish(slot, data.id);
      if (data.type === 'result') job.resolve(data.result);
      else if (data.error.name === 'AbortError') job.reject(abortError());
      else if (data.error.code) job.reject(new SlideError(data.error.code, data.error.message));
      else job.reject(new Error(data.error.message));
    });
    worker.addEventListener('error', (event) => {
      // The worker died (e.g. blocked by CSP): fail its jobs, run later ones on the main thread.
      for (const [id, job] of slot.pending) {
        job.reject(new SlideError('SOURCE_ERROR', `Preview worker failed: ${event.message || 'could not start'}`));
        slot.pending.delete(id);
      }
      slot.running = 0;
      worker.terminate();
      slot.worker = undefined;
      pump();
    });
    slot.worker = worker;
  };
  if (count) slots.forEach(attach);

  const run = (slot: Slot, job: Job) => {
    slot.running++;
    const items = slot.worker ? toWorkerItems(job.input) : undefined;
    const { signal, ...rest } = job.options;
    if (!slot.worker || !items) {
      // Main thread: no workers, or a custom source that cannot be posted.
      const id = nextId++;
      slot.pending.set(id, job);
      checkSlide(job.input, job.options).then(job.resolve, job.reject).finally(() => finish(slot, id));
      return;
    }
    const id = nextId++;
    slot.pending.set(id, job);
    const worker = slot.worker;
    signal?.addEventListener('abort', () => worker.postMessage({ type: 'abort', id } satisfies ToWorker), { once: true });
    worker.postMessage({ type: 'check', id, input: items, options: rest } satisfies ToWorker);
  };

  function pump() {
    while (queue.length) {
      const slot = slots.reduce((a, b) => (b.running < a.running ? b : a));
      if (slot.running >= concurrency) return;
      const job = queue.shift()!;
      if (job.options.signal?.aborted) {
        job.reject(abortError());
        continue;
      }
      run(slot, job);
    }
  }

  return {
    get workers() {
      return slots.filter((s) => s.worker).length;
    },
    check(input, checkOptions = {}) {
      if (terminated) return Promise.reject(new SlideError('SOURCE_ERROR', 'The preview pool was terminated'));
      return new Promise<SlideCheck>((resolve, reject) => {
        const job: Job = { input, options: checkOptions, resolve, reject };
        checkOptions.signal?.addEventListener(
          'abort',
          () => {
            const index = queue.indexOf(job);
            if (index >= 0) {
              queue.splice(index, 1);
              reject(abortError());
            }
          },
          { once: true },
        );
        queue.push(job);
        pump();
      });
    },
    terminate() {
      terminated = true;
      for (const job of queue.splice(0)) job.reject(abortError());
      for (const slot of slots) {
        slot.worker?.terminate();
        for (const job of slot.pending.values()) job.reject(abortError());
        slot.pending.clear();
      }
    },
  };
}
