// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import {
  clampToStep,
  formatTimePrecise,
  isFullDuration,
  normalizeTrimSeconds,
  parseTimeInput,
  secondsToMicroseconds,
} from '@utils/trim-time';
import { describe, expect, it } from 'vite-plus/test';

describe('trim time helpers', () => {
  it('recognizes only the full-duration sentinel', () => {
    expect(isFullDuration(0)).toBe(true);
    expect(isFullDuration(5)).toBe(false);
    expect(isFullDuration(-1)).toBe(false);
    expect(isFullDuration(0.1)).toBe(false);
  });

  it.each([
    [1.05, 1.1],
    [1.04, 1],
    [0, 0],
    [-0.04, 0],
    [0.25, 0.3],
    [0.45, 0.5],
  ])('rounds %s to the nearest tenth', (value, expected) => {
    expect(clampToStep(value)).toBe(expected);
  });

  it.each([
    [0, '0:00.0'],
    [5.5, '0:05.5'],
    [65.3, '1:05.3'],
    [3661.2, '1:01:01.2'],
    [8.274933, '0:08.274933'],
    [59.999999, '0:59.999999'],
    [59.9999999, '1:00.0'],
    [-1, '0:00.0'],
  ])('formats %s seconds precisely', (seconds, expected) => {
    expect(formatTimePrecise(seconds)).toBe(expected);
  });

  it.each([
    ['1:30', 90],
    ['0:05.25', 5.25],
    ['1:00:00', 3600],
    ['2:30:00.5', 9000.5],
    ['90.5', 90.5],
    ['.5', 0.5],
    ['1:02.5', 62.5],
    ['  1:30  ', 90],
  ])('parses %j as %s seconds', (input, expected) => {
    expect(parseTimeInput(input)).toBe(expected);
  });

  it('round-trips marked source intervals in integer microseconds', () => {
    for (const microseconds of [1, 16833, 4266667, 8274933, 16200000001]) {
      const seconds = microseconds / 1_000_000;
      expect(secondsToMicroseconds(seconds)).toBe(microseconds);
      expect(normalizeTrimSeconds(seconds)).toBe(seconds);
      expect(parseTimeInput(formatTimePrecise(seconds))).toBe(seconds);
    }
  });

  it.each([
    '',
    '   ',
    'abc',
    '1:',
    ':30',
    '1:2:',
    '1:2:3:4',
    'a:30',
    '1:b',
    'a:b:c',
    '12oops',
    '1:2oops',
    '1,5',
    '1:2,5',
    '1e2',
    'Infinity',
    '1:Infinity',
    '9'.repeat(400),
  ])('rejects invalid input %j', (input) => {
    expect(parseTimeInput(input)).toBeNull();
  });
});
