// GitHub Actions expressions are literal workflow assertions.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vite-plus/test';

const root = resolve(import.meta.dirname, '../../..');
const classifierPath = 'scripts/ci/classify-workflow-changes.ts';
const classifier = resolve(root, classifierPath);
const reviewedProviderSha = '4bd33a16f92e6913b948f8130c67222b8217263d';
const ciOutputs = ['quality', 'unit', 'e2e', 'build'];
const securityOutputs = ['dependency', 'codeql', 'semgrep', 'semgrep_full', 'security_tools'];
const providerOutputs = ['all', ...ciOutputs, ...securityOutputs];
const ci = readFileSync(resolve(root, '.github/workflows/ci.yaml'), 'utf8');
const security = readFileSync(resolve(root, '.github/workflows/security.yaml'), 'utf8');

// Treat these files as offline copies of the reviewed action, independent of the runtime gitlink.
function providerFile(name: string, sha256: string): Buffer {
  const bytes = readFileSync(resolve(root, 'test/fixtures/classifier-provider', `${name}.txt`));
  expect(createHash('sha256').update(bytes).digest('hex'), name).toBe(sha256);
  return bytes;
}

function providerAction() {
  return providerFile(
    'action.yaml',
    '60a9e6ecf0564be24f08428485ec24cb0a1e5e9131f1c380933ffe1a65005823'
  ).toString('utf8');
}

function actionFixture(directory: string, checkout: string) {
  const action = providerAction();
  const source = providerFile(
    'classify.ts',
    'a91a05f9bc11b8062ccb2b41e485854c2772c243b7b727115de99ea8b6ae65bc'
  );
  const command = action.match(/^ {6}run: (.+)$/m)?.[1];
  if (!command) throw new Error('Classifier action has no run command');

  const actionPath = join(directory, 'reviewed provider');
  const runner = join(directory, 'runner temp');
  const eventPath = join(directory, 'event.json');
  const output = join(directory, 'github output');
  const previousOutput = 'existing=true\n';
  mkdirSync(actionPath);
  mkdirSync(runner);
  writeFileSync(join(actionPath, 'classify.ts'), source);
  return (event: string, payload: unknown = {}, base = '', githubSha = '', head = githubSha) => {
    writeFileSync(eventPath, JSON.stringify(payload));
    writeFileSync(output, previousOutput);
    const result = spawnSync('bash', ['-e', '-c', command], {
      cwd: checkout,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
        CLASSIFIER_PROFILE: 'converter',
        EVENT_NAME: event,
        GITHUB_EVENT_NAME: event,
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_SHA: githubSha,
        BASE_SHA: base,
        HEAD_SHA: head,
        GITHUB_ACTION_PATH: actionPath,
        GITHUB_OUTPUT: output,
        RUNNER_TEMP: runner,
      },
      timeout: 5_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.stdout).toBe('');
    expect(readdirSync(runner)).toEqual([]);
    const bytes = readFileSync(output, 'utf8');
    expect(bytes.startsWith(previousOutput)).toBe(true);
    const appended = bytes.slice(previousOutput.length);
    const outputs = Object.fromEntries(
      appended
        .trimEnd()
        .split('\n')
        .filter(Boolean)
        .map((line) => line.split('=', 2))
    );
    return { status: result.status, stderr: result.stderr, appended, outputs };
  };
}

function effectiveOutputs(
  keys: readonly string[],
  outcome: string,
  outputs: Record<string, string>
) {
  // The literal job expressions are verified below. GitHub treats the string 'false' as truthy.
  return Object.fromEntries(
    keys.map((key) => [key, (outcome === 'success' && outputs[key]) || 'true'])
  );
}

function allSelected(keys: readonly string[]) {
  return Object.fromEntries(keys.map((key) => [key, 'true']));
}

function classify(files: string[]): Record<string, string> {
  const result = spawnSync(
    process.execPath,
    ['--experimental-strip-types', classifier, '--files-from-stdin'],
    {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_OUTPUT: '' },
      input: `${files.join('\n')}\n`,
    }
  );

  expect(result.status, result.stderr).toBe(0);
  return Object.fromEntries(
    result.stdout
      .trim()
      .split('\n')
      .map((line) => line.split('=', 2))
  );
}

function classifyEvent(eventName: string, eventPath?: string): Record<string, string> {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', classifier], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_OUTPUT: '',
      GITHUB_EVENT_NAME: eventName,
      GITHUB_EVENT_PATH: eventPath ?? '',
    },
  });

  expect(result.status, result.stderr).toBe(0);
  return Object.fromEntries(
    result.stdout
      .trim()
      .split('\n')
      .map((line) => line.split('=', 2))
  );
}

