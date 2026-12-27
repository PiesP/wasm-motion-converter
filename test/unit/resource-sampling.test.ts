// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { describe, expect, it, vi } from 'vite-plus/test';

import {
  captureSamplesDuringOperation,
  conversionCpuSeconds,
  nextQuietResourceSampleCount,
  processCpuDeltaSeconds,
} from '../e2e/fixtures/resource-sampling';

describe('resource profiling CPU intervals', () => {
  const browser = { id: 1, type: 'browser', cpuTime: 10 };
  const renderer = { id: 2, type: 'renderer', cpuTime: 4 };
  const previous = { cpuProcesses: [browser, renderer], pssMB: 100, samplingAttempts: 1 };

  it('clears a quiet streak when an exited process masks CPU in the surviving process', () => {
    const busy = { ...browser, cpuTime: 11 };
    const afterExit = { ...previous, cpuProcesses: [busy] };
    const stillBusy = { ...afterExit, cpuProcesses: [{ ...busy, cpuTime: 12 }] };
    const count = nextQuietResourceSampleCount(previous, afterExit, 1);

    expect(count).toBe(0);
    expect(nextQuietResourceSampleCount(afterExit, stillBusy, count)).toBe(0);
    expect(nextQuietResourceSampleCount(stillBusy, stillBusy, count)).toBe(1);
    expect(nextQuietResourceSampleCount(stillBusy, stillBusy, 1)).toBe(2);
  });

  it('rejects an incomplete intermediate conversion interval even when endpoints agree', () => {
    const retry = { ...previous, samplingAttempts: 2 };
    expect(conversionCpuSeconds([previous, retry, previous])).toBeNull();
    expect(conversionCpuSeconds([previous])).toBeNull();
    expect(conversionCpuSeconds([retry, previous, previous])).toBe(0);
  });

  it('requires matching identities and monotonic individual counters', () => {
    const initial = previous.cpuProcesses;

    expect(processCpuDeltaSeconds(initial, [renderer, { ...browser, cpuTime: 10.25 }])).toBe(0.25);
    expect(processCpuDeltaSeconds(initial, [...initial, { ...renderer, id: 3 }])).toBeNull();
    expect(processCpuDeltaSeconds(initial, [browser, { ...renderer, id: 3 }])).toBeNull();
    expect(processCpuDeltaSeconds(initial, [browser, { ...renderer, type: 'GPU' }])).toBeNull();
    expect(processCpuDeltaSeconds(initial, [browser, browser])).toBeNull();
    expect(
      processCpuDeltaSeconds(initial, [
        { ...browser, cpuTime: 11 },
        { ...renderer, cpuTime: 3 },
      ])
    ).toBeNull();
    expect(processCpuDeltaSeconds(initial, [browser, { ...renderer, cpuTime: NaN }])).toBeNull();
  });

  it('requires complete observation and preserves both quiet thresholds', () => {
    const withCpu = (cpuTime: number) => ({ id: 1, type: 'browser', cpuTime });
    const idle = { ...previous, cpuProcesses: [withCpu(0)] };
    const atLimit = { ...idle, cpuProcesses: [withCpu(0.05)], pssMB: 92 };

    expect(nextQuietResourceSampleCount(idle, atLimit, 1)).toBe(2);
    expect(nextQuietResourceSampleCount(idle, { ...atLimit, samplingAttempts: 2 }, 1)).toBe(0);
    expect(nextQuietResourceSampleCount(idle, { ...atLimit, pssMB: 91 }, 1)).toBe(0);
    expect(
      nextQuietResourceSampleCount(idle, { ...atLimit, cpuProcesses: [withCpu(0.051)] }, 1)
    ).toBe(0);
  });
});

describe('resource sampling orchestration', () => {
  it('preserves the operation failure when concurrent sampling also fails', async () => {
    const operationFailure = new Error('operation failed');
    const samplingFailure = new Error('sampling failed');
    let announceSamplingFailure!: () => void;
    const samplingFailed = new Promise<void>((resolve) => {
      announceSamplingFailure = resolve;
    });
    const sample = vi
      .fn<() => Promise<number>>()
      .mockResolvedValueOnce(1)
      .mockImplementationOnce(async () => {
        announceSamplingFailure();
        throw samplingFailure;
      });
    const operation = vi.fn(async () => {
      await samplingFailed;
      throw operationFailure;
    });

    let thrown: unknown;
    try {
      await captureSamplesDuringOperation({
        sample,
        waitForInterval: async () => {},
        operation,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toEqual([operationFailure, samplingFailure]);
    expect(sample).toHaveBeenCalledTimes(2);
    expect(operation).toHaveBeenCalledOnce();
  });
});
