// GitHub Actions expressions are literal workflow assertions.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vite-plus/test';

import { runWorkflowDecision } from '../../../.github/actions/workflow-decision/decision.ts';
import cloudflare from '../../../cloudflare.config.ts';
import bundler from '../../../wrangler.config.ts';

const root = resolve(import.meta.dirname, '../../..');
const ci = readFileSync(resolve(root, '.github/workflows/ci.yaml'), 'utf8');
const security = readFileSync(resolve(root, '.github/workflows/security.yaml'), 'utf8');
const reviewedDecisionSha = '23057ce615b47009786abfabaaac92af1ddbba0c';
const reviewedDecisionFiles = {
  'action.yaml': '47e5b7ec673e1657a2d748b7f9c6c7afdc703e7b026a68a6cabf92da51f21aea',
  'index.mjs': '62ee15c699a422641d7c6dff1038f6ff507da526a410889558321e641002ea00',
  'decision.ts': 'cbe0eb7ec1292cb8b602ab1f75dfcca645219b2de32a95653056b0fc8cc0d41e',
};
const scanResults = {
  CHANGES_RESULT: 'changes',
  PIN_METADATA_RESULT: 'pin-metadata',
  PINNED_TOOLS_RESULT: 'pinned-tools',
  OSV_PR_RESULT: 'osv-scan-pr',
  OSV_FULL_RESULT: 'osv-scan-dispatch',
  CODEQL_RESULT: 'codeql',
  SEMGREP_RESULT: 'semgrep',
};

function resultBindings(jobs: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(jobs).map(([env, job]) => [env, `\${{ needs.${job}.result }}`])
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

function stepEnvironment(step: string) {
  return Object.fromEntries(
    Array.from(step.matchAll(/^ {10}([A-Za-z_][A-Za-z0-9_]*): (.+)$/gm), ([, name, binding]) => [
      name,
      binding,
    ])
  );
}

function runWorkflowScript(step: string, env: NodeJS.ProcessEnv = {}) {
  const script = step.match(/^ {8}run: (.*)$/m)?.[1];
  if (!script) throw new Error(`Shell step has no run command: ${step}`);
  const command =
    script === '|' ? step.split('        run: |\n')[1]?.replace(/^ {10}/gm, '') : script;
  if (!command) throw new Error(`Shell step has no command body: ${step}`);
  return spawnSync('bash', ['-e', '-c', command], { encoding: 'utf8', env });
}

function runSummary(mode: 'ci' | 'security', env: NodeJS.ProcessEnv) {
  let stdout = '';
  let stderr = '';
  const status = runWorkflowDecision(
    { ...env, WORKFLOW_DECISION: mode },
    {
      log: (message: string) => {
        stdout += `${message}\n`;
      },
      error: (message: string) => {
        stderr += `${message}\n`;
      },
    }
  );

  return { status, stdout, stderr };
}

function ciEnvironment(event: string, results: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    EVENT_NAME: event,
    CHANGES_RESULT: 'success',
    QUALITY_SELECTED: 'true',
    UNIT_SELECTED: 'true',
    E2E_SELECTED: 'true',
    BUILD_SELECTED: 'true',
    QUALITY_RESULT: 'success',
    UNIT_RESULT: 'success',
    E2E_RESULT: 'success',
    BUILD_RESULT: 'success',
    ...results,
  };
}

function securityEnvironment(event: string, results: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const pins = JSON.parse(readFileSync(resolve(root, 'scripts/ci/pinned-tools.json'), 'utf8')) as {
    osv: { image: string };
    semgrep: { image: string };
  };
  return {
    EVENT_NAME: event,
    CHANGES_RESULT: 'success',
    PIN_METADATA_RESULT: 'success',
    OSV_SCANNER_IMAGE: pins.osv.image,
    SEMGREP_IMAGE: pins.semgrep.image,
    PINNED_TOOLS_RESULT: ['push', 'schedule', 'workflow_dispatch'].includes(event)
      ? 'success'
      : 'skipped',
    OSV_PR_RESULT: event === 'pull_request' ? 'success' : 'skipped',
    OSV_FULL_RESULT: event === 'pull_request' ? 'skipped' : 'success',
    CODEQL_RESULT: 'success',
    SEMGREP_RESULT: 'success',
    CODEQL_REQUIRED: 'true',
    PINNED_TOOLS_REQUIRED: 'true',
    DEPENDENCY_REQUIRED: 'true',
    SEMGREP_REQUIRED: 'true',
    SEMGREP_FULL_REQUIRED: 'true',
    ...results,
  };
}

