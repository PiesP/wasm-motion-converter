import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, test } from 'vite-plus/test';

const dir = fileURLToPath(new URL('.', import.meta.url));
const head = 'a'.repeat(40);
const other = 'b'.repeat(40);
const repository = 'PiesP/wasm-motion-converter';
const temporaryFixtures: string[] = [];
afterAll(() => {
  for (const path of temporaryFixtures) rmSync(path, { recursive: true, force: true });
});

type Rule = {
  match: string;
  result?: string;
  code?: number;
  results?: string[];
  signal?: NodeJS.Signals;
};

function fixture(rules: Rule[]) {
  const root = mkdtempSync(join(tmpdir(), 'repository-authority-'));
  temporaryFixtures.push(root);
  const plan = join(root, 'plan.json');
  const log = join(root, 'calls.jsonl');
  const output = join(root, 'output');
  const summary = join(root, 'summary');
  const envFile = join(root, 'env');
  writeFileSync(plan, JSON.stringify(rules));
  for (const path of [log, output, summary, envFile]) writeFileSync(path, '');
  const fake = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const key = process.argv[1].split('/').at(-1) + ' ' + args.join(' ');
const calls = fs.readFileSync(process.env.FAKE_LOG, 'utf8').trim().split('\\n').filter(Boolean).map(JSON.parse);
const count = calls.filter(call => call.key === key).length;
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({key}) + '\\n');
const rule = JSON.parse(fs.readFileSync(process.env.FAKE_PLAN, 'utf8')).find(item => key.includes(item.match));
if (!rule) { console.error('Unexpected fake command: ' + key); process.exit(98); }
if (rule.signal) process.kill(process.pid, rule.signal);
process.stdout.write(rule.results ? (rule.results[count] ?? rule.results.at(-1)) : (rule.result ?? ''));
process.exit(rule.code ?? 0);
`;
  for (const name of ['git', 'gh']) {
    const path = join(root, name);
    writeFileSync(path, fake, { mode: 0o755 });
  }
  return {
    root,
    log,
    output,
    summary,
    envFile,
    env: {
      ...process.env,
      PATH: `${root}:${process.env.PATH ?? ''}`,
      FAKE_PLAN: plan,
      FAKE_LOG: log,
      GITHUB_OUTPUT: output,
      GITHUB_ENV: envFile,
      GITHUB_STEP_SUMMARY: summary,
      GITHUB_REPOSITORY: repository,
    },
    calls: () =>
      readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { key: string })
        .map((item) => item.key),
  };
}

function cli(file: string, mode: string, env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, ['--experimental-strip-types', join(dir, file), mode], {
    env,
    encoding: 'utf8',
  });
}

test('CLIs preserve child failures and stay inert on unrelated missing argv paths', () => {
  const file = 'update-browser-core.ts';
  const f = fixture([{ match: 'git ls-remote', code: 7 }]);
  const result = cli(file, 'prepare', {
    ...f.env,
    PR_NUMBER: '12',
    HEAD_SHA: head,
    BASE_REF: 'master',
    CORE_REPOSITORY: 'PiesP/browser-core',
  });
  assert.equal(result.status, 7, result.stderr);
  const imported = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--input-type=module',
      '-e',
      `process.argv[1] = ${JSON.stringify(join(f.root, 'absent.ts'))}; await import(${JSON.stringify(new URL(file, import.meta.url).href)});`,
    ],
    { env: f.env, encoding: 'utf8' }
  );
  assert.equal(imported.status, 0, imported.stderr);
});

test('prepare skips classification on a master push without a same-repository PR', () => {
  const f = fixture([
    {
      match: 'git ls-remote https://github.com/PiesP/browser-core.git refs/heads/master',
      result: `${head}\trefs/heads/master`,
    },
    { match: 'git ls-remote --heads origin automation/update-browser-core', result: '' },
    {
      match: 'gh pr list',
      result: JSON.stringify([
        { number: 12, headRepository: { nameWithOwner: 'fork/repo' }, isCrossRepository: true },
      ]),
    },
  ]);
  const result = cli('update-browser-core.ts', 'prepare', {
    ...f.env,
    CORE_REPOSITORY: 'PiesP/browser-core',
    GITHUB_EVENT_NAME: 'push',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(f.output, 'utf8'), 'ready=false\n');
  assert.equal(
    f.calls().some((call) => call.includes('git fetch')),
    false
  );
});

test('publish rejects invalid impact before any remote write', () => {
  const f = fixture([]);
  const result = cli('update-browser-core.ts', 'publish', {
    ...f.env,
    CORE_SHA: head,
    CURRENT_CORE_SHA: other,
    CONSUMER_IMPACT: 'unknown',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Invalid consumer impact/);
  assert.deepEqual(f.calls(), []);
});

test('dry-run never closes a stale PR or publishes a changed gitlink', () => {
  for (const impact of ['false', 'true']) {
    const f = fixture([
      { match: `git -C packages/core checkout --detach ${head}`, result: '' },
      { match: 'git diff --quiet -- packages/core', code: 1 },
    ]);
    const result = cli('update-browser-core.ts', 'publish', {
      ...f.env,
      CORE_SHA: head,
      CURRENT_CORE_SHA: other,
      OPEN_PR: '12',
      CONSUMER_IMPACT: impact,
      DRY_RUN: 'true',
      PREFLIGHT: 'true',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      f
        .calls()
        .some(
          (call) =>
            call.startsWith('gh ') ||
            call.startsWith(
              'git -c credential.helper= -c credential.https://github.com.helper=!gh auth git-credential push'
            ) ||
            call.startsWith('git add')
        ),
      false
    );
  }
});

test('publish stops before push when the generated commit changes another file', () => {
  const f = fixture([
    { match: `git -C packages/core checkout --detach ${head}`, result: '' },
    { match: 'git diff --quiet -- packages/core', code: 1 },
    { match: 'git add packages/core', result: '' },
    { match: 'git commit -m', result: '' },
    { match: 'git rev-parse HEAD', result: other },
    { match: 'git diff --name-only origin/master...HEAD', result: 'packages/core\nREADME.md' },
  ]);
  const result = cli('update-browser-core.ts', 'publish', {
    ...f.env,
    CORE_SHA: head,
    CURRENT_CORE_SHA: other,
    CONSUMER_IMPACT: 'true',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /non-gitlink changes/);
  assert.equal(
    f
      .calls()
      .some((call) =>
        call.includes(
          'git -c credential.helper= -c credential.https://github.com.helper=!gh auth git-credential push'
        )
      ),
    false
  );
});

test('prepare rejects an unreachable target before publishing outputs', () => {
  const f = fixture([
    { match: 'git ls-remote --heads origin automation/update-browser-core', result: '' },
    { match: 'gh pr list', result: '[]' },
    { match: 'git fetch origin master', result: '' },
    { match: 'git switch -C', result: '' },
    { match: 'git config', result: '' },
    { match: 'git rev-parse origin/master:packages/core', result: other },
    { match: 'git clone', result: '' },
    { match: 'git -C packages/core fetch', result: '' },
    { match: `git -C packages/core cat-file -e ${head}^{commit}`, result: '' },
    { match: `git -C packages/core merge-base --is-ancestor ${head} origin/master`, code: 1 },
  ]);
  const result = cli('update-browser-core.ts', 'prepare', {
    ...f.env,
    CORE_REPOSITORY: 'PiesP/browser-core',
    INPUT_CORE_SHA: head,
    GITHUB_EVENT_NAME: 'workflow_dispatch',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /not reachable/);
  assert.equal(readFileSync(f.output, 'utf8'), '');
  assert.equal(readFileSync(f.envFile, 'utf8'), '');
});

const previousHead = 'c'.repeat(40);
const expectedBase = 'd'.repeat(40);
const automationBranch = 'automation/update-browser-core';
const masterRef = 'refs/heads/master';
const automationRef = 'refs/heads/' + automationBranch;
const remoteRead = `git ls-remote --heads origin ${masterRef} ${automationRef}`;
const pushCommand =
  'git -c credential.helper= -c credential.https://github.com.helper=!gh auth git-credential push';

function prView(headRefOid: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    baseRefName: 'master',
    baseRefOid: expectedBase,
    headRefName: automationBranch,
    headRefOid,
    headRepository: { nameWithOwner: repository },
    isCrossRepository: false,
    state: 'OPEN',
    ...overrides,
  });
}

function refs(headOid = other, baseOid = expectedBase): string {
  return `${baseOid}\t${masterRef}\n${headOid}\t${automationRef}`;
}

function publishWithReadbacks(
  views: string[],
  refsRead: string[] = [refs()],
  { pushCode = 0, editCode = 0, openPr = '12' } = {}
) {
  const f = fixture([
    { match: `git -C packages/core checkout --detach ${head}`, result: '' },
    { match: 'git diff --quiet -- packages/core', code: 1 },
    { match: 'git add packages/core', result: '' },
    { match: 'git commit -m', result: '' },
    { match: 'git rev-parse HEAD', result: other },
    { match: 'git rev-parse origin/master', result: expectedBase },
    { match: 'git diff --name-only origin/master...HEAD', result: 'packages/core' },
    { match: pushCommand, code: pushCode },
    { match: 'gh pr edit 12', code: editCode },
    {
      match: 'gh pr create',
      result: `https://github.com/${repository}/pull/12`,
    },
    { match: 'gh pr view 12', results: views },
    { match: remoteRead, results: refsRead },
    { match: 'gh workflow run', result: '' },
  ]);
  const result = cli('update-browser-core.ts', 'publish', {
    ...f.env,
    CORE_SHA: head,
    CURRENT_CORE_SHA: other,
    CLASSIFIED_BASE_SHA: other,
    CLASSIFIED_CORE_SHA: head,
    REMOTE_BRANCH_SHA: previousHead,
    OPEN_PR: openPr,
    CONSUMER_IMPACT: 'true',
    PREFLIGHT: 'true',
  });
  return { result, calls: f.calls() };
}

