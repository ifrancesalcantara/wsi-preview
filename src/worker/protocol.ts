import type { SlideErrorCode } from '../errors';
import type { SlideCheck, SlideCheckOptions } from './job';

export type WorkerItem = Blob | string;

export type ToWorker =
  | { type: 'check'; id: number; input: WorkerItem[]; options: Omit<SlideCheckOptions, 'signal'> }
  | { type: 'abort'; id: number };

export type FromWorker =
  | { type: 'result'; id: number; result: SlideCheck }
  | { type: 'error'; id: number; error: { name: string; code?: SlideErrorCode; message: string } };
