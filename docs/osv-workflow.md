# OSV workflow ownership and validation

`.github/workflows/security.yaml` runs the `consumer` profile of the pinned
`PiesP/browser-core/automation/actions/prepare-osv` action. The action copies
its fixed TypeScript helper closure to a private runner directory. The
`packages/core` gitlink remains the product runtime dependency and does not
provide the security workflow helper. The scanner image is resolved independently
from the reviewed tool-metadata source by the `pin-metadata` job. Failed metadata
preparation fails the event-selected OSV job and security summary even when
dependency routing would make that job a no-op. The alternate OSV job skips.

The PR diff and full OSV jobs have distinct check names. The `security-decision`
job validates routing, reviewed scanner metadata, the event-selected OSV job,
Semgrep, and applicable CodeQL and tool-freshness results. The shell-only
`Security scan summary` job writes the seven scan outcomes independently of the
decision runtime and fails if the decision did not succeed. The single
`pr-gate/osv / osv-scan` compatibility job requires that summary to succeed.
An unaffected dependency path is an explicit successful no-op in its selected OSV
job; it is not a fresh dependency scan. Successful CodeQL analysis establishes completed
analysis, not zero CodeQL alerts. The separate CI workflow emits `CI gate
summary`, which requires completed routing and successful quality, unit, E2E,
and build jobs, including their explicit unaffected-path no-ops. The settings
declaration names both summaries with GitHub Actions App ID 15368; live branch
protection must be checked separately after the producers run on a PR.

For pull requests, the workflow checks out the target history, switches to the
trusted PR base, initializes that base's submodule, sets up Node without a
dependency install, and prepares the helper. It scans the base, restores the
target and its submodule, scans the target, then reports introduced findings.
For merge groups, the Node setup and helper preparation use the merge-group
base manifest before restoring the target for a full scan. Push, schedule, and
manual runs verify the checked-out SHA against the event SHA before setup.
The helper remains in private runner storage across the target checkout.

The retired consumer Python validator and workflow execution fixtures map to
the provider's tests as follows. The provider tests exercise the real CLI with
fake Docker; this repository's `osv-workflow-composition.test.ts` exercises the
actual workflow wiring, conditions, trust order, helper output path, and CLI
modes without loading code from another checkout.

| Retired consumer coverage | Provider fixture coverage |
| --- | --- |
| Valid findings, nullable aliases, vulnerability summaries, and unknown metadata are preserved | `test/scripts/osv-validator.test.ts`: `preserves consumer findings with nullable aliases and unknown metadata`, `preserves unknown metadata integer lexemes exactly` |
| Malformed JSON, duplicate keys, non-finite values, overflowing numbers, missing or wrong-shaped results, and stale output removal | `test/scripts/osv-validator.test.ts`: strict JSON parser cases and `removes stale output on invalid input`, including the retired exact invalid-result shape |
| Missing source, invalid package fields, missing vulnerability ID, invalid groups and aliases | `test/scripts/osv-validator.test.ts`: consumer schema, malformed nested package records, and exact retired shapes in `removes stale output on invalid input` |
| Input/output same-path and hardlink alias protection | `test/scripts/osv-validator.test.ts`: same, relative, hardlink, symlink, and parent-symlink alias matrix |
| Trusted validator materialization at PR base and merge-group base | `test/scripts/prepare-osv-helper.test.ts`: fixed private closure, byte equality, symlink rejection, partial-copy cleanup; local composition test checks base-before-action order |
| Scanner status 0 or 1, stale raw/normalized output, missing or malformed raw output, reporter parse diagnostics, and nonzero or signaled Docker | `test/scripts/consumer-workflow.test.ts`: scan mode argv, stale output, scanner/raw-reporter failures, parse diagnostics, signal propagation, and log replacement |
| PR diff and full reporter argv, valid SARIF, vulnerability exit 1, malformed SARIF, reporter failures, and upload authorization | `test/scripts/consumer-workflow.test.ts`: report-pr/report-full argv, SARIF and status cases, invalid inputs, output-write failure, and replaced-log cases; local composition test checks upload condition |

The retired workflow test also had optional real-container reporter cases gated
by `OSV_TEST_CONTAINER_RUNTIME`. Those are runtime evidence, separate from the
unit and workflow-composition checks above; do not count a fake-Docker test as
a real-container run.

## Workflow decision updates and rollback

Both workflows prepare runner trust and call `.github/actions/workflow-decision`
from the same reviewed full commit SHA. The action uses the runner's Node 24
runtime and receives routing, event, and result values through its environment.
It requires no workspace checkout, dependency installation, or access token.

For a future action update, keep the currently pinned action files in a test
fixture for the pin and digest checks while exercising the new source separately.
Land the new action through the protected branch first. After reviewing its files
and testing the isolated entry point, update both workflow pins and the reviewed
digests in `test/unit/config/ci-infrastructure.test.ts` together. The checked-out
files can serve as the digest check inputs once both pins refer to that source.
Dependabot leaves this action reference for manual updates.

Roll back to a previous reviewed full SHA with its matching file digests. For the
first activation, rolling back the activation commit restores the original shell
decisions. Verify the required contexts on the rollback candidate without changing
their names.