function verifyOnePublication(calls: string[]): void {
  const writesBeforeHandoff = calls.filter(
    (call) => call.startsWith(pushCommand) || call.startsWith('gh pr edit')
  );
  assert.equal(writesBeforeHandoff.length, 2);
  assert(writesBeforeHandoff[0]?.endsWith(`--force-with-lease=${automationRef}:${previousHead}`));
  assert(writesBeforeHandoff[1]?.startsWith('gh pr edit 12'));
}

function expectNoPreflight(calls: string[]): void {
  assert.equal(
    calls.some((call) => call.startsWith('gh workflow run')),
    false
  );
}

test('publish leases the branch and verifies the generated PR head before diagnostics', () => {
  const { result, calls } = publishWithReadbacks([prView(other)]);
  assert.equal(result.status, 0, result.stderr);
  verifyOnePublication(calls);
  const edit = calls.findIndex((call) => call.startsWith('gh pr edit'));
  const view = calls.findIndex((call) => call.startsWith('gh pr view'));
  const remote = calls.indexOf(remoteRead);
  const diagnostic = calls.findIndex((call) => call.startsWith('gh workflow run'));
  assert(edit >= 0 && edit < view && view < remote && remote < diagnostic);
  assert.equal(calls.filter((call) => call.startsWith('gh workflow run')).length, 2);
});