function runCiSummary(event: string, results?: NodeJS.ProcessEnv) {
  return runSummary('ci', ciEnvironment(event, results));
}

function runSecuritySummary(event: string, results?: NodeJS.ProcessEnv) {
  return runSummary('security', securityEnvironment(event, results));
}

describe('CI and Pages infrastructure', () => {
  it('keeps the Cloudflare Pages toolchain aligned with repository pins', () => {
    const packageJson = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
      packageManager: string;
    };
    const nodeVersion = readFileSync(resolve(root, '.node-version'), 'utf8').trim();
    const wrangler = readFileSync(resolve(root, 'wrangler.toml'), 'utf8');

    expect(nodeVersion).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(wrangler.match(/^PNPM_VERSION\s*=\s*"([^"]+)"/m)?.[1]).toBe(
      packageJson.packageManager.replace(/^pnpm@/, '')
    );
    expect(wrangler).not.toMatch(/^NODE_VERSION\s*=/m);
  });

  it('packages the Pages output with the same site identity and custom 404', () => {
    const pages = readFileSync(resolve(root, 'wrangler.toml'), 'utf8');
    const output = pages.match(/^pages_build_output_dir\s*=\s*"([^"]+)"/m)?.[1];
    expect(bundler).toMatchObject({ assetsDirectory: `./${output}` });
    expect(cloudflare).toEqual({
      worker: {
        name: pages.match(/^name\s*=\s*"([^"]+)"/m)?.[1],
        compatibilityDate: pages.match(/^compatibility_date\s*=\s*"([^"]+)"/m)?.[1],
        assets: { notFoundHandling: '404-page' },
      },
    });
  });

  it('preserves security gates while routing expensive scans by changed path', () => {
    const workflow = readFileSync(resolve(root, '.github/workflows/security.yaml'), 'utf8');

    const changes = jobBlock(workflow, 'changes');
    expect(changes).toContain('name: Classify security changes');
    expect(changes).toMatch(
      /uses: PiesP\/browser-core\/automation\/actions\/classify-changes@[0-9a-f]{40}\n        with:\n          profile: converter\n/
    );
    expect(changes).not.toContain('run:');
    expect(workflow).toContain("needs.changes.outputs.security_tools == 'true'");
    expect(workflow).toContain("needs.changes.outputs.dependency == 'true'");
    expect(workflow).toContain("needs.changes.outputs.codeql == 'true'");
    expect(workflow).toContain("needs.changes.outputs.semgrep_full == 'true'");
    expect(workflow).toContain('Run Semgrep secrets scan on routine events');
    expect(workflow).toContain(
      "github.event_name == 'push' || github.event_name == 'workflow_dispatch' || github.event_name == 'merge_group' || github.event_name == 'schedule'"
    );
    expect(workflow).toContain(
      "github.event_name == 'push' || github.event_name == 'schedule' || github.event_name == 'workflow_dispatch' || github.event_name == 'pull_request' || github.event_name == 'merge_group'"
    );
  });

  it('runs the reviewed decision action after trust setup with only declared job inputs', () => {
    for (const [workflow, jobId, mode, needs, bindings] of [
      [
        ci,
        'ci-summary',
        'ci',
        'needs: [changes, quality, unit, e2e, build]',
        {
          ...resultBindings({
            CHANGES_RESULT: 'changes',
            QUALITY_RESULT: 'quality',
            UNIT_RESULT: 'unit',
            E2E_RESULT: 'e2e',
            BUILD_RESULT: 'build',
          }),
          QUALITY_SELECTED: '${{ needs.changes.outputs.quality }}',
          UNIT_SELECTED: '${{ needs.changes.outputs.unit }}',
          E2E_SELECTED: '${{ needs.changes.outputs.e2e }}',
          BUILD_SELECTED: '${{ needs.changes.outputs.build }}',
        },
      ],
      [
        security,
        'security-decision',
        'security',
        'needs:\n      [changes, pin-metadata, pinned-tools, osv-scan-pr, osv-scan-dispatch, codeql, semgrep]',
        {
          ...resultBindings(scanResults),
          OSV_SCANNER_IMAGE: '${{ needs.pin-metadata.outputs.OSV_SCANNER_IMAGE }}',
          SEMGREP_IMAGE: '${{ needs.pin-metadata.outputs.SEMGREP_IMAGE }}',
          CODEQL_REQUIRED: '${{ needs.changes.outputs.codeql }}',
          PINNED_TOOLS_REQUIRED: '${{ needs.changes.outputs.security_tools }}',
          DEPENDENCY_REQUIRED: '${{ needs.changes.outputs.dependency }}',
          SEMGREP_REQUIRED: '${{ needs.changes.outputs.semgrep }}',
          SEMGREP_FULL_REQUIRED: '${{ needs.changes.outputs.semgrep_full }}',
        },
      ],
    ] as const) {
      const job = jobBlock(workflow, jobId);
      expect(job).toContain(`\n    ${needs}\n`);
      expect(job).toContain('\n    runs-on: ubuntu-24.04\n');
      expect(job).toContain('\n    permissions: {}\n');
      expect(job.match(/^\s+if: .*$/gm)).toEqual(['    if: ${{ always() }}']);
      expect(job).not.toMatch(/^\s+(continue-on-error|run|with|working-directory|outputs):/m);
      const steps = job.split(/^ {6}- /m).slice(1);
      expect(steps).toHaveLength(2);
      expect(steps[0]?.trimEnd()).toMatch(
        /^uses: PiesP\/browser-core\/automation\/actions\/prepare-node-trust@[0-9a-f]{40}\n {8}id: node_trust$/u
      );
      const decision = steps[1] ?? '';
      expect(decision).toContain(
        `\n        uses: PiesP/wasm-motion-converter/.github/actions/workflow-decision@${reviewedDecisionSha}\n`
      );
      expect(stepEnvironment(decision)).toEqual({
        WORKFLOW_DECISION: mode,
        EVENT_NAME: '${{ github.event_name }}',
        ...bindings,
      });
    }
  });

  it('rejects incomplete CI routing and skipped or failed dependent jobs', () => {
    expect(runCiSummary('pull_request').status).toBe(0);
    for (const changes of ['failure', 'cancelled', 'skipped', '', undefined]) {
      expect(runCiSummary('pull_request', { CHANGES_RESULT: changes }).status, changes).toBe(1);
    }
    for (const selected of [
      'QUALITY_SELECTED',
      'UNIT_SELECTED',
      'E2E_SELECTED',
      'BUILD_SELECTED',
    ]) {
      for (const invalid of ['', 'unknown', 'TRUE', undefined]) {
        expect(runCiSummary('pull_request', { [selected]: invalid }).status, selected).toBe(1);
      }
    }
    for (const result of ['QUALITY_RESULT', 'UNIT_RESULT', 'E2E_RESULT', 'BUILD_RESULT']) {
      for (const outcome of ['', 'failure', 'cancelled', 'skipped', undefined]) {
        expect(runCiSummary('pull_request', { [result]: outcome }).status, result).toBe(1);
      }
    }
    expect(runCiSummary('unknown').status).toBe(1);
  });

  it('accepts explicit unaffected CI no-ops only after routing and jobs succeed', () => {
    const noOp = runCiSummary('pull_request', {
      QUALITY_SELECTED: 'false',
      UNIT_SELECTED: 'false',
      E2E_SELECTED: 'false',
      BUILD_SELECTED: 'false',
    });
    expect(noOp.status, noOp.stderr).toBe(0);
    expect(noOp.stdout).toContain('validation did not run');
    expect(
      runCiSummary('pull_request', { QUALITY_SELECTED: 'false', QUALITY_RESULT: 'skipped' }).status
    ).toBe(1);
  });

  it('checks exact CI events and reports all unsuccessful jobs in gate order', () => {
    for (const event of ['pull_request', 'push', 'merge_group', 'workflow_dispatch']) {
      expect(runCiSummary(event).status, event).toBe(0);
    }
    expect(runCiSummary('Pull_Request').status).toBe(1);
    const result = runCiSummary('push', {
      QUALITY_RESULT: 'failure',
      UNIT_SELECTED: 'false',
      UNIT_RESULT: 'cancelled',
      E2E_SELECTED: 'false',
      BUILD_SELECTED: 'false',
    });
    expect(result.status).toBe(1);
    expect(result.stderr.split('\n').filter(Boolean)).toEqual([
      'CI quality (true) did not succeed: failure',
      'CI unit (false) did not succeed: cancelled',
    ]);
    expect(result.stdout).toContain('protected push still builds');
  });

  it.each(['pull_request', 'merge_group', 'push', 'schedule', 'workflow_dispatch'])(
    'validates the actual scanner results for %s without manual status publishing',
    (event) => {
      const result = runSecuritySummary(event);
      expect(result.status, result.stderr).toBe(0);
      const required = [
        'CODEQL_RESULT',
        'SEMGREP_RESULT',
        event === 'pull_request' ? 'OSV_PR_RESULT' : 'OSV_FULL_RESULT',
      ];
      if (['push', 'schedule', 'workflow_dispatch'].includes(event)) {
        required.push('PINNED_TOOLS_RESULT');
      }
      for (const check of required) {
        for (const outcome of ['failure', 'cancelled', 'skipped', '', undefined]) {
          expect(runSecuritySummary(event, { [check]: outcome }).status, check).toBe(1);
        }
      }
    }
  );

  it('accepts only the routed CodeQL and freshness skips and rejects unknown events', () => {
    expect(
      runSecuritySummary('push', {
        CODEQL_REQUIRED: 'false',
        CODEQL_RESULT: 'skipped',
        PINNED_TOOLS_REQUIRED: 'false',
        PINNED_TOOLS_RESULT: 'skipped',
      }).status
    ).toBe(0);
    expect(
      runSecuritySummary('push', {
        CODEQL_REQUIRED: 'false',
        CODEQL_RESULT: 'failure',
      }).status
    ).toBe(1);
    expect(
      runSecuritySummary('push', {
        PINNED_TOOLS_REQUIRED: 'false',
        PINNED_TOOLS_RESULT: 'failure',
      }).status
    ).toBe(1);
    expect(
      runSecuritySummary('schedule', {
        PINNED_TOOLS_REQUIRED: 'false',
        PINNED_TOOLS_RESULT: 'skipped',
      }).status
    ).toBe(0);
    expect(
      runSecuritySummary('workflow_dispatch', {
        PINNED_TOOLS_REQUIRED: 'false',
        PINNED_TOOLS_RESULT: 'skipped',
      }).stderr
    ).toContain('Expected pinned tool freshness to succeed for workflow_dispatch');
    expect(
      runSecuritySummary('pull_request', {
        PINNED_TOOLS_REQUIRED: 'true',
        PINNED_TOOLS_RESULT: '',
      }).status
    ).toBe(0);
    expect(runSecuritySummary('pull_request', { PINNED_TOOLS_RESULT: undefined }).status).toBe(1);
    expect(runSecuritySummary('unknown').status).toBe(1);
  });

  it('rejects failed prerequisites, invalid security routing, and an unexpected OSV alternate', () => {
    for (const prerequisite of ['CHANGES_RESULT', 'PIN_METADATA_RESULT']) {
      for (const outcome of ['', 'failure', 'cancelled', 'skipped', undefined]) {
        expect(
          runSecuritySummary('pull_request', { [prerequisite]: outcome }).status,
          prerequisite
        ).toBe(1);
      }
    }
    for (const selected of [
      'CODEQL_REQUIRED',
      'PINNED_TOOLS_REQUIRED',
      'DEPENDENCY_REQUIRED',
      'SEMGREP_REQUIRED',
      'SEMGREP_FULL_REQUIRED',
    ]) {
      for (const invalid of ['', 'unknown', 'TRUE', 'false ', undefined]) {
        expect(runSecuritySummary('pull_request', { [selected]: invalid }).status, selected).toBe(
          1
        );
      }
    }
    expect(runSecuritySummary('pull_request', { OSV_FULL_RESULT: 'success' }).status).toBe(1);
    expect(runSecuritySummary('merge_group', { OSV_PR_RESULT: 'success' }).status).toBe(1);
    expect(
      runSecuritySummary('pull_request', { CODEQL_REQUIRED: 'false', CODEQL_RESULT: 'skipped' })
        .status
    ).toBe(0);
  });

  it.each(['pull_request', 'push'])(
    'requires digest-shaped scanner outputs even for a %s dependency no-op',
    (event) => {
      const noOp = {
        DEPENDENCY_REQUIRED: 'false',
        SEMGREP_REQUIRED: 'false',
      };
      expect(runSecuritySummary(event, noOp).status).toBe(0);
      for (const output of ['OSV_SCANNER_IMAGE', 'SEMGREP_IMAGE']) {
        for (const invalid of [
          '',
          'unresolved',
          'semgrep/semgrep:1.184.0@sha256:short',
          `semgrep/semgrep:1.184.0@sha256:${'a'.repeat(63)}`,
          `ghcr.io/google/osv-scanner-action@sha256:${'a'.repeat(63)}`,
          `semgrep/semgrep:1.184.0@sha256:${'A'.repeat(64)}`,
          `ghcr.io/google/osv-scanner-action@sha256:${'a'.repeat(65)}`,
          undefined,
        ]) {
          const result = runSecuritySummary(event, { ...noOp, [output]: invalid });
          expect(result.status, `${event} ${output}: ${invalid}`).toBe(1);
          expect(result.stderr).toContain('image output');
        }
      }
    }
  );

  it('runs only the reviewed Node action files and neutralizes commands in diagnostics', () => {
    const directory = mkdtempSync(join(tmpdir(), 'wmc-workflow-decision-'));
    try {
      const cwd = join(directory, 'empty workspace');
      mkdirSync(cwd);
      for (const [file, digest] of Object.entries(reviewedDecisionFiles)) {
        const source = readFileSync(resolve(root, '.github/actions/workflow-decision', file));
        expect(createHash('sha256').update(source).digest('hex'), file).toBe(digest);
        writeFileSync(join(directory, file), source);
      }
      const action = readFileSync(join(directory, 'action.yaml'), 'utf8');
      expect(action).toMatch(/\nruns:\n  using: node24\n  main: index\.mjs\n$/u);
      const entry = join(directory, 'index.mjs');
      const execute = (env: NodeJS.ProcessEnv) =>
        spawnSync(process.execPath, [entry], { cwd, encoding: 'utf8', env });

      for (const [mode, env] of [
        ['ci', ciEnvironment('push')],
        ['security', securityEnvironment('pull_request')],
      ] as const) {
        const result = execute({ ...env, WORKFLOW_DECISION: mode });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toBe('');
      }

      const hostile = 'unexpected\r\n:::error::forged\u001b\u2028##[error]forged';
      for (const [env, prefix] of [
        [{}, 'Unsupported workflow decision: '],
        [{ WORKFLOW_DECISION: hostile }, 'Unsupported workflow decision: unexpected'],
        [
          { WORKFLOW_DECISION: 'ci', EVENT_NAME: 'push', CHANGES_RESULT: hostile },
          'CI routing did not complete: unexpected',
        ],
      ] as const) {
        const result = execute(env);
        expect(result.status, result.stderr).toBe(1);
        expect(result.stdout).toBe('');
        expect(result.stderr.startsWith(prefix)).toBe(true);
        expect(result.stderr.split('\n')).toHaveLength(2);
        expect(result.stderr).not.toMatch(/::|##\[|[\r\u001b\u2028]/u);
      }
      expect(readdirSync(cwd)).toEqual([]);
      expect(readdirSync(directory).sort()).toEqual(
        [...Object.keys(reviewedDecisionFiles), 'empty workspace'].sort()
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('writes all seven security outcomes independently and propagates any unsuccessful decision', () => {
    const summary = jobBlock(security, 'security-summary');
    expect(summary).toContain('\n    if: ${{ always() }}\n');
    expect(summary).toContain('\n    permissions: {}\n');
    expect(summary).toContain(
      '\n    needs:\n      [changes, pin-metadata, pinned-tools, osv-scan-pr, osv-scan-dispatch, codeql, semgrep, security-decision]\n'
    );
    expect(summary).not.toMatch(/^\s+(uses|continue-on-error|with|working-directory):/m);
    const steps = summary.split(/^ {6}- /m).slice(1);
    expect(steps).toHaveLength(2);
    const [report = '', requireDecision = ''] = steps;
    expect(report).not.toMatch(/^\s+if:/m);
    expect(stepEnvironment(report)).toEqual(resultBindings(scanResults));
    expect(requireDecision.trimEnd()).toBe(`name: Require a successful security decision
        if: \${{ always() && needs.security-decision.result != 'success' }}
        run: exit 1`);

    const directory = mkdtempSync(join(tmpdir(), 'wmc-security-summary-'));
    try {
      const table = join(directory, 'step summary');
      const results = {
        CHANGES_RESULT: 'success',
        PIN_METADATA_RESULT: 'failure',
        PINNED_TOOLS_RESULT: 'skipped',
        OSV_PR_RESULT: 'cancelled',
        OSV_FULL_RESULT: 'skipped',
        CODEQL_RESULT: 'failure',
        SEMGREP_RESULT: 'success',
      };
      for (const decision of ['success', 'failure', 'cancelled', 'skipped', '']) {
        writeFileSync(table, 'Existing summary\n');
        const reportResult = runWorkflowScript(report, { ...results, GITHUB_STEP_SUMMARY: table });
        expect(reportResult.status, reportResult.stderr).toBe(0);
        // The workflow condition above selects the failure step for every non-success result.
        if (decision !== 'success')
          expect(runWorkflowScript(requireDecision).status, decision).toBe(1);
        expect(readFileSync(table, 'utf8')).toBe(`Existing summary
## Security scan results

| Check | Result |
| --- | --- |
| Security routing | success |
| Scanner pin metadata | failure |
| Pinned tool freshness | skipped |
| OSV PR diff | cancelled |
| OSV full | skipped |
| CodeQL | failure |
| Semgrep | success |
`);
      }
      expect(runWorkflowScript(report, { ...results, GITHUB_STEP_SUMMARY: directory }).status).toBe(
        1
      );
      expect(
        runWorkflowScript(report, {
          ...results,
          CODEQL_RESULT: undefined,
          GITHUB_STEP_SUMMARY: table,
        }).status
      ).toBe(1);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('makes the single public OSV context depend on the completed security decision', () => {
    const relay = jobBlock(security, 'osv-required');
    expect(relay).toContain('\n    if: ${{ always() }}\n');
    expect(relay).toContain('\n    needs: security-summary\n');
    expect(relay).toContain('\n    permissions: {}\n');
    expect(relay).not.toMatch(/^\s+(uses|continue-on-error|with):/m);
    expect(relay.match(/^\s+if: .*$/gm)).toEqual(['    if: ${{ always() }}']);
    expect(stepEnvironment(relay)).toEqual({
      SECURITY_RESULT: '${{ needs.security-summary.result }}',
    });
    expect(runWorkflowScript(relay, { SECURITY_RESULT: 'success' }).status).toBe(0);
    for (const outcome of ['', 'failure', 'cancelled', 'skipped', undefined]) {
      expect(runWorkflowScript(relay, { SECURITY_RESULT: outcome }).status, outcome).toBe(1);
    }
  });

  it('keeps tagged release publication out of repository workflows', () => {
    const workflows = resolve(root, '.github/workflows');
    for (const file of readdirSync(workflows).filter((name) => /\.ya?ml$/.test(name))) {
      const workflow = readFileSync(resolve(workflows, file), 'utf8');
      expect(workflow, file).not.toMatch(/^ +uses: softprops\/action-gh-release@/m);
      expect(workflow, file).not.toMatch(/^ +publish_branch: ['"]?release['"]?\s*$/m);
      expect(workflow, file).not.toMatch(/\bgh release (?:create|upload)\b/);
    }
  });
});
