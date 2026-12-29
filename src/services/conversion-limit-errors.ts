// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { OutputLimitError } from './output-limits';

export class DecoderInputPacketLimitError extends Error {
  readonly code = 'INPUT_PACKET_LIMIT' as const;

  constructor(limit: number) {
    super(`Decoder input packet limit exceeded (${limit} packet limit)`);
    this.name = 'DecoderInputPacketLimitError';
  }
}

export type ConversionLimitCode = OutputLimitError['code'] | DecoderInputPacketLimitError['code'];

/** The decoder may wrap the limiting failure with frame-processing context. */
export function findConversionLimitCode(error: unknown): ConversionLimitCode | undefined {
  let current = error;
  for (let depth = 0; depth < 16 && current instanceof Error; depth++) {
    if (current instanceof OutputLimitError || current instanceof DecoderInputPacketLimitError)
      return current.code;
    current = current.cause;
  }
  return undefined;
}

/** Diagnostics from untyped failures can still carry an explicit limit. */
export function classifyConversionLimitMessage(message: string): ConversionLimitCode | undefined {
  if (/output byte limit exceeded/i.test(message)) return 'OUTPUT_BYTE_LIMIT';
  if (/output frame limit exceeded/i.test(message)) return 'OUTPUT_FRAME_LIMIT';
  if (/input packet limit exceeded/i.test(message)) return 'INPUT_PACKET_LIMIT';
  return undefined;
}