test('publish waits for a known predecessor readback on the unchanged remote refs', () => {
  const { result, calls } = publishWithReadbacks([prView(previousHead), prView(other)]);
  assert.equal(result.status, 0, result.stderr);
  verifyOnePublication(calls);
  const tail = calls
    .filter(
      (call) =>
        call.startsWith('gh pr view') || call === remoteRead || call.startsWith('gh workflow run')
    )
    .map((call) => (call === remoteRead ? 'refs' : call.split(' ').slice(0, 3).join(' ')));
  assert.deepEqual(tail, [
    'gh pr view',
    'refs',
    'gh pr view',
    'refs',
    'gh workflow run',
    'gh workflow run',
  ]);
});

test('publish fails closed when a PR head changes after the push', () => {
  const { result, calls } = publishWithReadbacks([prView(head), prView(other)]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /PR head changed/);
  verifyOnePublication(calls);
  assert.equal(calls.filter((call) => call.startsWith('gh pr view')).length, 1);
  expectNoPreflight(calls);
});

test('publish fails closed on an unexpected PR base or identity', () => {
  for (const override of [
    { baseRefName: 'next' },
    { baseRefOid: head },
    { state: 'CLOSED' },
    { headRefName: 'another-head' },
    { headRepository: { nameWithOwner: 'fork/repo' }, isCrossRepository: true },
  ]) {
    const { result, calls } = publishWithReadbacks([prView(previousHead, override), prView(other)]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /PR identity or base changed/);
    verifyOnePublication(calls);
    assert.equal(calls.filter((call) => call.startsWith('gh pr view')).length, 1);
    expectNoPreflight(calls);
  }
});

