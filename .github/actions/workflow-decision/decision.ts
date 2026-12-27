type Environment = Readonly<Record<string, string | undefined>>;
type DecisionLog = Pick<Console, 'error' | 'log'>;

const ciEvents = ['pull_request', 'push', 'merge_group', 'workflow_dispatch'];
const ciGates = ['quality', 'unit', 'e2e', 'build'];
const securityFullEvents = ['merge_group', 'push', 'schedule', 'workflow_dispatch'];

function logValue(value: string | undefined): string {
  // Keep values on one line and break both GitHub Actions command delimiters.
  return (value ?? '')
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ')
    .replace(/:(?=:)/gu, ': ')
    .replaceAll('##[', '# #[');
}

function isRoutingDecision(value: string | undefined): boolean {
  return value === 'true' || value === 'false';
}

function decideCi(env: Environment, output: DecisionLog): 0 | 1 {
  if (!ciEvents.includes(env.EVENT_NAME ?? '')) return 1;
  if (env.CHANGES_RESULT !== 'success') {
    output.error(`CI routing did not complete: ${logValue(env.CHANGES_RESULT)}`);
    return 1;
  }

  const gates = ciGates.map((gate) => {
    const prefix = gate.toUpperCase();
    return { gate, selected: env[`${prefix}_SELECTED`], result: env[`${prefix}_RESULT`] };
  });
  for (const { selected } of gates) {
    if (!isRoutingDecision(selected)) {
      output.error(`Missing or invalid CI routing decision: ${logValue(selected)}`);
      return 1;
    }
  }

  let failed: 0 | 1 = 0;
  for (const { gate, selected, result } of gates) {
    if (result !== 'success') {
      output.error(`CI ${gate} (${selected}) did not succeed: ${logValue(result)}`);
      failed = 1;
    } else if (selected === 'false') {
      output.log(
        gate === 'build'
          ? 'CI build: no-op on PR/merge-group/manual, protected push still builds.'
          : `CI ${gate}: explicit unchanged-path no-op; validation did not run.`
      );
    }
  }
  return failed;
}

function decideSecurity(env: Environment, output: DecisionLog): 0 | 1 {
  const event = env.EVENT_NAME ?? '';
  let failed: 0 | 1 = 0;
  function fail(message: string): void {
    output.error(message);
    failed = 1;
  }
  function expectResult(label: string, result: string | undefined, required = true): void {
    if (result !== (required ? 'success' : 'skipped')) {
      const expectation = required ? `${label} to succeed` : `irrelevant ${label} to skip`;
      fail(`Expected ${expectation} for ${logValue(event)}, got: ${logValue(result)}`);
    }
  }

  expectResult('security routing', env.CHANGES_RESULT);
  expectResult('scanner pin metadata', env.PIN_METADATA_RESULT);
  if (
    !/^ghcr\.io\/google\/osv-scanner-action@sha256:[0-9a-f]{64}$/u.test(env.OSV_SCANNER_IMAGE ?? '')
  ) {
    fail('Missing or invalid reviewed OSV scanner image output');
  }
  if (
    !/^semgrep\/semgrep:[0-9]+\.[0-9]+\.[0-9]+@sha256:[0-9a-f]{64}$/u.test(env.SEMGREP_IMAGE ?? '')
  ) {
    fail('Missing or invalid reviewed Semgrep image output');
  }
  for (const selected of [
    env.CODEQL_REQUIRED,
    env.PINNED_TOOLS_REQUIRED,
    env.DEPENDENCY_REQUIRED,
    env.SEMGREP_REQUIRED,
    env.SEMGREP_FULL_REQUIRED,
  ]) {
    if (!isRoutingDecision(selected)) {
      fail(`Missing or invalid security routing decision: ${logValue(selected)}`);
    }
  }

  expectResult('CodeQL', env.CODEQL_RESULT, env.CODEQL_REQUIRED === 'true');
  expectResult('Semgrep', env.SEMGREP_RESULT);
  // The workflow supplies a freshness result even when the event does not check it.
  const freshness = env.PINNED_TOOLS_RESULT;
  if (freshness === undefined) fail('Missing pinned tool freshness result');
  if (event === 'pull_request') {
    expectResult('OSV PR diff', env.OSV_PR_RESULT);
    expectResult('OSV full alternate', env.OSV_FULL_RESULT, false);
  } else if (securityFullEvents.includes(event)) {
    if (event !== 'merge_group' && freshness !== undefined) {
      const freshnessRequired =
        event === 'workflow_dispatch' || env.PINNED_TOOLS_REQUIRED === 'true';
      expectResult('pinned tool freshness', freshness, freshnessRequired);
    }
    expectResult('OSV full', env.OSV_FULL_RESULT);
    expectResult('OSV PR alternate', env.OSV_PR_RESULT, false);
  } else {
    fail(`Unsupported security workflow event: ${logValue(event)}`);
  }
  return failed;
}

export function runWorkflowDecision(env: Environment, output: DecisionLog): 0 | 1 {
  switch (env.WORKFLOW_DECISION) {
    case 'ci':
      return decideCi(env, output);
    case 'security':
      return decideSecurity(env, output);
    default:
      output.error(`Unsupported workflow decision: ${logValue(env.WORKFLOW_DECISION)}`);
      return 1;
  }
}
