import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vite-plus/test';

const root = resolve(import.meta.dirname, '../../..');
const ci = readFileSync(resolve(root, '.github/workflows/ci.yaml'), 'utf8');
const provider =
  'uses: PiesP/browser-core/automation/actions/setup-project@9d2cf4215fdec2f8938e47b967a66e9e42478703';

function job(workflow: string, name: string): string {
  const marker = `  ${name}:\n`;
  const start = workflow.indexOf(marker);
  if (start < 0) throw new Error(`Missing job ${name}`);
  const remainder = workflow.slice(start + marker.length);
  const next = remainder.search(/\n {2}[a-z][a-z0-9-]*:\n/u);
  return workflow.slice(start, next < 0 ? undefined : start + marker.length + next);
}

describe('qualified Vite+ setup action', () => {
  it('uses the reviewed provider pin without a local setup adapter', () => {
    expect(provider).toMatch(/@[0-9a-f]{40}$/u);
    expect(existsSync(resolve(root, '.github/actions/setup-project/action.yaml'))).toBe(false);
    for (const name of ['quality', 'unit', 'e2e', 'build']) {
      expect(job(ci, name)).toContain(provider);
    }
  });

  it('does not bootstrap Node or pnpm separately in CI', () => {
    expect(ci).not.toContain('uses: actions/setup-node@');
    expect(ci).not.toContain('uses: pnpm/action-setup@');
    expect(ci).not.toContain('run: pnpm install');
  });

  it.each([
    ['codec-performance.yaml', 'fixtures', 'validation/performance/fixtures.ts'],
    [
      'owned-read-credit-model.yaml',
      'check',
      'test/unit/services/owned-read-credit-model/check.ts',
    ],
  ])(
    'sets up the runtime before running %s validation without project dependencies',
    (file, name, script) => {
      const workflow = readFileSync(resolve(root, '.github/workflows', file), 'utf8');
      const body = job(workflow, name);
      const trust = body.indexOf('prepare-node-trust@');
      const checkout = body.indexOf('Checkout source');
      const setup = body.indexOf(
        `${provider}\n        with:\n          install-dependencies: 'false'`
      );
      const command = body.indexOf(`node --experimental-strip-types ${script}`);
      expect(trust).toBeGreaterThanOrEqual(0);
      expect(checkout).toBeGreaterThan(trust);
      expect(setup).toBeGreaterThan(checkout);
      expect(command).toBeGreaterThan(setup);
    }
  );
});