test('publish stops when a read never confirms the published ref or either ref moves', () => {
  const remoteCases = [[refs(previousHead)], [refs(), refs(head)], [refs(), refs(other, head)]];
  for (const samples of remoteCases) {
    const { result, calls } = publishWithReadbacks([prView(previousHead), prView(other)], samples);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Remote refs changed before handoff/);
    verifyOnePublication(calls);
    assert.equal(calls.filter((call) => call === remoteRead).length, samples.length);
    assert.equal(calls.filter((call) => call.startsWith('gh pr view')).length, samples.length);
    expectNoPreflight(calls);
  }
});

test('publish exhausts bounded stale readbacks without a write retry or preflight', () => {
  const { result, calls } = publishWithReadbacks([prView(previousHead)]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /PR head did not converge/);
  verifyOnePublication(calls);
  assert.equal(calls.filter((call) => call.startsWith('gh pr view')).length, 4);
  assert.equal(calls.filter((call) => call === remoteRead).length, 4);
  expectNoPreflight(calls);
});

test('publish does not retry an unexpected predecessor on a newly created PR', () => {
  const { result, calls } = publishWithReadbacks([prView(previousHead), prView(other)], [refs()], {
    openPr: '',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /PR head changed/);
  assert.equal(calls.filter((call) => call.startsWith('gh pr create')).length, 1);
  assert.equal(calls.filter((call) => call.startsWith('gh pr view')).length, 1);
  expectNoPreflight(calls);
});

test('publish preserves a failed write and does not repeat or perform handoff reads', () => {
  for (const [pushCode, editCode] of [
    [7, 0],
    [0, 9],
  ] as const) {
    const { result, calls } = publishWithReadbacks([prView(other)], [refs()], {
      pushCode,
      editCode,
    });
    assert.equal(result.status, pushCode || editCode);
    assert.equal(calls.filter((call) => call.startsWith(pushCommand)).length, 1);
    assert.equal(calls.filter((call) => call.startsWith('gh pr edit')).length, pushCode ? 0 : 1);
    assert.equal(
      calls.some((call) => call.startsWith('gh pr view') || call === remoteRead),
      false
    );
    expectNoPreflight(calls);
  }
});

test('prepare stops on a signaled Git operation without publishing a ready result', () => {
  const f = fixture([
    { match: 'git ls-remote --heads origin automation/update-browser-core', result: '' },
    { match: 'gh pr list', result: '[]' },
    { match: 'git fetch origin master', signal: 'SIGTERM' },
  ]);
  const result = cli('update-browser-core.ts', 'prepare', {
    ...f.env,
    CORE_REPOSITORY: 'PiesP/browser-core',
    INPUT_CORE_SHA: head,
    GITHUB_EVENT_NAME: 'workflow_dispatch',
  });
  assert.notEqual(result.status, 0);
  assert.equal(readFileSync(f.output, 'utf8'), '');
  assert.equal(
    f.calls().some((call) => call.includes('git switch')),
    false
  );
});

test('publication rejects classification drift before running any command', () => {
  for (const classified of [
    { CLASSIFIED_BASE_SHA: head, CLASSIFIED_CORE_SHA: head },
    { CLASSIFIED_BASE_SHA: other, CLASSIFIED_CORE_SHA: other },
    { CLASSIFIED_BASE_SHA: other },
    { CLASSIFIED_CORE_SHA: 'malformed' },
  ]) {
    const f = fixture([]);
    const result = cli('update-browser-core.ts', 'publish', {
      ...f.env,
      CORE_SHA: head,
      CURRENT_CORE_SHA: other,
      ...classified,
      CONSUMER_IMPACT: 'true',
    });
    assert.notEqual(result.status, 0);
    assert.deepEqual(f.calls(), []);
  }
});
