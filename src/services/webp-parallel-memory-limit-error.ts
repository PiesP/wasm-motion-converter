// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { ConversionMemoryLimitError } from './conversion-memory-limit-error';

/** Shared WebP frame processing budget, distinct from output and packet limits. */
export class WebpFrameMemoryLimitError extends ConversionMemoryLimitError {
  constructor(message: string) {
    super(message);
    this.name = 'WebpFrameMemoryLimitError';
  }
}

/** A parallel frame budget failure for which a single-task attempt is available. */
export class WebpParallelMemoryLimitError extends ConversionMemoryLimitError {
  constructor(cause: WebpFrameMemoryLimitError) {
    super(cause.message);
    this.name = 'WebpParallelMemoryLimitError';
    this.cause = cause;
  }
}
