export type SlideErrorCode =
  | 'NO_INPUT'
  | 'UNSUPPORTED_FORMAT'
  | 'UNSUPPORTED_CODEC'
  | 'INVALID_FILE'
  | 'PREVIEW_TOO_LARGE'
  | 'SOURCE_ERROR';

/** Every error thrown on purpose by wsi-preview is a SlideError with a stable `code`. */
export class SlideError extends Error {
  readonly code: SlideErrorCode;
  constructor(code: SlideErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SlideError';
    this.code = code;
  }
}

export function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name: unknown }).name === 'AbortError'
  );
}
