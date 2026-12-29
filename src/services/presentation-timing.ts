// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

/** Half-open, source-timestamp interval after trimming. Values are integer microseconds. */
export interface PresentationInterval {
  startUs: number;
  endUs: number;
}

/**
 * Select the first source frame at or after each requested presentation boundary.
 * Boundaries stay anchored to the first visible frame, including across VFR gaps.
 * Time cadence and an explicitly requested source-frame gap are independent.
 * A VFR source can have far fewer visible frames than its reported average FPS.
 */
export function createPresentationSampler(
  sourceFps: number,
  decimation: number,
  minimumSourceFrameGap = 1,
  targetFps?: number
) {
  const ratio = Number.isFinite(decimation) && decimation > 1 ? decimation : 1;
  const fps = Number.isFinite(sourceFps) && sourceFps > 0 ? sourceFps : 1;
  const periodUs = targetFps === undefined ? (ratio * 1_000_000) / fps : 1_000_000 / targetFps;
  const minimumFrameGap =
    Number.isSafeInteger(minimumSourceFrameGap) && minimumSourceFrameGap > 0
      ? minimumSourceFrameGap
      : 1;
  let anchorUs: number | null = null;
  let nextBoundaryUs = 0;
  let nextBoundaryIndex = 0;
  let lastSelectedFrame = Number.NEGATIVE_INFINITY;

  return (startUs: number, frameNumber: number): boolean => {
    if (targetFps === undefined && ratio === 1 && minimumFrameGap === 1) return true;
    if (anchorUs === null) {
      anchorUs = startUs;
      nextBoundaryIndex = 1;
      nextBoundaryUs = startUs + Math.round(periodUs);
      lastSelectedFrame = frameNumber;
      return true;
    }
    // Container ticks may truncate to microseconds while the manual grid
    // rounds. Anchor-relative subtraction can differ by one microsecond.
    // On millisecond clocks (common in WebM), both the initial PTS
    // and the current PTS may have been rounded to that coarser tick.
    const tick = anchorUs % 1000 === 0 && startUs % 1000 === 0 ? 1000 : 1;
    const gridTime = targetFps === undefined ? startUs : startUs + tick;
    if (frameNumber - lastSelectedFrame < minimumFrameGap || gridTime < nextBoundaryUs) {
      return false;
    }
    lastSelectedFrame = frameNumber;
    nextBoundaryIndex = Math.max(
      nextBoundaryIndex + 1,
      Math.floor((gridTime - anchorUs) / periodUs) + 1
    );
    nextBoundaryUs = anchorUs + Math.round(nextBoundaryIndex * periodUs);
    // A rounded microsecond PTS can equal the rounded boundary even when its
    // floating ratio is a fraction below the exact boundary.
    while (nextBoundaryUs <= gridTime) {
      nextBoundaryIndex++;
      nextBoundaryUs = anchorUs + Math.round(nextBoundaryIndex * periodUs);
    }
    return true;
  };
}
