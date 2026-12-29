// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 PiesP

import { classifyWorkerError } from '@services/conversion-worker/classify-worker-error';

describe('classifyWorkerError', () => {
  it('distinguishes decoder frame dimensions from memory exhaustion', () => {
    expect(classifyWorkerError('Decoded frame dimensions exceed the per-frame memory limit')).toBe(
      'FRAME_DIMENSION_LIMIT'
    );
    expect(classifyWorkerError('Worker ran out of memory')).toBe('OUT_OF_MEMORY');
  });

  it('classifies conversion limits separately from memory exhaustion', () => {
    expect(classifyWorkerError('GIF output byte limit exceeded (268435456)')).toBe(
      'OUTPUT_BYTE_LIMIT'
    );
    expect(classifyWorkerError('WebP output frame limit exceeded (9000)')).toBe(
      'OUTPUT_FRAME_LIMIT'
    );
    expect(classifyWorkerError('Decoder input packet limit exceeded (36000 packet limit)')).toBe(
      'INPUT_PACKET_LIMIT'
    );
  });

  it('recognizes a WebP encoder failure', () => {
    expect(classifyWorkerError('WebP frame encoding failed')).toBe('ENCODER_ERROR');
  });

  it('classifies opaque worker exceptions as unknown', () => {
    expect(classifyWorkerError('Frame processing failed: {"excPtr":1087288}')).toBe('UNKNOWN');
  });
});
