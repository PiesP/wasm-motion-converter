// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

/** IndexedDB refused a GIF write because it exceeded the browser's storage quota. */
export class GifStorageQuotaError extends Error {
  readonly code = 'STORAGE_QUOTA_EXCEEDED' as const;

  constructor(cause: DOMException) {
    super('GIF write exceeded the browser storage quota', { cause });
    this.name = 'GifStorageQuotaError';
  }
}

/** The decoder can wrap a storage failure as a frame-processing error. */
export function findGifStorageQuotaError(error: unknown): GifStorageQuotaError | undefined {
  let current = error;
  for (let depth = 0; depth < 16 && current instanceof Error; depth++) {
    if (current instanceof GifStorageQuotaError) return current;
    current = current.cause;
  }
  return undefined;
}
