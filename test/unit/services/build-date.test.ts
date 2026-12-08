import { afterEach, expect, it, vi } from 'vite-plus/test';

import { loadBuildDate } from '../../../src/build-date';
import { formatBuildDate, parseBuildDate } from '../../../src/utils/build-date';

const source = 'a'.repeat(40);
const newer = 'b'.repeat(40);
const origin = 'https://example.test';

afterEach(() => vi.unstubAllGlobals());

it('accepts UTC build minutes and legacy dates with the requested build identity and exact schema', () => {
  expect(parseBuildDate({ sourceSha: source, date: '2024-02-29' }, source)).toBe('2024-02-29');
  expect(parseBuildDate({ sourceSha: null, date: '2024-02-29' }, null)).toBe('2024-02-29');
  expect(parseBuildDate({ sourceSha: source, date: '2024-02-29T03:07Z' }, source)).toBe(
    '2024-02-29T03:07Z'
  );
  for (const metadata of [
    { sourceSha: source, date: '2025-02-29' },
    { sourceSha: source, date: '2024-13-01' },
    { sourceSha: source, date: '2024-02-29T00:00:00Z' },
    { sourceSha: source, date: '2025-02-29T12:05Z' },
    { sourceSha: source, date: '2024-02-29T24:00Z' },
    { sourceSha: source, date: '2024-02-29T12:60Z' },
    { sourceSha: source, date: '2024-02-29T12:05+00:00' },
    { sourceSha: source, date: '2024-02-29', extra: 1 },
    { sourceSha: newer, date: '2024-02-29' },
    { sourceSha: null, date: '2024-02-29' },
    [],
    null,
  ])
    expect(parseBuildDate(metadata, source)).toBeNull();
});

it('formats UTC minutes in the active locale and preserves the precision of older dates', () => {
  expect(formatBuildDate('2026-12-03T03:07Z', 'ko')).toBe('2026년 12월 03일 03시 07분');
  expect(formatBuildDate('2026-01-02T00:00Z', 'ko')).toBe('2026년 01월 02일 00시 00분');
  expect(formatBuildDate('2026-12-03T03:07Z', 'en')).toMatch(/December 3, 2026.*03:07/);
  expect(formatBuildDate('2026-12-03', 'ko')).toBe('2026년 12월 3일');
});

it('cancels a rejected metadata response without reading or displaying its contents', async () => {
  vi.stubGlobal('location', { href: origin + '/' });
  const cancel = vi.fn();
  const body = new ReadableStream({ cancel });
  const response = new Response(body, {
    headers: { 'content-type': 'application/json', 'content-length': '99999' },
  });
  Object.defineProperty(response, 'url', { value: origin + '/build-date.json' });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
  expect(await loadBuildDate(null)).toBeNull();
  expect(cancel).toHaveBeenCalledOnce();
});

it('refreshes a rebuilt source and reuses only a previously observed matching date offline', async () => {
  vi.stubGlobal('location', { href: origin + '/' });
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', fetcher);
  const send = (sourceSha: string | null, date: string) => {
    const response = Response.json({ sourceSha, date });
    Object.defineProperty(response, 'url', { value: origin + '/build-date.json' });
    fetcher.mockResolvedValueOnce(response);
  };
  send(source, '2026-11-22T23:58Z');
  expect(await loadBuildDate(source)).toBe('2026-11-22T23:58Z');
  send(source, '2026-11-22T23:59Z');
  expect(await loadBuildDate(source)).toBe('2026-11-22T23:59Z');
  send(newer, '2026-11-24');
  expect(await loadBuildDate(source)).toBe('2026-11-22T23:59Z');
  fetcher.mockRejectedValueOnce(new TypeError('offline'));
  expect(await loadBuildDate(source)).toBe('2026-11-22T23:59Z');

  fetcher.mockResolvedValue(new Response(null, { status: 204 }));
  expect(await loadBuildDate(source)).toBe('2026-11-22T23:59Z');
  expect(await loadBuildDate(newer)).toBeNull();
  expect(await loadBuildDate(null)).toBeNull();
});