function gitFixture(): {
  directory: string;
  git: (...args: string[]) => string;
  write: (path: string, data: string) => void;
} {
  const directory = mkdtempSync(join(tmpdir(), 'wmc routing with spaces '));
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim();
  const write = (path: string, data: string) => {
    const fullPath = join(directory, path);
    mkdirSync(resolve(fullPath, '..'), { recursive: true });
    writeFileSync(fullPath, data);
  };
  git('init', '-q');
  git('config', 'user.name', 'Routing Fixture');
  git('config', 'commit.gpgSign', 'false');
  git('config', 'user.email', 'routing@example.invalid');
  return { directory, git, write };
}

function classifyGitEvent(
  directory: string,
  eventName: string,
  payload: unknown,
  mergeSha = '',
  extraEnv: Record<string, string> = {}
): Record<string, string> {
  const eventPath = join(directory, 'event.json');
  writeFileSync(eventPath, JSON.stringify(payload));
  const result = spawnSync(process.execPath, ['--experimental-strip-types', classifier], {
    cwd: directory,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_OUTPUT: '',
      GITHUB_EVENT_NAME: eventName,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_SHA: mergeSha,
      ...extraEnv,
    },
  });
  expect(result.status, result.stderr).toBe(0);
  return Object.fromEntries(
    result.stdout
      .trim()
      .split('\n')
      .map((line) => line.split('=', 2))
  );
}

function jobBlock(workflow: string, jobId: string): string {
  const marker = `  ${jobId}:\n`;
  const start = workflow.indexOf(marker);
  if (start === -1) throw new Error(`Workflow job not found: ${jobId}`);

  const afterMarker = start + marker.length;
  const nextJob = workflow.slice(afterMarker).search(/\n {2}[a-z][a-z0-9-]*:\n/);
  return workflow.slice(start, nextJob === -1 ? undefined : afterMarker + nextJob);
}

function stepBlock(job: string, name: string): string {
  const step = job.split('\n      - name: ').find((part) => part.startsWith(`${name}\n`));
  if (!step) throw new Error(`Workflow step not found: ${name}`);
  return step;
}

function runBody(step: string): string {
  const marker = '        run: |\n';
  if (step.includes(marker)) return step.split(marker)[1]?.replace(/^ {10}/gm, '') ?? '';
  const line = step.match(/\n {8}run: (.+)/)?.[1];
  if (!line) throw new Error('Workflow step has no command');
  return line;
}

function policyOwnershipFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'wmc-policy-owner-'));
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  const log = join(directory, 'calls');
  writeFileSync(log, '');
  const quality = stepBlock(jobBlock(ci, 'quality'), '✅ Run quality gate');
  const policy = stepBlock(jobBlock(ci, 'unit'), '🧪 Run policy tests when quality is unaffected');
  const coverage = stepBlock(jobBlock(ci, 'unit'), '🧪 Run unit coverage thresholds');
  expect(quality).toContain("if: ${{ needs.changes.outputs.quality == 'true' }}");
  for (const step of [policy, coverage]) {
    expect(step).toContain("if: ${{ needs.changes.outputs.unit == 'true' }}");
    expect(step).not.toContain('continue-on-error:');
  }
  expect(policy).toContain('QUALITY_SELECTED: ${{ needs.changes.outputs.quality }}');
  writeFileSync(
    join(bin, 'vp'),
    `#!/bin/sh
if [ "$1" = 'run' ]; then shift; fi
printf '%s:%s\n' "$OWNER" "$1" >> "$CALL_LOG"
case "$1" in
quality) printf '%s:test:ci\n' "$OWNER" >> "$CALL_LOG"; exit "$POLICY_EXIT" ;;
test:ci) exit "$POLICY_EXIT" ;;
test:cov) exit "$COVERAGE_EXIT" ;;
*) exit 0 ;;
esac
`,
    { mode: 0o755 }
  );
  const execute = (command: string, env: NodeJS.ProcessEnv = {}) =>
    spawnSync('bash', ['-e', '-c', command], {
      cwd: directory,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        CALL_LOG: log,
        POLICY_EXIT: '0',
        COVERAGE_EXIT: '0',
        ...env,
      },
      encoding: 'utf8',
      timeout: 5_000,
    });
  return {
    directory,
    run(qualitySelected: string, unitSelected: string, failures: NodeJS.ProcessEnv = {}) {
      writeFileSync(log, '');
      const result: { quality?: number | null; policy?: number | null; coverage?: number | null } =
        {};
      if (qualitySelected === 'true') {
        const run = execute(runBody(quality), { OWNER: 'quality', ...failures });
        expect(run.error).toBeUndefined();
        result.quality = run.status;
      }
      if (unitSelected === 'true') {
        const run = execute(runBody(policy), {
          OWNER: 'unit',
          QUALITY_SELECTED: qualitySelected,
          ...failures,
        });
        expect(run.error).toBeUndefined();
        result.policy = run.status;
        // GitHub's default success condition stops this next step on policy failure.
        if (run.status === 0) {
          const cov = execute(runBody(coverage), { OWNER: 'unit', ...failures });
          expect(cov.error).toBeUndefined();
          result.coverage = cov.status;
        }
      }
      return {
        statuses: result,
        calls: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
      };
    },
  };
}

