import { readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';

import { describe, expect, it } from 'vite-plus/test';

const root = resolve(import.meta.dirname, '../../..');
const profile = JSON.parse(
  readFileSync(resolve(root, 'validation/windows/profile.json'), 'utf8')
) as {
  assets: string[];
  preparation: {
    selector_files: string[];
    scenarios: Record<
      string,
      {
        selector: string;
        browsers: string[];
        modes: string[];
        required_inputs: string[];
        generated_assets: string[];
        bundle_asset_policy: string;
        build_commands: string[][];
        unused_full_campaign_assets: string[];
      }
    >;
  };
};
const source = readFileSync(resolve(root, 'validation/windows/profile.ts'), 'utf8');

describe('Windows campaign preparation contract', () => {
  it('does not make private owner media mandatory for the default full campaign', () => {
    const stagingDirectory = 'validation/windows/private-inputs';
    const privateFile = `${stagingDirectory}/motion-owner-video.mp4`;
    expect(profile.assets).toContain(stagingDirectory);
    expect(profile.assets).not.toContain(privateFile);
    expect(profile.assets).not.toContain('validation/windows/inputs/motion-owner-video.mp4');
    expect(readFileSync(resolve(root, stagingDirectory, 'README.md'), 'utf8')).toContain(
      'default full profile does not require'
    );
    for (const name of [
      'motion-signature-owner-video',
      'motion-signature-owner-recovery',
      'gif-owned-fallback-recovery',
    ]) {
      const selected = profile.preparation.scenarios[name]!;
      expect(selected.required_inputs).toContain(stagingDirectory);
      expect(selected.required_inputs).not.toContain(privateFile);
    }
    expect(source).toContain(privateFile);
  });

  it('keeps the GIF main-thread fallback recovery focused on installed Chrome and Edge', () => {
    const selected = profile.preparation.scenarios['gif-owned-fallback-recovery']!;
    expect(selected.browsers).toEqual(['msedge', 'chrome']);
    expect(selected.modes).toEqual(['desktop']);
    expect(selected.required_inputs).toContain('validation/windows/motion-owner-video.json');
    expect(selected.selector).toBe('gif-owned-fallback-recovery.json');
  });

  it('covers focused selector paths referenced by the executing profile', () => {
    const referenced = [...source.matchAll(/inputs\/([a-z][a-z0-9-]+\.json)/g)]
      .map((match) => match[1]!)
      .filter((name) => !name.endsWith('-fixtures.json'));
    expect([...new Set(referenced)].sort()).toEqual([...profile.preparation.selector_files].sort());
  });

  it('binds each quantization workload to one focused controller scenario', () => {
    const manifest = JSON.parse(
      readFileSync(resolve(root, 'validation/windows/gif-quantization-owner-video.json'), 'utf8')
    ) as {
      experiment: string;
      input: { sha256: string };
      smallControl: { sha256: string };
      settings: { smartFrameSkip: string; secondarySmartFrameSkip: string };
    };
    expect(manifest.experiment).toBe('gif-quantization-490');
    expect(manifest.input.sha256).toBe(
      'c1ebdf56c8af5d830c6b86689d2bff05cbc3f371da3b1c898c4cfad8a335373c'
    );
    expect(manifest.smallControl.sha256).toBe(
      'de4c15ff513d41c964eadb5d45ce08030b2a94eea501e9f86edfd8a301e1411e'
    );
    expect(manifest.settings.smartFrameSkip).toBe('off');
    expect(manifest.settings.secondarySmartFrameSkip).toBe('low');
    for (const name of ['primary', 'secondary', 'small', 'default']) {
      const scenario = `gif-quantization-${name}`;
      const selected = profile.preparation.scenarios[scenario]!;
      expect(selected.selector).toBe(`${scenario}.json`);
      expect(selected.required_inputs).toContain(
        'validation/windows/gif-quantization-owner-video.json'
      );
      expect(selected.required_inputs).toContain('validation/windows/private-inputs');
      expect(selected.required_inputs).toContain('public/test-video-ci-h264.mp4');
      expect(selected.required_inputs).toContain(`validation/windows/inputs/${scenario}.json`);
      expect(profile.preparation.selector_files).toContain(selected.selector);
    }
    expect(source).toContain("scenario === 'gif-quantization-primary'");
    expect(source).toContain("scenario === 'gif-quantization-secondary'");
    expect(source).toContain("scenario === 'gif-quantization-small'");
    expect(source).toContain("scenario === 'gif-quantization-default'");
  });

  it('limits the large-MP4 recipe to the focused installed Edge profile', () => {
    const selected = profile.preparation.scenarios['large-mp4-trim']!;
    expect(selected.browsers).toEqual(['msedge']);
    expect(selected.modes).toEqual(['desktop']);
    expect(selected.selector).toBe('large-mp4-trim.json');
    expect(selected.required_inputs).toEqual([
      'dist',
      'dist-validation/large-mp4-trim.bin',
      `validation/windows/inputs/${selected.selector}`,
    ]);
    expect(selected.generated_assets).toEqual(['dist-validation/large-mp4-trim.bin']);
    expect(selected.build_commands).toEqual([
      ['vp', 'run', 'prepare:large-mp4-trim'],
      ['vp', 'run', 'build:ci'],
    ]);
    expect(profile.assets).not.toContain('dist-validation/large-mp4-trim.bin');
    expect(profile.assets).toContain('validation/windows/large-mp4-trim.ts');
  });

  it('limits the large-container recipes to the focused installed Edge profile', () => {
    const selected = profile.preparation.scenarios['large-container-trim']!;
    const generated = ['webm', 'mkv', 'fmp4'].map(
      (kind) => `dist-validation/large-container-${kind}.bin`
    );
    expect(selected.browsers).toEqual(['msedge']);
    expect(selected.modes).toEqual(['desktop']);
    expect(selected.selector).toBe('large-container-trim.json');
    expect(selected.required_inputs).toEqual([
      'dist',
      ...generated,
      `validation/windows/inputs/${selected.selector}`,
    ]);
    expect(selected.generated_assets).toEqual(generated);
    expect(selected.build_commands).toEqual([
      ['vp', 'run', 'prepare:large-container-trim'],
      ['vp', 'run', 'build:ci'],
    ]);
    for (const path of generated) expect(profile.assets).not.toContain(path);
    expect(profile.assets).toContain('validation/windows/large-container-trim.ts');
  });

  it('keeps settings-schema inputs scoped to the branch that executes it', () => {
    const selected = profile.preparation.scenarios['settings-schema']!;
    expect(selected.selector).toBe('settings-schema.json');
    expect(selected.browsers).toEqual(['msedge']);
    expect(selected.modes).toEqual(['desktop']);
    expect(selected.required_inputs).toEqual([
      'dist',
      `validation/windows/inputs/${selected.selector}`,
    ]);
    expect(selected.generated_assets).toEqual(['dist']);
    expect(selected.build_commands).toEqual([['vp', 'run', 'build:ci']]);
    expect(selected.bundle_asset_policy).toBe('source-modules-and-required-inputs');
    const pending = ['validation/windows/profile.ts'];
    const visited = new Set<string>();
    while (pending.length) {
      const name = pending.pop()!;
      if (visited.has(name)) continue;
      visited.add(name);
      const moduleSource = readFileSync(resolve(root, name), 'utf8');
      for (const match of moduleSource.matchAll(/from ['"]\.\/([^'"]+\.ts)['"]/g)) {
        const imported = posix.join(posix.dirname(name), match[1]!);
        expect(profile.assets).toContain(imported);
        pending.push(imported);
      }
    }
    for (const name of selected.unused_full_campaign_assets) {
      expect(profile.assets).toContain(name);
    }
    const branch = source.slice(
      source.indexOf('const schemaSelector'),
      source.indexOf('const finalizationSelector')
    );
    expect(branch).toContain("{ scenario: 'settings-schema' }");
    expect(branch).not.toMatch(/prior-dist|public-target|PUBLIC_TARGET/);
  });
});
