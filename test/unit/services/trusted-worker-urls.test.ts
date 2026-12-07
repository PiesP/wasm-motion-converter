// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('@services/conversion-worker/worker.ts?worker&url', () => ({
  default: 'https://dropconvert.example/assets/worker-fixture.js',
}));
vi.mock('@services/webp-encoder-worker.ts?worker&url', () => ({
  default: 'https://dropconvert.example/assets/webp-encoder-worker-fixture.js',
}));

const origin = 'https://dropconvert.example';
const conversionURL = `${origin}/assets/worker-fixture.js`;
const encoderURL = `${origin}/assets/webp-encoder-worker-fixture.js`;
const serviceWorkerURL = `${origin}/service-worker.js`;

const constructWorker = vi.fn();
const registerWorker = vi.fn();

class FixtureWorker {
  constructor(url: unknown, options: unknown) {
    constructWorker(url, options);
    throw new Error('Fixture stops after Worker construction');
  }
}

beforeEach(() => {
  vi.resetModules();
  constructWorker.mockClear();
  registerWorker.mockReset();
  registerWorker.mockRejectedValue(new Error('Fixture stops after registration'));
  vi.stubGlobal('location', new URL(`${origin}/document`));
  vi.stubGlobal('Worker', FixtureWorker);
  vi.stubGlobal('navigator', { serviceWorker: { register: registerWorker } });
});
afterEach(() => vi.unstubAllGlobals());

async function tryConversionWorker() {
  const { runPipelineViaWorker, WorkerUnavailableError } =
    await import('@services/conversion-worker/main-thread-proxy');
  await expect(
    runPipelineViaWorker(
      new ArrayBuffer(0),
      { codec: 'vp09.00.10.08', codedWidth: 16, codedHeight: 16 },
      {
        format: 'gif',
        quality: 'medium',
        fps: 30,
        scale: 1,
        trimStart: 0,
        trimEnd: 0,
        maxFrames: 100,
        maxOutputBytes: 1024,
      },
      () => {}
    )
  ).rejects.toBeInstanceOf(WorkerUnavailableError);
}

describe('executable asset policies', () => {
  it('creates exact named policies lazily and passes the trusted objects to native sinks', async () => {
    const approved = new Map<string, { fixture: string }>();
    const createPolicy = vi.fn(
      (name: string, rules: { createScriptURL(input: string): string }) => ({
        createScriptURL(input: string) {
          const object = { fixture: rules.createScriptURL(input) };
          approved.set(name, object);
          return object;
        },
      })
    );
    vi.stubGlobal('trustedTypes', { createPolicy });

    const { WebpWorkerPool } = await import('@services/worker-pool');
    const { registerServiceWorker } = await import('@/sw-register');
    expect(createPolicy).not.toHaveBeenCalled();

    await tryConversionWorker();
    const pool = new WebpWorkerPool(2);
    pool.terminate();
    await registerServiceWorker();
    await registerServiceWorker();

    expect(createPolicy).toHaveBeenCalledTimes(3);
    expect(constructWorker.mock.calls[0]?.[0]).toBe(approved.get('dropconvert-conversion-worker'));
    expect(constructWorker.mock.calls[2]?.[0]).toBe(approved.get('dropconvert-webp-worker'));
    expect(registerWorker.mock.lastCall?.[0]).toBe(approved.get('dropconvert-service-worker'));
    expect(constructWorker).toHaveBeenNthCalledWith(
      1,
      approved.get('dropconvert-conversion-worker'),
      {
        type: 'module',
      }
    );
    expect(constructWorker).toHaveBeenNthCalledWith(2, approved.get('dropconvert-webp-worker'), {
      type: 'module',
    });
    expect(registerWorker).toHaveBeenLastCalledWith(approved.get('dropconvert-service-worker'), {
      type: 'module',
    });
    expect([...approved]).toEqual([
      ['dropconvert-conversion-worker', { fixture: conversionURL }],
      ['dropconvert-webp-worker', { fixture: encoderURL }],
      ['dropconvert-service-worker', { fixture: serviceWorkerURL }],
    ]);
    for (const [name, rules] of createPolicy.mock.calls) {
      const expected = approved.get(name)?.fixture;
      if (!expected) throw new Error(`No branded input for ${name}`);
      expect(rules.createScriptURL(expected)).toBe(expected);
      expect(() => rules.createScriptURL(`${expected}?extra`)).toThrow(TypeError);
      expect(() => rules.createScriptURL(`${origin}/assets/unlisted.js`)).toThrow(TypeError);
      expect(() => rules.createScriptURL(expected.replace('.example', '.example.invalid'))).toThrow(
        TypeError
      );
    }
  });

  it('retains the unavailability paths when policy creation is denied', async () => {
    vi.stubGlobal('trustedTypes', {
      createPolicy() {
        throw new TypeError('Policy disallowed');
      },
    });
    await tryConversionWorker();
    const { WebpWorkerPool } = await import('@services/worker-pool');
    const { registerServiceWorker } = await import('@/sw-register');
    const pool = new WebpWorkerPool(1);
    expect(pool.activeWorkers).toBe(0);
    pool.terminate();
    expect(await registerServiceWorker()).toEqual({ supported: true, registered: false });
    expect(constructWorker).not.toHaveBeenCalled();
    expect(registerWorker).not.toHaveBeenCalled();
  });

  it('passes the original URL types when the browser has no Trusted Types API', async () => {
    vi.stubGlobal('trustedTypes', undefined);
    await tryConversionWorker();
    const { WebpWorkerPool } = await import('@services/worker-pool');
    const { registerServiceWorker } = await import('@/sw-register');
    const pool = new WebpWorkerPool(1);
    pool.terminate();
    await registerServiceWorker();

    expect(constructWorker).toHaveBeenNthCalledWith(1, new URL(conversionURL), { type: 'module' });
    expect(constructWorker).toHaveBeenNthCalledWith(2, new URL(encoderURL), { type: 'module' });
    expect(registerWorker).toHaveBeenCalledWith('/service-worker.js', { type: 'module' });
  });
});
