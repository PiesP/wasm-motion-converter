// SPDX-License-Identifier: MIT
// Copyright (c) 2025 PiesP

// Mock cdn-config BEFORE any other imports (vi.mock is hoisted)
vi.mock('@utils/cdn-config', () => ({
  getRuntimeDepVersion: () => '0.12.10',
  getCDNProviders: () => [],
  esmShModuleUrl: 'https://esm.sh/mock',
}));

import { validateVideoFile } from '@utils/file-validation';
import { describe, expect, it, vi } from 'vite-plus/test';

// Mock translation function that returns the key with optional params
const mockT = vi.fn((key: string, params?: Record<string, string | number>) => {
  const messages: Record<string, string> = {
    'validation.fileTooLarge': 'File too large (max 500MB). Please trim or compress your video.',
    'validation.unsupportedFormat': 'Unsupported format. Please choose a common video format.',
    'validation.unsupportedMimeType': `Unsupported video format (${params?.mimeType ?? 'unknown'}). Please convert your file first.`,
  };
  return messages[key] ?? key;
});

describe('validateVideoFile', () => {
  it('accepts valid MP4 file with correct MIME', async () => {
    const file = new File(['dummy'], 'video.mp4', { type: 'video/mp4' });
    const result = await validateVideoFile(file, mockT);
    expect(result.valid).toBe(true);
    expect(result.error).toBeUndefined();
  });

  it('accepts valid WebM file', async () => {
    const file = new File(['dummy'], 'video.webm', { type: 'video/webm' });
    const result = await validateVideoFile(file, mockT);
    expect(result.valid).toBe(true);
  });

  it('accepts valid MOV file', async () => {
    const file = new File(['dummy'], 'video.mov', { type: 'video/quicktime' });
    const result = await validateVideoFile(file, mockT);
    expect(result.valid).toBe(true);
  });

  it('accepts file with unsupported MIME but valid extension', async () => {
    const file = new File(['dummy'], 'video.mp4', { type: '' });
    const result = await validateVideoFile(file, mockT);
    expect(result.valid).toBe(true);
  });

  it('accepts file with valid extension in uppercase', async () => {
    const file = new File(['dummy'], 'video.MP4', { type: '' });
    const result = await validateVideoFile(file, mockT);
    expect(result.valid).toBe(true);
  });

  it('admits only a valid leading MP4 box up to the extended size limit', async () => {
    const maximum = 16 * 1024 ** 3;
    const standard = 500 * 1024 * 1024;
    const ftyp = new Uint8Array(16);
    const field = new DataView(ftyp.buffer);
    field.setUint32(0, 16);
    field.setUint32(4, 0x66747970);
    const file = (name: string, size: number, data: Uint8Array<ArrayBuffer>) => {
      const input = new File([data], name);
      Object.defineProperty(input, 'size', { value: size });
      return input;
    };
    for (const size of [
      512 * 1024 ** 2,
      512 * 1024 ** 2 + 1,
      2 ** 31,
      2 ** 32 - 1,
      2 ** 32,
      2 ** 32 + 1,
      maximum,
    ]) {
      const source = file('clip.mp4', size, ftyp);
      const read = vi.spyOn(source, 'slice');
      expect((await validateVideoFile(source, mockT)).valid).toBe(true);
      expect(read).toHaveBeenCalledExactlyOnceWith(0, 16);
    }
    expect((await validateVideoFile(file('clip.mp4', maximum + 1, ftyp), mockT)).valid).toBe(false);
    expect(
      (await validateVideoFile(file('clip.mp4', standard + 1, Uint8Array.of(0x47)), mockT)).valid
    ).toBe(false);
    field.setUint32(0, 17);
    expect((await validateVideoFile(file('clip.mp4', standard + 1, ftyp), mockT)).valid).toBe(
      false
    );
  });

  it('admits an extended EBML prefix only within the bounded File range', async () => {
    const testFile = (prefix: number[], length: number) => {
      const bytes = new Uint8Array(16);
      bytes.set(prefix);
      const input = new File([bytes], 'clip.webm', { type: 'video/webm' });
      Object.defineProperty(input, 'size', { value: length });
      return input;
    };
    const magic = [0x1a, 0x45, 0xdf, 0xa3];
    for (const length of [500 * 1024 ** 2 + 1, 2 ** 32 + 1, 16 * 1024 ** 3]) {
      const source = testFile([...magic, 0x9f], length);
      const read = vi.spyOn(source, 'slice');
      expect((await validateVideoFile(source, mockT)).valid).toBe(true);
      expect(read).toHaveBeenCalledExactlyOnceWith(0, 16);
    }
    for (const prefix of [
      [...magic, 0xff],
      [...magic, 0x80],
      [...magic, 0],
      [0x47],
      [0, 0, 0, 0, 0x47],
    ]) {
      expect((await validateVideoFile(testFile(prefix, 2 ** 32), mockT)).valid).toBe(false);
    }
    const tooLarge = testFile([...magic, 0x9f], 16 * 1024 ** 3 + 1);
    const read = vi.spyOn(tooLarge, 'slice');
    expect((await validateVideoFile(tooLarge, mockT)).valid).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it('rejects file with unsupported MIME and no valid extension', async () => {
    const file = new File(['dummy'], 'video.xyz', { type: 'application/octet-stream' });
    const result = await validateVideoFile(file, mockT);
    expect(result.valid).toBe(false);
    expect(result.error).toContain('Unsupported');
  });

  it('rejects file with video/* MIME but unsupported extension (not in supported list)', async () => {
    const file = new File(['dummy'], 'video.xyz', { type: 'video/x-unsupported' });
    const result = await validateVideoFile(file, mockT);
    expect(result.valid).toBe(false);
    expect(result.error).toContain('Unsupported video format');
  });

  it('rejects file with no MIME and no valid extension', async () => {
    const file = new File(['dummy'], 'video.xyz', { type: '' });
    const result = await validateVideoFile(file, mockT);
    expect(result.valid).toBe(false);
  });

  it('handles case-insensitive MIME matching', async () => {
    const file = new File(['dummy'], 'video.mp4', { type: 'VIDEO/MP4' });
    const result = await validateVideoFile(file, mockT);
    expect(result.valid).toBe(true);
  });

  it('accepts all supported MIME types', async () => {
    const mimes = [
      'video/mp4',
      'video/quicktime',
      'video/webm',
      'video/x-msvideo',
      'video/x-matroska',
      'video/x-m4v',
      'video/ogg',
      'video/mpeg',
      'video/mp2t',
      'video/x-ms-wmv',
      'video/x-flv',
    ];
    for (const mime of mimes) {
      const file = new File(['dummy'], 'video.mp4', { type: mime });
      const result = await validateVideoFile(file, mockT);
      expect(result.valid).toBe(true);
    }
  });

  it('accepts all supported extensions', async () => {
    const exts = [
      'mp4',
      'mov',
      'webm',
      'avi',
      'mkv',
      'm4v',
      'ogv',
      'mpg',
      'mpeg',
      'ts',
      'mts',
      'm2ts',
      'wmv',
      'flv',
    ];
    for (const ext of exts) {
      const file = new File(['dummy'], `video.${ext}`, { type: '' });
      const result = await validateVideoFile(file, mockT);
      expect(result.valid).toBe(true);
    }
  });
});
