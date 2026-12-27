// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

export interface ChromiumProcessInfo {
  type: string;
  id: number;
  cpuTime: number;
}

export function processCpuDeltaSeconds(
  previous: readonly ChromiumProcessInfo[],
  current: readonly ChromiumProcessInfo[]
): number | null {
  if (previous.length === 0 || previous.length !== current.length) return null;

  const byId = new Map(previous.map((process) => [process.id, process]));
  let total = 0;
  for (const process of current) {
    const before = byId.get(process.id);
    if (
      !before ||
      before.type !== process.type ||
      !Number.isFinite(before.cpuTime) ||
      !Number.isFinite(process.cpuTime) ||
      before.cpuTime < 0 ||
      process.cpuTime < before.cpuTime
    ) {
      return null;
    }
    total += process.cpuTime - before.cpuTime;
    byId.delete(process.id);
  }
  return Number.isFinite(total) ? total : null;
}

interface ResourceIntervalSample {
  cpuProcesses: readonly ChromiumProcessInfo[];
  pssMB: number;
  samplingAttempts: number;
}

function intervalCpuSeconds(previous: ResourceIntervalSample, current: ResourceIntervalSample) {
  // A replacement snapshot can omit a process seen earlier in the interval.
  if (current.samplingAttempts !== 1) return null;
  return processCpuDeltaSeconds(previous.cpuProcesses, current.cpuProcesses);
}

export function conversionCpuSeconds(samples: readonly ResourceIntervalSample[]): number | null {
  if (samples.length < 2) return null;
  let total = 0;
  for (let i = 1; i < samples.length; i++) {
    const delta = intervalCpuSeconds(samples[i - 1]!, samples[i]!);
    if (delta === null) return null;
    total += delta;
  }
  return Number.isFinite(total) ? total : null;
}

export function nextQuietResourceSampleCount(
  previous: ResourceIntervalSample,
  current: ResourceIntervalSample,
  consecutive: number
): number {
  const cpuDelta = intervalCpuSeconds(previous, current);
  const pssDelta = Math.abs(current.pssMB - previous.pssMB);
  return cpuDelta !== null && cpuDelta <= 0.05 && pssDelta <= 8 ? consecutive + 1 : 0;
}

interface CaptureSamplesOptions<T, Sample> {
  sample: () => Promise<Sample>;
  waitForInterval: () => Promise<void>;
  operation: () => Promise<T>;
}

export async function captureSamplesDuringOperation<T, Sample>({
  sample,
  waitForInterval,
  operation,
}: CaptureSamplesOptions<T, Sample>): Promise<{ result: T; samples: Sample[] }> {
  const samples = [await sample()];
  let sampling = true;
  let samplingFailure: unknown;
  let hasSamplingFailure = false;
  const sampler = (async () => {
    while (sampling) {
      await waitForInterval();
      if (sampling) samples.push(await sample());
    }
  })().catch((error: unknown) => {
    samplingFailure = error;
    hasSamplingFailure = true;
    sampling = false;
  });

  let result: T | undefined;
  let operationFailure: unknown;
  let hasOperationFailure = false;
  try {
    result = await operation();
  } catch (error) {
    operationFailure = error;
    hasOperationFailure = true;
  } finally {
    sampling = false;
    await sampler;
  }

  if (!hasSamplingFailure) {
    try {
      samples.push(await sample());
    } catch (error) {
      samplingFailure = error;
      hasSamplingFailure = true;
    }
  }

  if (hasOperationFailure && hasSamplingFailure) {
    throw new AggregateError(
      [operationFailure, samplingFailure],
      'Resource operation and sampling both failed'
    );
  }
  if (hasOperationFailure) throw operationFailure;
  if (hasSamplingFailure) throw samplingFailure;

  return { result: result as T, samples };
}
