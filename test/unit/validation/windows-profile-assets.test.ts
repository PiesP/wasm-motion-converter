import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join, normalize, resolve } from 'node:path';

import { describe, expect, it } from 'vite-plus/test';

import { RETIREMENT_PARSER_ROOT } from '../../../scripts/test/retired-webp-worker.ts';
import {
  installCancellationInspector,
  readCancellationInspector,
} from '../../../validation/windows/cancellation-inspector.ts';
import { installOutputFinalizationObserver } from '../../../validation/windows/output-finalization-observer.ts';
import { installOutputFinalizationObserver as originalOutputObserver } from '../../../validation/windows/output-finalization.ts';
import {
  installCancellationInspector as originalCancellationInspector,
  readCancellationInspector as originalReadCancellationInspector,
} from '../../../validation/windows/profile.ts';

const root = process.cwd();

describe('Windows media profile package', () => {
  const manifest = JSON.parse(
    readFileSync(resolve(root, 'validation/windows/profile.json'), 'utf8')
  ) as { entry: string; assets: string[] };

  it('packages the offline retirement parser from one installed package', () => {
    const files = manifest.assets.filter((path) => path.includes('/@babel/parser/')).sort();
    expect(files).toEqual([
      `${RETIREMENT_PARSER_ROOT}/lib/index.js`,
      `${RETIREMENT_PARSER_ROOT}/package.json`,
    ]);
    // An incremental install can retain a parser that a clean install will omit.
    const parser = JSON.parse(
      readFileSync(resolve(root, RETIREMENT_PARSER_ROOT, 'package.json'), 'utf8')
    ) as { version: string };
    const lock = readFileSync(resolve(root, 'pnpm-lock.yaml'), 'utf8');
    expect(lock.includes(`'@babel/parser@${parser.version}':`), RETIREMENT_PARSER_ROOT).toBe(true);
    for (const file of files) {
      expect(lstatSync(resolve(root, file)).isFile(), file).toBe(true);
    }
  });

  it('declares the transitive local TypeScript imports needed by its entrypoint', () => {
    const declared = new Set([manifest.entry, ...manifest.assets]);
    const pending = [manifest.entry];
    const visited = new Set<string>();

    while (pending.length > 0) {
      const module = pending.pop()!;
      if (visited.has(module)) continue;
      visited.add(module);
      const path = resolve(root, module);
      expect(existsSync(path), `${module} is missing`).toBe(true);
      const source = readFileSync(path, 'utf8');
      for (const match of source.matchAll(/\bfrom\s+['"](\.{1,2}\/[^'"]+\.ts)['"]/g)) {
        const dependency = normalize(join(dirname(module), match[1]!));
        expect(declared.has(dependency), `${module} imports undeclared ${dependency}`).toBe(true);
        pending.push(dependency);
      }
    }
    expect([...visited]).toEqual(
      expect.arrayContaining([
        'validation/windows/cancellation-inspector.ts',
        'validation/windows/output-finalization-observer.ts',
      ])
    );
  });

  it('preserves original controller exports as the browser-safe probe functions', () => {
    expect(originalCancellationInspector).toBe(installCancellationInspector);
    expect(originalReadCancellationInspector).toBe(readCancellationInspector);
    expect(originalOutputObserver).toBe(installOutputFinalizationObserver);
  });
});