describe('Workflow change routing', () => {
  it.each([
    '.github/actions/workflow-decision/action.yaml',
    '.github/actions/workflow-decision/index.mjs',
    '.github/actions/workflow-decision/decision.ts',
    '.github/actions/tsconfig.json',
  ])('routes %s to quality, unit and CodeQL while preserving secret scanning', (path) => {
    expect(classify([path])).toEqual({
      all: 'false',
      quality: 'true',
      unit: 'true',
      e2e: 'false',
      build: 'false',
      dependency: 'false',
      codeql: 'true',
      semgrep: 'true',
      semgrep_full: 'true',
      security_tools: 'true',
    });
  });

  it.each([
    'test/unit/services/owned-read-credit-model/OwnedReadCredit.tla',
    'test/unit/services/owned-read-credit-model/OwnedReadCredit.cfg',
    'test/unit/services/owned-read-credit-model/check.ts',
    'test/unit/services/owned-demux-source-reads.test.ts',
  ])('routes %s to quality and unit without selecting E2E or builds', (path) => {
    expect(classify([path])).toMatchObject({
      all: 'false',
      quality: 'true',
      unit: 'true',
      e2e: 'false',
      build: 'false',
    });
  });

  it('executes the maintained quality and unit policy commands once for each normal routing pair', () => {
    const f = policyOwnershipFixture();
    const { directory, git, write } = gitFixture();
    try {
      write(classifierPath, readFileSync(classifier, 'utf8'));
      git('add', classifierPath);
      git('commit', '-qm', 'initial checkout');
      const route = actionFixture(f.directory, directory);
      for (const [path, expectedCi, expectedPolicy, expectedCoverage] of [
        [
          'test/unit/example.ts',
          ['true', 'true', 'false', 'false'],
          ['quality:test:ci'],
          ['unit:test:cov'],
        ],
        ['test/e2e/example.ts', ['true', 'false', 'true', 'false'], ['quality:test:ci'], []],
        [
          '.github/workflows/security.yaml',
          ['false', 'true', 'false', 'false'],
          ['unit:test:ci'],
          ['unit:test:cov'],
        ],
        ['README.md', ['false', 'false', 'false', 'false'], [], []],
      ] as const) {
        const before = git('rev-parse', 'HEAD');
        write(path, 'candidate\n');
        git('add', path);
        git('commit', '-qm', path);
        const after = git('rev-parse', 'HEAD');
        const result = route('push', { before, after }, before, after);
        expect(result.status, result.stderr).toBe(0);
        const routing = effectiveOutputs(ciOutputs, 'success', result.outputs);
        expect(Object.values(routing)).toEqual(expectedCi);
        const run = f.run(routing.quality ?? '', routing.unit ?? '');
        expect(Object.values(run.statuses).every((status) => status === 0)).toBe(true);
        expect(run.calls.filter((call) => call.endsWith(':test:ci'))).toEqual(expectedPolicy);
        expect(run.calls.filter((call) => call.endsWith(':test:cov'))).toEqual(expectedCoverage);
      }
    } finally {
      rmSync(f.directory, { recursive: true, force: true });
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('executes conservative routing for missing, malformed or failed classification without losing policy', () => {
    const f = policyOwnershipFixture();
    try {
      const route = actionFixture(f.directory, f.directory);
      const cli = join(f.directory, classifierPath);
      const valid = providerOutputs.map((key) => `${key}=false\n`).join('');
      mkdirSync(dirname(cli), { recursive: true });
      const expectPolicy = (outcome: string, outputs: Record<string, string>) => {
        const routing = effectiveOutputs(ciOutputs, outcome, outputs);
        expect(routing).toEqual(allSelected(ciOutputs));
        expect(effectiveOutputs(securityOutputs, outcome, outputs)).toEqual(
          allSelected(securityOutputs)
        );
        const run = f.run(routing.quality ?? '', routing.unit ?? '');
        expect(run.calls.filter((call) => call.endsWith(':test:ci'))).toEqual(['quality:test:ci']);
        expect(run.statuses.coverage).toBe(0);
      };
      const missingCli = route('push');
      expect(missingCli.status).toBe(1);
      expect(missingCli.stderr).toContain('Consumer classifier process failed.');
      expect(missingCli.appended).toBe('');
      expectPolicy('failure', missingCli.outputs);
      for (const [stdout, exit, error] of [
        [valid, 17, 'Consumer classifier process failed.'],
        [valid.replace('quality=false\n', ''), 0, 'Missing consumer classifier outputs.'],
        [
          valid.replace('quality=false\n', 'quality=\n'),
          0,
          'Invalid consumer classifier output value.',
        ],
        [
          valid.replace('quality=false\n', 'quality=invalid\n'),
          0,
          'Invalid consumer classifier output value.',
        ],
        [
          `${valid}quality=true\n`,
          0,
          'Unexpected, duplicate, or malformed consumer classifier output.',
        ],
        [valid.trimEnd(), 0, 'Consumer classifier output must end with a newline.'],
      ] as const) {
        writeFileSync(
          cli,
          `process.stdout.write(${JSON.stringify(stdout)}); process.exitCode = ${exit};`
        );
        const result = route('push');
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(error);
        expect(result.appended).toBe('');
        expectPolicy('failure', result.outputs);
      }
      expectPolicy('skipped', {});
      const unitFallback = f.run('', 'true');
      expect(unitFallback.calls.filter((call) => call.endsWith(':test:ci'))).toEqual([
        'unit:test:ci',
      ]);
    } finally {
      rmSync(f.directory, { recursive: true, force: true });
    }
  });

  it.each(['pull_request', 'merge_group'])(
    'uses only the trusted classifier during %s',
    (event) => {
      const { directory, git, write } = gitFixture();
      try {
        write('README.md', 'initial\n');
        git('add', 'README.md');
        git('commit', '-qm', 'base without classifier');
        const absentBase = git('rev-parse', 'HEAD');
        write(classifierPath, readFileSync(classifier, 'utf8'));
        git('add', classifierPath);
        git('commit', '-qm', 'base with classifier');
        const trustedBase = git('rev-parse', 'HEAD');
        write('README.md', 'candidate\n');
        git('add', 'README.md');
        git('commit', '-qm', 'docs change');
        const head = git('rev-parse', 'HEAD');
        write(classifierPath, 'throw new Error("Checked-out classifier must not execute");\n');
        const route = actionFixture(directory, directory);
        const withBase = (base: string) =>
          event === 'pull_request'
            ? route(event, { pull_request: { base: { sha: base } } }, base, head)
            : route(event, { merge_group: { base_sha: base, head_sha: head } }, base, head);

        expect(git('ls-tree', absentBase, '--', classifierPath)).toBe('');
        const missing = withBase(absentBase);
        expect(missing.status, missing.stderr).toBe(0);
        expect(missing.stderr).toContain(
          'Trusted consumer classifier is unavailable. Selecting every gate.'
        );
        expect(missing.outputs).toEqual(allSelected(providerOutputs));

        const trusted = withBase(trustedBase);
        expect(trusted.status, trusted.stderr).toBe(0);
        expect(trusted.stderr).toBe('');
        expect(trusted.outputs).toEqual(classify(['README.md']));
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  );

  it('preserves required owner failures and independent coverage failures', () => {
    const f = policyOwnershipFixture();
    try {
      const qualityFailure = f.run('true', 'true', { POLICY_EXIT: '17' });
      expect(qualityFailure.statuses.quality).toBe(17);
      expect(qualityFailure.statuses.coverage).toBe(0);
      const unitFailure = f.run('false', 'true', { POLICY_EXIT: '19' });
      expect(unitFailure.statuses.policy).toBe(19);
      expect(unitFailure.statuses.coverage).toBeUndefined();
      for (const quality of ['true', 'false']) {
        const coverageFailure = f.run(quality, 'true', { COVERAGE_EXIT: '23' });
        expect(coverageFailure.statuses.policy).toBe(0);
        expect(coverageFailure.statuses.coverage).toBe(23);
      }
    } finally {
      rmSync(f.directory, { recursive: true, force: true });
    }
  });
  it('keeps documentation on lightweight secret scanning only', () => {
    expect(classify(['README.md'])).toMatchObject({
      all: 'false',
      quality: 'false',
      unit: 'false',
      e2e: 'false',
      build: 'false',
      dependency: 'false',
      codeql: 'false',
      semgrep: 'true',
      semgrep_full: 'false',
      security_tools: 'false',
    });
  });

  it('runs application gates for source changes', () => {
    expect(classify(['src/App.tsx'])).toMatchObject({
      all: 'false',
      quality: 'true',
      unit: 'true',
      e2e: 'true',
      build: 'true',
      dependency: 'false',
      codeql: 'true',
      semgrep: 'true',
      semgrep_full: 'true',
    });
  });

  it('routes Browser Mode tests and the shared design harness', () => {
    expect(classify(['test/browser/components/icon.browser.test.tsx'])).toMatchObject({
      quality: 'true',
      unit: 'true',
      e2e: 'false',
    });
    expect(classify(['test/browser/components/rendered-design-harness.tsx'])).toMatchObject({
      quality: 'true',
      unit: 'true',
      e2e: 'true',
    });
  });

  it('treats dependency and shared-core changes as consumer-wide', () => {
    for (const path of ['pnpm-lock.yaml', 'packages/core']) {
      expect(classify([path]), path).toMatchObject({
        quality: 'true',
        unit: 'true',
        e2e: 'true',
        build: 'true',
        dependency: 'true',
        codeql: 'true',
        semgrep_full: 'true',
      });
    }
  });

  it('routes workflow changes to contract and security analysis', () => {
    expect(classify(['.github/workflows/ci.yaml'])).toMatchObject({
      all: 'true',
      quality: 'true',
      unit: 'true',
      e2e: 'true',
      build: 'true',
      dependency: 'true',
      codeql: 'true',
      semgrep_full: 'true',
      security_tools: 'true',
    });
    expect(classify(['.github/workflows/security.yaml'])).toMatchObject({
      unit: 'true',
      dependency: 'true',
      codeql: 'true',
      semgrep_full: 'true',
      security_tools: 'true',
    });
    expect(classify(['scripts/ci/pinned-tools.json'])).toMatchObject({
      dependency: 'true',
      semgrep: 'true',
      security_tools: 'true',
    });
  });

  it('does not run code scanners for binary visual baselines', () => {
    expect(classify(['test/__screenshots__/e2e/example.png'])).toMatchObject({
      all: 'false',
      quality: 'false',
      unit: 'false',
      e2e: 'false',
      build: 'false',
      dependency: 'false',
      codeql: 'false',
      semgrep: 'false',
    });
  });

  it('fails safe for unknown paths, manual runs, and unreadable diffs', () => {
    for (const result of [
      classify(['new-unclassified-input.xyz']),
      classifyEvent('workflow_dispatch'),
      classifyEvent('push', '/definitely/missing/event.json'),
    ]) {
      expect(new Set(Object.values(result))).toEqual(new Set(['true']));
    }
  });

  it('enables every gate for a malformed event payload or unsupported CLI mode', () => {
    const { directory } = gitFixture();
    try {
      const eventPath = join(directory, 'event.json');
      writeFileSync(eventPath, '{"before":');
      expect(new Set(Object.values(classifyEvent('push', eventPath)))).toEqual(new Set(['true']));

      const unsupported = spawnSync(
        process.execPath,
        ['--experimental-strip-types', classifier, 'unknown-mode'],
        {
          cwd: directory,
          env: { ...process.env, GITHUB_OUTPUT: '' },
          encoding: 'utf8',
        }
      );
      expect(unsupported.status).toBe(0);
      expect(unsupported.stderr).toContain('Unsupported classifier mode');
      expect(unsupported.stdout).toContain('security_tools=true\n');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('is import-inert and appends only fixed outputs to GITHUB_OUTPUT', () => {
    const imported = spawnSync(
      process.execPath,
      [
        '--experimental-strip-types',
        '--input-type=module',
        '-e',
        `import ${JSON.stringify(pathToFileURL(classifier).href)};`,
      ],
      {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, GITHUB_EVENT_NAME: 'workflow_dispatch' },
      }
    );
    expect(imported.status).toBe(0);
    expect(imported.stdout).toBe('');
    expect(imported.stderr).toBe('');

    const { directory } = gitFixture();
    try {
      const output = join(directory, 'github-output');
      writeFileSync(output, 'existing=true\n');
      const result = spawnSync(
        process.execPath,
        ['--experimental-strip-types', classifier, '--files-from-stdin'],
        {
          cwd: directory,
          input: 'docs/path with spaces.md\n',
          encoding: 'utf8',
          env: { ...process.env, GITHUB_OUTPUT: output },
        }
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('');
      expect(readFileSync(output, 'utf8')).toContain('existing=true\nall=false\n');
      expect(readFileSync(output, 'utf8')).toContain('semgrep=true\n');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'does not spawn Git or write outputs on import, and runs through a symlink',
    () => {
      const { directory } = gitFixture();
      try {
        const fakeBin = join(directory, 'fake-bin');
        mkdirSync(fakeBin);
        const gitRecord = join(directory, 'git-record');
        const output = join(directory, 'github-output');
        const eventPath = join(directory, 'event.json');
        writeFileSync(join(fakeBin, 'git'), '#!/bin/sh\nprintf invoked > "$GIT_RECORD"\n', {
          mode: 0o755,
        });
        writeFileSync(output, 'existing=true\n');
        writeFileSync(eventPath, JSON.stringify({ before: 'a'.repeat(40), after: 'b'.repeat(40) }));

        const imported = spawnSync(
          process.execPath,
          [
            '--experimental-strip-types',
            '--input-type=module',
            '-e',
            `import ${JSON.stringify(pathToFileURL(classifier).href)};`,
          ],
          {
            cwd: directory,
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: fakeBin,
              GIT_RECORD: gitRecord,
              GITHUB_OUTPUT: output,
              GITHUB_EVENT_NAME: 'push',
              GITHUB_EVENT_PATH: eventPath,
            },
          }
        );
        expect(imported.status).toBe(0);
        expect(imported.stdout).toBe('');
        expect(imported.stderr).toBe('');
        expect(readFileSync(output, 'utf8')).toBe('existing=true\n');
        expect(() => readFileSync(gitRecord)).toThrow();

        const linked = join(directory, 'linked-classifier.ts');
        symlinkSync(classifier, linked);
        const invoked = spawnSync(
          process.execPath,
          ['--experimental-strip-types', linked, '--files-from-stdin'],
          {
            cwd: directory,
            input: 'README.md\n',
            encoding: 'utf8',
            env: { ...process.env, GITHUB_OUTPUT: '' },
          }
        );
        expect(invoked.status).toBe(0);
        expect(invoked.stdout).toContain('all=false\n');
        expect(invoked.stdout).toContain('semgrep=true\n');
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  );

  it('uses the direct PR base/head diff, including paths absent from the PR head', () => {
    const { directory, git, write } = gitFixture();
    try {
      write('README.md', 'start\n');
      git('add', '-A');
      git('commit', '-qm', 'initial');
      const ancestor = git('rev-parse', 'HEAD');

      write('docs/pr.md', 'candidate\n');
      git('add', '-A');
      git('commit', '-qm', 'candidate');
      const head = git('rev-parse', 'HEAD');

      git('reset', '--hard', ancestor);
      write('package.json', '{}\n');
      git('add', '-A');
      git('commit', '-qm', 'base moved');
      const base = git('rev-parse', 'HEAD');

      const result = classifyGitEvent(
        directory,
        'pull_request',
        { pull_request: { base: { sha: base } } },
        head
      );
      expect(result).toMatchObject({
        all: 'false',
        quality: 'true',
        dependency: 'true',
        security_tools: 'true',
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('classifies both sides of renames, deleted paths, type changes and NUL-delimited names', () => {
    const { directory, git, write } = gitFixture();
    try {
      write('docs/source with space\nand newline.md', 'old\n');
      write('src/removed.ts', 'old\n');
      write('src/type.ts', 'old\n');
      git('add', '-A');
      git('commit', '-qm', 'initial');
      const before = git('rev-parse', 'HEAD');

      git(
        'mv',
        'docs/source with space\nand newline.md',
        'src/destination with space\nand newline.ts'
      );
      git('rm', 'src/removed.ts');
      rmSync(join(directory, 'src/type.ts'));
      symlinkSync('target.ts', join(directory, 'src/type.ts'));
      git('add', '-A');
      git('commit', '-qm', 'rename delete and type change');
      const after = git('rev-parse', 'HEAD');

      const diff = execFileSync(
        'git',
        ['diff', '--no-renames', '--name-only', '-z', before, after],
        { cwd: directory }
      ).toString('utf8');
      expect(diff).toContain('docs/source with space\nand newline.md\0');
      expect(diff).toContain('src/destination with space\nand newline.ts\0');
      expect(diff).toContain('src/removed.ts\0');
      expect(diff).toContain('src/type.ts\0');
      expect(classifyGitEvent(directory, 'push', { before, after })).toMatchObject({
        all: 'false',
        quality: 'true',
        build: 'true',
        semgrep: 'true',
        semgrep_full: 'true',
      });
      expect(
        classifyGitEvent(directory, 'merge_group', {
          merge_group: { base_sha: before, head_sha: after },
        })
      ).toMatchObject({
        all: 'false',
        quality: 'true',
        build: 'true',
        semgrep: 'true',
        semgrep_full: 'true',
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('classifies an isolated Git type change and deletion', () => {
    const { directory, git, write } = gitFixture();
    try {
      write('src/type.ts', 'original\n');
      git('add', '-A');
      git('commit', '-qm', 'regular file');
      const fileCommit = git('rev-parse', 'HEAD');

      rmSync(join(directory, 'src/type.ts'));
      symlinkSync('target.ts', join(directory, 'src/type.ts'));
      git('add', '-A');
      git('commit', '-qm', 'symlink type');
      const linkCommit = git('rev-parse', 'HEAD');
      expect(
        classifyGitEvent(directory, 'push', { before: fileCommit, after: linkCommit })
      ).toMatchObject({
        all: 'false',
        quality: 'true',
        build: 'true',
        dependency: 'false',
      });

      git('rm', 'src/type.ts');
      git('commit', '-qm', 'delete symlink');
      const deletionCommit = git('rev-parse', 'HEAD');
      expect(
        classifyGitEvent(directory, 'push', { before: linkCommit, after: deletionCommit })
      ).toMatchObject({
        all: 'false',
        quality: 'true',
        build: 'true',
        dependency: 'false',
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('enables every gate for malformed boundaries, missing commits and empty Git diffs', () => {
    const { directory, git, write } = gitFixture();
    try {
      write('README.md', 'start\n');
      git('add', '-A');
      git('commit', '-qm', 'initial');
      const sha = git('rev-parse', 'HEAD');
      for (const result of [
        classifyGitEvent(directory, 'push', { before: '0'.repeat(40), after: sha }),
        classifyGitEvent(directory, 'push', { before: 'invalid', after: sha }),
        classifyGitEvent(directory, 'push', { before: 'a'.repeat(40), after: sha }),
        classifyGitEvent(directory, 'push', { before: sha, after: sha }),
        classifyGitEvent(directory, 'merge_group', {
          merge_group: { base_sha: sha, head_sha: 'bad' },
        }),
      ]) {
        expect(new Set(Object.values(result))).toEqual(new Set(['true']));
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'enables every gate for malformed Git path streams',
    () => {
      const { directory } = gitFixture();
      try {
        const fakeBin = join(directory, 'fake-bin');
        mkdirSync(fakeBin);
        const fakeGit = join(fakeBin, 'git');
        const before = 'a'.repeat(40);
        const after = 'b'.repeat(40);
        for (const output of [
          'README.md',
          'test/__screenshots__/e2e/example.png\\377\\0',
          'test/__screenshots__/e2e/example.png\\0\\0',
        ]) {
          writeFileSync(fakeGit, `#!/bin/sh\nprintf '${output}'\n`, { mode: 0o755 });
          const result = classifyGitEvent(directory, 'push', { before, after }, '', {
            PATH: fakeBin,
          });
          expect(new Set(Object.values(result)), output).toEqual(new Set(['true']));
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  );

  it('preserves required check names and broad required-workflow triggers', () => {
    const requiredNames = [
      'pr-gate/quality',
      'pr-gate/unit',
      'pr-gate/e2e',
      'pr-gate/build',
      'pr-gate/osv / osv-scan',
      'pr-gate/semgrep',
      'CI gate summary',
      'Security scan summary',
    ];

    for (const name of requiredNames) {
      expect(
        `${ci}\n${security}`.match(new RegExp(`^    name: ${name.replaceAll('/', '\\/')}$`, 'gm'))
      ).toHaveLength(1);
    }
    expect(ci).toContain('name: CI gate summary');
    expect(security).toContain('name: Security scan summary');
    const settings = readFileSync(resolve(root, '.github/settings.yml'), 'utf8');
    for (const name of requiredNames) {
      expect(settings).toContain(`context: "${name}"`);
    }
    for (const workflow of [ci, security]) {
      expect(workflow).not.toContain('report-pr-gate-statuses:');
      expect(workflow).not.toContain('statuses: write');
      expect(workflow).toContain('pull_request:\n    branches: [master]');
      expect(workflow).toContain('merge_group:\n    types: [checks_requested]');
    }
    expect(ci).not.toMatch(/pull_request:\n(?: {4}.*\n)* {4}paths:/);
    expect(security).not.toMatch(/pull_request:\n(?: {4}.*\n)* {4}paths:/);
    expect(ci).toContain('No quality-relevant changes');
    expect(security).toContain('No dependency-relevant changes');
    expect(security).toContain('No Semgrep-relevant changes');
  });

  it('runs the reviewed converter action after trusted Node setup with full checkout history', () => {
    const action = providerAction();
    expect(action).toContain('working-directory: ${{ github.workspace }}');
    expect(action).toContain('CLASSIFIER_PROFILE: ${{ inputs.profile }}');
    expect(action).toContain('EVENT_NAME: ${{ github.event_name }}');
    expect(action).toContain(
      'BASE_SHA: ${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha || github.event.before }}'
    );
    expect(action).toContain(
      'HEAD_SHA: ${{ github.event.pull_request.head.sha || github.event.merge_group.head_sha || github.sha }}'
    );
    expect(jobBlock(security, 'changes')).toMatch(
      /\n    permissions:\n      contents: read\n    outputs:/
    );
    expect(ci).toMatch(/\npermissions:\n  contents: read\n\n/u);

    for (const [workflow, outputs] of [
      [ci, ciOutputs],
      [security, securityOutputs],
    ] as const) {
      const changes = jobBlock(workflow, 'changes');
      const [declarations, steps] = changes.split('\n    steps:\n');
      expect(steps?.trimEnd())
        .toBe(`      - uses: PiesP/browser-core/automation/actions/prepare-node-trust@381b4ca733494cf069212cd0d16458389a83c623
        id: node_trust

      - name: 📥 Checkout routing inputs
        id: routing_checkout
        continue-on-error: true
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
          persist-credentials: false
          submodules: false

      - name: 📦 Setup routing Node without dependencies
        id: routing_runtime
        if: \${{ steps.routing_checkout.outcome == 'success' }}
        continue-on-error: true
        uses: PiesP/browser-core/automation/actions/setup-project@5cbbf208035f4e771725d37f43bfdc73c3d7043e
        with:
          install-dependencies: 'false'

      - name: 🧭 Classify changed paths
        id: route
        if: \${{ steps.routing_checkout.outcome == 'success' && steps.routing_runtime.outcome == 'success' }}
        continue-on-error: true
        uses: PiesP/browser-core/automation/actions/classify-changes@${reviewedProviderSha}
        with:
          profile: converter`);
      expect(declarations?.split('\n    outputs:\n')[1]?.split('\n')).toEqual(
        outputs.map(
          (key) =>
            `      ${key}: \${{ steps.route.outcome == 'success' && steps.route.outputs.${key} || 'true' }}`
        )
      );
      for (const key of outputs) {
        expect(action).toMatch(
          new RegExp(
            `^  ${key}:\n    description: .+\n    value: \\$\\{\\{ steps\\.classify\\.outputs\\.${key} \\}\\}$`,
            'm'
          )
        );
      }
    }
  });

  it('wires each CI and security gate to its routing output and existing event conditions', () => {
    const selected = (key: string) => `needs.changes.outputs.${key} == 'true'`;
    const skipped = (key: string) => `needs.changes.outputs.${key} != 'true'`;
    const guarded = (condition: string) =>
      `steps.node_trust.outcome == 'success' && (${condition})`;
    const routeConditions = (workflow: string, job: string) =>
      Array.from(
        jobBlock(workflow, job).matchAll(/^ {4,8}if: (>-(?:\n {10}.+)+|[^\n]+)/gm),
        ([, condition]) => condition ?? ''
      )
        .filter((condition) => condition.includes('needs.changes.outputs.'))
        .map((condition) => condition.replace(/^>-\n/u, '').replace(/\s+/gu, ' ').trim());
    const protectedPush = "(github.event_name == 'push' && github.ref == 'refs/heads/master')";
    const fullSemgrepEvent =
      "(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')";
    const dependencyUpload = guarded(
      `!cancelled() && steps.osv-report.outputs.sarif-upload == 'true' && (${selected('dependency')})`
    );
    for (const [workflow, job, conditions] of [
      [ci, 'quality', [skipped('quality'), ...Array<string>(3).fill(selected('quality'))]],
      [ci, 'unit', [skipped('unit'), ...Array<string>(10).fill(selected('unit'))]],
      [
        ci,
        'e2e',
        [
          skipped('e2e'),
          ...Array<string>(9).fill(selected('e2e')),
          guarded(`${selected('e2e')} && failure() && !cancelled()`),
        ],
      ],
      [
        ci,
        'build',
        [
          `${skipped('build')} && !${protectedPush}`,
          ...Array<string>(5).fill(`${selected('build')} || ${protectedPush}`),
        ],
      ],
      [
        security,
        'pinned-tools',
        [
          `(github.event_name == 'push' || github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && ${selected('security_tools')}`,
        ],
      ],
      [
        security,
        'osv-scan-pr',
        [skipped('dependency'), ...Array<string>(9).fill(selected('dependency')), dependencyUpload],
      ],
      [
        security,
        'osv-scan-dispatch',
        [skipped('dependency'), ...Array<string>(8).fill(selected('dependency')), dependencyUpload],
      ],
      [security, 'codeql', [selected('codeql')]],
      [
        security,
        'semgrep',
        [
          skipped('semgrep'),
          selected('semgrep'),
          `${selected('semgrep_full')} && ${fullSemgrepEvent}`,
          `${selected('semgrep')} && github.event_name != 'schedule' && github.event_name != 'workflow_dispatch'`,
          guarded(`${selected('semgrep')} && !cancelled() && hashFiles('semgrep.sarif') != ''`),
        ],
      ],
    ] as const) {
      expect(routeConditions(workflow, job), job).toEqual(
        conditions.map((condition) => `\${{ ${condition} }}`)
      );
    }

    const ciSummary = jobBlock(ci, 'ci-summary');
    const securitySummary = jobBlock(security, 'security-summary');
    for (const [summary, bindings] of [
      [ciSummary, ciOutputs.map((key) => [`${key.toUpperCase()}_SELECTED`, key])],
      [
        securitySummary,
        [
          ['CODEQL_REQUIRED', 'codeql'],
          ['PINNED_TOOLS_REQUIRED', 'security_tools'],
          ['DEPENDENCY_REQUIRED', 'dependency'],
          ['SEMGREP_REQUIRED', 'semgrep'],
          ['SEMGREP_FULL_REQUIRED', 'semgrep_full'],
        ],
      ],
    ] as const) {
      for (const [name, key] of bindings) {
        expect(summary).toContain(`\n          ${name}: \${{ needs.changes.outputs.${key} }}\n`);
      }
    }
    expect(ciSummary).toContain('needs: [changes, quality, unit, e2e, build]');
    expect(securitySummary).toContain(
      'needs:\n      [changes, pin-metadata, pinned-tools, osv-scan-pr, osv-scan-dispatch, codeql, semgrep]'
    );
    expect(jobBlock(security, 'osv-required')).toContain('needs: security-summary');
  });
});
