# Feedback and development

## Contribution policy

A single maintainer develops and reviews changes with AI assistance.
Report bugs and request features through GitHub Issues. Describe what
happened, what you expected and why it matters. External pull requests
and patches are not accepted. The maintainer decides what to implement
and release. Authorized automation may open internal pull requests.
Report vulnerabilities privately under the repository's security policy.
Reports do not guarantee implementation, individual support, or a timeline.
This policy does not restrict rights granted by the applicable license.

## Communication

- Questions and troubleshooting: [SUPPORT.md](./SUPPORT.md)
- Bugs and feature requests: [GitHub Issues](https://github.com/PiesP/wasm-motion-converter/issues)
- Security and privacy reports: [.github/SECURITY.md](./.github/SECURITY.md)

## Before opening an issue

- Read [README.md](./README.md) and [SUPPORT.md](./SUPPORT.md)
- Check existing issues

### Bug reports: include diagnostics

- The UTC build date shown in the page footer
- The WebCodecs or input-codec error shown by the application
- Relevant browser console errors
- Browser + version
- OS + device type
- Expected vs. actual behavior
- Exact repro steps
- Input video details (format, codec, resolution, file size)

Avoid attaching sensitive or private files.

## Development setup

The following instructions cover local builds and internal maintenance.

Install the reviewed global Vite+ CLI, then use its project-selected Node and
package manager. `.node-version`, `packageManager`, and the default workspace
catalog select the exact versions. Initialize the shared submodule before the
frozen install:

```bash
git submodule update --init --recursive
vp env current
vp install --frozen-lockfile -- --no-runtime
vp run dev
```

COOP/COEP headers are configured in `vite.config.ts` for development and preview.

## Dependency and action updates

Dependabot manages workflow dependencies. The reviewed shared
`browser-core/automation/actions/setup-project` action installs catalog-pinned
Vite+, selects `.node-version` and `packageManager`, and performs a frozen
install. Changed-path routing runs without installing project dependencies.

Every workflow action job first invokes the [browser-core Node trust preparation](https://github.com/PiesP/browser-core/blob/381b4ca733494cf069212cd0d16458389a83c623/automation/README.md#consumer-contract) at that reviewed SHA, with OpenSSL trust settings inherited by action bootstrap and post steps. The helper supports Ubuntu 24.04 and Alpine 3.23; unsupported systems fail before later actions. Its step boundary does not cover runner downloads or container pulls that happen before steps.

For an action update, verify the full commit SHA against the official upstream
release. Update any affected independent allowed-SHA expectations, including
`test/unit/config/toolchain-action.test.ts` for setup-provider changes, in the
same reviewed change; do not add unrelated expectations for other actions. Keep
the protected checkout, verified runtime, action inputs, cache behavior, locked
installation, and publication boundaries intact. Do not make the expected SHA
follow the workflow being tested.

Run the focused toolchain and dependency-policy tests, then `vp run verify` and
the applicable workflow checks. Preserve failed evidence and distinguish a
reviewed pin-contract update from a runtime failure before splitting or closing
an update PR.

## Command catalog

Run Vite+ tasks from the repository root with `.node-version` and
manifest-pinned pnpm after restoring the recorded `packages/core` gitlink. The dependency-free
`preinstall` check can run before dependencies exist. `packages/core` supplies
product runtime code; automation helpers are consumer-owned or separately
pinned. The table records execution stage, inputs, side effects and checks.

### Package commands

| Public command or family | Purpose; owner, runtime, and stage | Inputs, outputs, side effects; verification |
| --- | --- | --- |
| `vp install --frozen-lockfile -- --no-runtime` (`preinstall`) | Dependency-free `scripts/check/bootstrap.ts` checks the core manifest before `node_modules` exists. | Reads `packages/core/package.json`, prints actionable initialization steps and fails if absent; no check writes. `test/unit/config/command-adapters.test.ts` and `vp run check` cover the script; the package-manager install is separate. |
| `vp run dev`, `build`, `build:ci`, `preview` | `vp run build` runs `prebuild` licenses and quality, `vp build`, then `postbuild` validation. The package `build:ci` entry delegates once to native `build:ci:native`, which first checks the owned VP8 Windows input directory: README-only is valid, while a staged V8 video must match its frozen size and digest and no other entries or symlinks are allowed. The native task then runs licenses, build, and postbuild without repeating CI's separate quality gate; `verify` runs quality once before `build:ci`. `dev`/`preview` start servers. | Reads source/core and installed Vite+; builds write `dist/` and may update `public/LICENSES.md`. `scripts/check/run-child.test.ts`, the focused owned-input contract test, `vp run verify`, and artifact comparison check execution. |
| `vp run postbuild`, `clean` | `scripts/build/postbuild.ts` finalizes distribution headers/assets; `scripts/build/clean.ts` removes generated output. | Inspect `dist/_headers`, output manifest and licenses after a build; `test/unit/config/node-script-boundaries.test.ts` checks direct CLI/import behavior. |
| `vp run prepare:e2e:fixture`, `pretest:e2e:ci`, `pretest:e2e:resource`, `pretest:e2e:deploy` | `scripts/test/generate-e2e-video.ts` uses host FFmpeg/ffprobe; `scripts/test/prepare-resource-fixtures.ts` selects resource fixtures. | Writes ignored `public/test-video-*` files; requires codec tools on PATH. `test/unit/e2e-fixtures.test.ts`, child adapter tests, and affected E2E profile check outputs. |
| `vp run test:e2e`, `test:e2e:ci`, `test:e2e:resource`, `test:e2e:deploy` | Plain `test:e2e` runs Playwright; `scripts/test/run-playwright.ts` selects the named CI, resource or deploy profile in the caller environment. | Requires built app/fixtures and browsers; writes test results/screenshots. `scripts/check/run-child.test.ts` covers argv, cwd, env, exit and signal; browser profiles have distinct scopes. |
| `vp run verify:full` | Runs verify, coverage and `scripts/test/run-e2e-on-free-port.ts` CI smoke; chooses an ephemeral loopback port and invokes the project-local Vite+ task with process-group signal cleanup. | May bind loopback, generate fixtures, build, launch browsers and write reports; `test/unit/config/playwright-profile.test.ts` and CI smoke are checks. It is not all hardware/codec/Windows acceptance. |
| `vp run test`, `test:watch`, `test:cov`, `test:ci` | Vite+ projects: `unit` owns pure logic, configuration, file and VM suites under Node; `browser` owns `.browser.test` DOM, Solid and browser lifecycle suites under Chromium; `node-policy` owns `scripts/ci/repository-authority.test.ts`, `scripts/check/run-child.test.ts` and native HTTP/recovery tests. | `test`, `test:watch` and `test:cov` select `unit` and `browser` exactly once; `test:watch` stays active to rerun changed tests. Browser Mode requires local Chromium, installed in CI before coverage. Coverage retains the source scope and thresholds. `test:ci` selects `node-policy` with real Node globals, timers, Fetch/HTTP and no browser setup. It checks repository authority, portable child execution and loopback server behavior. Its subprocesses still execute actual Node, and its signal tests require POSIX where marked. Quality owns it; unit-only CI runs it before unit coverage so policy assertions are neither skipped nor repeated. |
| `vp run check`, `typecheck` | Standalone type-only Vite+ checking under `src/`, `scripts/`, `tooling/`, `worker/`, `validation/windows/`, `test/`, and `.github/actions/`, using each file's nearest `tsconfig.json`. The root context owns Vite, Vitest and Playwright configuration. `tsconfig.node.json` keeps scripts, tooling, and the workflow decision action on strict, erasable NodeNext types; Windows helpers add DOM types for evaluated browser code, and the service worker uses WebWorker types. | Read-only; quality already performs full type checking through `lint` and does not repeat this command. `test/unit/config/{typecheck-contexts,conversion-contract-types,node-script-boundaries}.test.ts` verifies positive and negative contracts with the same checker. |
| `vp run check:i18n` | `scripts/check/i18n.ts` compares locale JSON key sets. | Reads `src/i18n/*.json`; no writes; failure reports missing/extra keys. Run command plus i18n tests. |
| `vp run fmt`, `fmt:check`, `lint`, `circular` | Vite+ Oxfmt/Oxlint including CSS formatting and static/type source-cycle analysis. | Read-only; `circular` is a focused alias for native source lint. `fmt:fix`, `lint:fix`, `quality:fix` write fixes and require diff review. |
| `vp run quality`, `verify` | Quality runs Oxfmt formatting/import order, then Oxlint with warnings denied and full type checking enabled, the Node-policy project and i18n. Full type checking and native static-cycle analysis each run once through `lint`. Verify adds production `build:ci`. | Verify generates build output and can update licenses; it excludes Vitest coverage and browser E2E. Inspect generated artifacts and affected tests. |

`vp run circular` runs `vp lint src --deny-warnings`; ordinary quality already
runs the same native cycle rule within `lint` and does not repeat the alias.
Oxlint's error-level `import/no-cycle` visits recursive `src/**` TS/TSX,
including root files, deep UI and both independent conversion/WebP Workers.
It retains aliases, type-only and re-export edges, linked-core/external import
traversal (`ignoreTypes: false`, `ignoreExternal: false`) and unbounded depth.
The top-level `worker/` service worker retains its separate TypeScript/build
contract outside the application cycle gate. Node scripts, tests and raw Windows
modules retain their own compiler and runtime checks.

This policy replaces dpdm and deliberately retires global pure/mixed dynamic
import-cycle rejection. Lazy imports and Worker construction keep their existing
behavior tests. Mandatory Knip full/production graph auditing is also retired:
native unused-binding/import checks and TypeScript/build checks remain, but do
not establish that every orphan file, export or dependency is detected. Review
those graphs when their owners change; a separately requested temporary audit
must not recreate a mandatory toolchain. The former entry inventory maps to
`index.html`/app builds, the conversion and WebP Worker builds, service-worker
build, `test`/`test:ci`/Playwright discovery, strict Node script checking and the
Windows profile project. No product source is removed as a consequence of
retiring the graph analyzer.

The license generator validates every declared runtime package's installed
version, license identifier and nonempty license/notice text. When Vite is a
declared development dependency, it also includes the installed Vite package's
license/notice text for browser helpers generated by Vite/Rolldown. Missing or
invalid required input fails the build before replacing `public/LICENSES.md`.
Installed license texts retain their copyright notices.
`scripts/build/wasm-webp-NOTICES.txt` documents native and generated code in
the pinned development comparison package. Review the notices and their source
attribution when updating the oracle. The generated inventory also distinguishes
owned source attribution, development oracles and the Vite browser helper owner.
The product uses the owned VP8 encoder when native Canvas WebP is unavailable.
The crate experiment notes describe the sources and outcomes of earlier comparisons.

### Workflow and subprocess entrypoints

| Surface | Contract; stage and side effects | Verification / status |
| --- | --- | --- |
| `.github/workflows/ci.yaml`, `security.yaml` changed-path jobs | The pinned browser-core `automation/actions/classify-changes` action runs the `converter` profile after Node setup. It loads `scripts/ci/classify-workflow-changes.ts` from the trusted PR/merge-group base or the protected checkout on push, validates the complete output set, and leaves the caller to select every gate on action failure. | `test/unit/config/workflow-routing.test.ts` executes the reviewed action snapshot against real temporary Git repositories and checks caller routing expressions. Verify hosted gates on the candidate SHA. |
| `.github/actions/workflow-decision/` | The CI and security callers pin this action to a reviewed full commit SHA. After runner trust preparation, the action uses the runner's Node 24 runtime and the results and routing metadata supplied through the environment. The shell-only `Security scan summary` job records scan outcomes independently and requires the security decision to succeed. | `test/unit/config/ci-infrastructure.test.ts` binds the caller references and action file digests to the reviewed source, executes the isolated action, and checks the shell reporting and OSV relay. See [decision updates and rollback](docs/osv-workflow.md#workflow-decision-updates-and-rollback). |
| `.github/workflows/security.yaml` pinned tools and OSV | `scripts/ci/pinned-tools.json` owns tool versions and digests. The pinned browser-core `automation/actions/prepare-scanner-pins` supplies the private helper for image outputs and freshness checks. The independently pinned `automation/actions/prepare-osv` supplies the private `consumer` OSV helper. | `test/unit/config/pinned-tools-cli.test.ts`, `test/unit/config/osv-workflow-composition.test.ts`, and provider OSV fixtures. See `docs/osv-workflow.md` for trust order and live-container limits. |
| `.github/dependabot.yaml`, `update-browser-core.yaml` | Dependabot opens npm and GitHub Actions update PRs for maintainer review; repository workflows do not approve or merge dependency updates. `scripts/ci/update-browser-core.ts` verifies remote SHA/impact and owns gitlink PR preparation/publication. Runner shell passes event inputs and bounded output/checkout glue. | `test/unit/config/{dependency-review-policy,browser-core-automation}.test.ts` and `scripts/ci/repository-authority.test.ts`; hosted exact-SHA checks establish privileged results. |
| `.githooks/pre-commit`, `.githooks/pre-push` | Minimal Git-launched Bash guard rejects detached/default-branch commits and direct default-branch pushes before pinned Node setup. | `test/unit/config/git-hooks.test.ts`. Retain as a small pre-runtime Git adapter; revisit if the hook installer guarantees pinned Node for every local Git invocation without loosening the refusal. |
| Test subprocess callers | `test/unit/config/{command-adapters,workflow-routing,git-hooks,node-script-boundaries,playwright-profile}.test.ts`, `scripts/check/run-child.test.ts`, and `scripts/ci/repository-authority.test.ts` exercise CLI, child-process and Git behavior in fixtures. Provider tests own OSV parser/scanner behavior. | Keep callers and NodeNext configs aligned; browser media and production deployments require separate checks. |

CI caches Chromium, Firefox, and WebKit under an exact key containing
the installed Playwright version, runner OS/architecture, and Ubuntu 24.04.
CI installs browser and OS dependencies and runs its E2E suite after
cache restoration. [Issue #324](https://github.com/PiesP/wasm-motion-converter/issues/324)
records the comparison behind this choice; revisit the cache when the runner
image, browser set, Playwright installation contract, or cache behavior changes.

### Windows bundle and retained languages

`validation/windows/profile.json` declares generated `dist`, named generated MP4/WebM fixtures, `output-contract.json`, and the TypeScript helper closure. The controller packs and imports `profile.ts` under its portable Windows Node with native type stripping, then invokes `run({ browser, root, output })` using the installed stable browser. The prepared Windows controller runs `vp run prepare:e2e:fixture` and `vp run build:ci` in a **clean Linux checkout**, then bundles `playwright-core` and portable Node. Guest Node/pnpm/FFmpeg on PATH are not prerequisites.

The opt-in `owned-vp8-product-near-cap` profile runs `prepare:owned-vp8-near-cap` before `build:ci` and packages generated media from the exact `dist-validation/owned-vp8-near-cap.webm` path. `build:ci` delegates once to the native `build:ci:native` task; this media does not enter the ordinary production `dist` output.

The distinct `owned-vp8-product-large-admitted` profile uses the frozen 4032×2457 VP9 source at `dist-validation/owned-vp8-large-admitted.webm` and `prepare:owned-vp8-large-admitted`. It keeps the same two 500ms source scenes and WebP settings. The pinned prior build must fetch its shipped legacy wasm-webp module; the candidate must execute and fetch owned VP8. The original 4096×2457 near-cap fixture and its failed receipt remain a negative admission case: installed Edge reported actual coded frames of 4160×2457, above the existing 10,066,329-pixel guard. The new case must record both actual coded and display frame dimensions within that guard before claiming admitted coverage. The product decoder checks those two dimensions before frame processing; the Rust owned encoder separately pads its visible RGB input to VP8 macroblocks. Encoder padding does not establish decoder coded dimensions, and the observed Edge padding must not be assumed for other decoders. See `validation/windows/inputs/README.md` for selector and source-bound verification.

`vp run check` checks the full validation implementation through `validation/windows/tsconfig.json` without widening the Node-only script project. The Node boundary suite runs `node --check` over every `validation/windows/**/*.ts` module; the E2E output-contract and resource-profile specs cover related behavior. These local checks do not establish desktop, physical codec, GPU or media performance acceptance.

Production metadata and conversion packets use the owned bounded demux core.
See `crates/owned-demux/README.md` for ABI4, source regeneration, packet ranges,
TS reconstruction and logical index snapshots. The32MiB live index/metadata,
64MiB linear capacity and128MiB demux envelopes include growth overlap, source
reads and queued native chunks; source accounting is not measured browser/GPU
peak. A selected input retains at most8MiB of logical index, no codec instance.
Each job uses an independent checked snapshot copy where prospective admission
allows it; otherwise it evicts the cache before copying and parses once.

Patched MediaBunny 1.66.8 remains a development-only metadata/demux oracle in
`test/helpers/mediabunny-oracle.ts`; its patch and notices remain intentional.
Historical scalar/timing/presentation/fragment accounting units in that patch
(16/96/128/304 policy bytes) describe oracle JavaScript objects, not the owned
Rust record layout. Its100,000,000 logical-sample ceiling remains an oracle
work limit; actual owned index expansion is separately byte/work bounded.
Frozen synthetic inputs, normalized packet/configuration traces, independent
FFmpeg decoding and actual compiled snapshot round trips preserve comparison
strength. Focused malformed tests do not replace installed-browser resource,
output, cancellation and same-document recovery acceptance. Neither suite runs
a destructive out-of-memory test.

Workflow shell handles bootstrap, trusted checkout, private file staging and
action invocation. The CI and security decisions use the pinned TypeScript
Action under the runner's Node 24 without checking out candidate code.
The independent security summary prints all seven results even if the Action
cannot start. The OSV compatibility check requires that summary to succeed.
Git invokes the Bash hooks before pinned Node setup.

## Local media diagnosis

For an owned or sanitized conversion input, use the installed FFmpeg/ffprobe and
GNU `timeout` tools on Linux or WSL to inspect the first video stream and one
sample frame. This is an optional investigation outside the application build and
performance measurements. Run from the repository root; substitute an existing
absolute input path and a requested time within that input:

```bash
set -euo pipefail
input='/absolute/path/to/owned-or-sanitized.mp4'
evidence="$(mktemp -d "${TMPDIR:-/tmp}/dropconvert-media.XXXXXXXX")"
git rev-parse HEAD > "$evidence/source.sha"
sha256sum -- "$input" > "$evidence/input.sha256"
stat -c '%s' -- "$input" > "$evidence/input.bytes"
ffprobe -version > "$evidence/ffprobe.version"
ffmpeg -version > "$evidence/ffmpeg.version"
timeout 30s ffprobe -v error -select_streams v:0 \
  -show_entries 'format=format_name,duration,size:stream=index,codec_type,codec_name,width,height,sample_aspect_ratio,display_aspect_ratio,avg_frame_rate,r_frame_rate,color_range,color_space,color_transfer,color_primaries:stream_side_data=rotation' \
  -of json "$input" > "$evidence/source-video.json" 2> "$evidence/probe.stderr"
timeout 30s ffprobe -v error -select_streams v:0 -read_intervals '0%+#100' \
  -show_entries frame=best_effort_timestamp_time,pkt_duration_time -of csv=p=0 \
  "$input" > "$evidence/first-frame-times.csv" 2> "$evidence/times.stderr"
timeout 30s ffmpeg -hide_banner -nostdin -v error -xerror -ss 0.5 \
  -noautorotate -i "$input" -map 0:v:0 \
  -vf "scale=w='min(iw,320)':h='min(ih,320)':force_original_aspect_ratio=decrease" \
  -frames:v 1 -an -sn -n "$evidence/frame-requested-0.5s.png" \
  > "$evidence/frame.stdout" 2> "$evidence/frame.stderr"
sha256sum -- "$evidence/frame-requested-0.5s.png" > "$evidence/frame.sha256"
```

Keep the input unchanged and the private evidence directory outside Git. Record
the exact commands, exit statuses and file sizes with the evidence; `set -e`
stops after an executed failure and retains its stderr. A missing optional tool
is unavailable, while a nonzero exit or timeout is a failed observation. The
frame is at most 320×320 **coded pixels**: `-noautorotate` disables display
rotation, the scale filter may reduce dimensions, and no crop or tone mapping
is applied. The filename records the requested seek time; the exact decoded
source timestamp is unknown unless independently established. The CSV samples
only the first 100 packets, not the full video. Missing color or rotation fields
mean unavailable metadata, not a default value. For side-by-side investigation,
record both source identities, requested times, timestamp mapping, display
transformations, and whether a person reviewed the images. A readable probe or
PNG is diagnostic evidence only; use the [media test contract](./test/README.md#media-fixtures)
for full frame, timing, pixel, loop, and browser playback acceptance.

## Validation

Run the narrowest relevant test while working. Before opening an internal pull request, run:

```bash
vp run verify
vp run test
```

Use `vp run verify:full` for substantive or publication-level changes. Browser
behavior changes also require the relevant Playwright flow. See the
[testing guide](./test/README.md) for profiles and fixtures.

The deploy dogfood JavaScript budget remains 150,000 bytes of positive
`PerformanceResourceTiming.transferSize` for resource URLs ending in `.js` on a
first navigation in a fresh Chromium context with service workers blocked. Its
test attaches per-resource transfer, encoded-body and decoded-body sizes and
fails if timing is empty or every transfer is zero. The [Resource Timing
specification](https://www.w3.org/TR/resource-timing/) defines transfer size
using the encoded body plus a fixed 300-byte header estimate for network loads;
local cache returns zero and validated cache returns 300. Compression changes
the encoded size, and cross-origin timing restrictions can conceal sizes. This
filter excludes other URL suffixes, including `.mjs` and `.wasm`, and resources
loaded only after an interaction; it is not a whole-page network-byte total.

## Production Pages deployment

The production path is the `master` source build in the existing `dropconvert`
Pages project, whose public subdomain is `wasm-motion-converter.pages.dev`.
Git integration, the production/preview controls, build image, install switch,
build cache and Web Analytics injection are provider settings; `wrangler.toml`
owns the Pages name, output directory, compatibility date and declared variables.
Git-integrated Pages consumes the tracked [Wrangler configuration](https://developers.cloudflare.com/pages/functions/wrangler-configuration/)
and runs the source-build command independently of the checkout CLI.

Run `vp run build:cf` to build the app once and package its finalized assets.
If `dist/` is already current, `vp exec cf build` runs only the packaging step.
CI compares the packaged files byte for byte with `dist/` and uploads the
original Pages artifact. The pinned cf CLI reads `cloudflare.config.ts` for the
site name, compatibility date and custom 404 behavior. Its Wrangler bundler
reads `wrangler.config.ts` to package the existing `dist/` under
`.cloudflare/output/`. Keep the name, date and output path aligned with
`wrangler.toml`. The Pages install variables belong only to the source build.
`cf deploy` targets Workers and is outside this Pages delivery workflow.

Keep previews disabled unless a separate change approves their intended layout.
Cloudflare Pages is the only distribution channel for new builds. Merge changes
through the protected `master` branch. Version tags, GitHub Releases, and
updates to the generated `release` branch have been discontinued. Historical
distribution and source-access follow-up is tracked in
[issue #532](https://github.com/PiesP/wasm-motion-converter/issues/532).

The source-build settings are an empty repository root, output `dist`, build
command `node --experimental-strip-types scripts/build/pages-build.ts`, and
`SKIP_DEPENDENCY_INSTALL=1`. The source-build bootstrap validates Node and the Vite+-selected pnpm against
`.node-version` and `package.json`, restores and verifies the core gitlink,
installs the frozen lockfile with build dependencies,
then runs `vp run build`. Its quality, license and postbuild lifecycle stays a
deployment prerequisite. At the end of the build, `build-date.json` records its UTC
completion time to the minute and source commit. The footer shows this value in the
selected language. CI and Pages validate their own timestamp against the source commit.
The deployment manifest and inventoried files remain byte-identical across build times. Read the provider log
for effective tools and core SHA. Declare `SKIP_DEPENDENCY_INSTALL = "1"` in
Wrangler `[vars]` as well as
the project settings: Pages projects using a Wrangler file read its variables
into the build environment before deciding whether to install dependencies.
Confirm the switch and the absence of an automatic install in the provider log.
The tracked `PNPM_VERSION` keeps the Pages provider pre-build selection aligned
with `packageManager`. The bootstrap installs the catalog-pinned Vite+ global CLI
from an immutable installer source with a checked SHA-256 when absent, then verifies
Vite+ selects the exact Node and pnpm pins. Confirm those identities in the provider log.

The exact Node definitions under `scripts/build/node-build-definitions` include
the selected 26.15.1 binary and retain the historical 26.15.0, 26.13.1, 26.13.0, and
26.12.1 definitions.
The 26.15.1 Linux x64 archive digest is from Node's
[signed release checksums](https://nodejs.org/dist/v26.15.1/SHASUMS256.txt.asc).
Keep the project definition path even if a newer upstream node-build catalog
lists 26.15.1: the Pages build image may use a different catalog revision. Declare
`NODE_BUILD_DEFINITIONS` in tracked Wrangler `[vars]`, pointing to
`/opt/buildhome/repo/scripts/build/node-build-definitions`. The clone phase uses
`/opt/buildhome/clone`, but Pages moves that checkout to `/opt/buildhome/repo`
before installing tools. A prior 26.12.1 production deployment confirmed the
tracked Wrangler variable was sufficient with the project-only variable absent;
verify the current provider log shows Node 26.15.1 installed before the build proceeds.
The definition admits only Linux x64, verifies the official binary SHA-256, and
rejects compile mode or tarball overrides; it has no source-build fallback. Keep
the exact manifest and `.node-version` checks. A changed provider clone layout
must fail installation, not select an older runtime. Review this definition and
variable together when changing the Node pin or retiring the incident override.

`PAGES_NODE_QUALIFICATION=1` is an opt-in provider-only diagnostic switch. For an
explicit qualification, temporarily prefix the production build command with
`PAGES_NODE_QUALIFICATION=1`:

```bash
PAGES_NODE_QUALIFICATION=1 node --experimental-strip-types scripts/build/pages-build.ts
```

Restore the exact normal build command after retaining the source-bound receipt;
do not keep a project-only flag for normal builds. Combined with `CF_PAGES=1`,
the switch runs the bounded qualifier before installation, records the Vite+-selected
pnpm executable, its version and binary hash, the Node executable and CA
settings, and checks Node HTTPS plus one direct and one cross-signed incident
sample through https and fetch. The direct sample is DV
G3B and the AAA-cross-signed sample is EV G3B, two of the coordinator's twelve
chains. These TLS samples describe Node, while the package-manager receipt binds the selected
binary identity; they do not measure pnpm's own TLS client. Successful receipts
cover only these two samples. Failed timeout/DNS
receipts remain inconclusive; do not treat them as proof that the client rejected
the chain. Ordinary unit CI and the normal build command do not run live probes.
The helper remains available for future explicit qualification.

Source watch paths remain inclusive: runtime, patches, gitlinks, headers and build inputs must
continue to trigger delivery. No custom-domain rules apply to the Pages-only
hostname; keep its built-in compression and CDN caching.

`postbuild` appends exact immutable rules only for emitted fingerprinted assets,
so a missing asset does not inherit a year-long cache rule. Document, worker
registration script and source metadata revalidate. A top-level `404.html`
prevents missing JavaScript/CSS/WASM URLs becoming successful SPA documents.
Static `_headers` supplies CSP and isolation without a global Pages Function;
check document, redirects, errors, both workers, WASM and offline recovery when
changing it. [RFC 9110 section 15.4.5](https://www.rfc-editor.org/rfc/rfc9110.html#section-15.4.5)
requires a 304 response to include ETag when the corresponding 200 would include
it. Pages and local Wrangler omitted it in the historical observations in
[#289](https://github.com/PiesP/wasm-motion-converter/issues/289) and
[#292](https://github.com/PiesP/wasm-motion-converter/pull/292). The maintained
integration tolerates this provider compatibility exception and reports the
omission as nonconforming to that ETag requirement; it is not a general HTTP
allowance. Checks still require a usable 200 validator, a matching empty 304,
an unmatched 200 with identical bytes and ETag, and the security/cache policy
on every response. A present 304 ETag must match. Revisit this exception when
the provider/runtime changes or consistent compliant observations support
removing it; historical observations alone do not prove current behavior.
Pages Web Analytics injection is disabled at the project: build
processing cannot remove scripts injected later. The application does not ship
inline scripts or load external runtime code. Legacy provider CSP hashes are
retained until their original script is identified and removal is separately
validated; they do not authorize analytics or external script loading.


### Compiled Solid templates

Converter builds run the native DOM template transform immediately after Solid's
JSX transform. It accepts calls through the compiler's standalone template
import only from its top-level variable initializers. Every accepted call
contains static markup and recognized literal flags. Build-time HTML parsing
keeps browser fragment rules for tables, selects, template content and SVG.
The runtime lazily creates one prototype in the browser's inert template
document and clones or imports it using the original Solid factory contract.
Dynamic bindings and delegated events continue to use Solid's own runtime.

Builds fail on new compiler modes, nonliteral inputs, escaping bindings and
unreviewed template elements or attributes. Cover any proposed expansion
against the original browser parser before admitting it. Postbuild scans every
shipped JavaScript file for explicit HTML API uses before recording distribution
hashes. The check covers direct property and method syntax, static computed
keys, literal keys passed to generic setters, static Solid spread directives
for HTML properties and `srcdoc`, and direct document-write destructuring.
It also reports use of the sanitizing `setHTML()` method as a
separate review decision. The scanner does not resolve aliases, computed keys
that require evaluation, or data flow through dynamic setters. Trusted Types
enforcement independently uses the Pages response headers and executable URL
policies.

`deployment-state.json` records source/tree/core identity and hashes of the
postprocessed public distribution. The source SHA distinguishes revisions built
on the same date. The [Production verification workflow](.github/workflows/deployment-verification.yaml)
runs its public verification job after successful CI for a push to this
repository's `master` branch. The job downloads that exact run's build artifact,
waits at most eight source checks for Pages, compares the complete runtime
inventory, and executes the maintained deploy profile. It has read permissions and no production secrets. Superseded
sources fail explicitly as incomplete verification; unavailable expected metadata fails with a
provider pending/failed/skipped diagnostic instead of accepting old production.
The provider deployment ID, terminal result and source still need account
readback when closing a deployment issue.

For an authorized local public check, build the clean expected source and run:

```bash
vp run prepare:e2e:fixture
EXPECTED_SOURCE_SHA="$(git rev-parse HEAD)" vp run verify:deploy
```

Keep `SKIP_WEB_SERVER` unset. The deploy profile uses production controls and
checks runtime failures, asset types, worker/WASM conversion, downloads and the
unchanged cold JS transfer budget. Its output is ignored; preserve it externally
when used as acceptance evidence. Windows profile inputs and the task-owned
old-to-new cache/public scenarios are documented in
[Windows validation](./validation/windows/README.md).

The usual production-verification artifact retains bounded first-GIF and forced
WebP/WASM observations alongside the initial-JS timing. Each successful attempt
keeps browser/cache/Service Worker conditions, source-bound file lengths/hashes,
encoded/decoded/transfer sizes and converted output bytes. Request start times
separate initial requests from requests starting after the pre-upload boundary;
these disjoint groups must not be added to an already cumulative total. Page
Resource Timing does not cover all worker-internal requests. Positive transfer
bytes are observed lower bounds; zero entries may be cached or unavailable,
missing response encodings stay unknown, and runtime memory is not measured.
Compare runs only when source/build inputs and delivery conditions support it.

The service worker installs a byte-verified copy of the current HTML, eager
JavaScript and CSS in its static cache. It caches ordinary lazy assets on use
in a separate dynamic cache limited to 64 asset entries. During the transition
from 7d9e0f1b, recognized old clients can read previously cached predecessor
assets. Each historical codec file also requires its original size and SHA-256.
A foreground message from the current app triggers a client census. Once all
remaining app windows are current, the worker records closure, removes
predecessor-only keys and cached archived documents, and retries incomplete
cleanup on later foreground checks. Controlled requests for retired assets
then fail before reaching the network. The current software encoder loads on
demand.

A clean production build compiles its source SHA into the running app.
The app compares it with validated `/deployment-state.json` from its current
origin, including immutable deployments and local serving. SHAs are opaque
identities: a different build need not have a higher package version, and the
notice does not promise that every new asset is available offline. Development,
dirty and non-Git builds have unknown identity and do not check.

`observeDeploymentUpdates` checks at initial visible/online initialization,
when the tab becomes visible, on an online event while visible, and on BFCache
restoration. Attempts start at least 60 seconds apart with one request in flight
per owner. There is no polling or retry timer, so a continuously foreground tab
does not discover every deployment immediately. Each revalidating same-origin
request is limited to 10 seconds and 64 KiB, rejects redirects, non-200 or
non-JSON responses and invalid/dirty identity metadata. Offline, timeout and
unavailable responses remain unknown; a later eligible event may try again.
Owner cleanup aborts requests and ignores stale completion; BFCache retains
observation on return. Metadata is never used as the running app's first-fetch
baseline or persisted as another tab's identity.

The app offers an explicit reload after a different build, worker update or
failed asset, disables it during operations and while
a downloadable result remains, and asks users to download and clear the result
first. The notice provides an explicit **Clear result** action, disabled during
operations, so clearing a result allows reload without changing the selected
file or conversion settings. Changing the selected file alone retains the
result. A failed-asset warning takes precedence over an ordinary update notice.
Tabs loaded before this detector was deployed cannot acquire it without loading
the new app; they may show their original conversion error and need a
manual browser reload; updates never reload them automatically or delete their
result Blob.

### Conversion input and settings ownership

`src/hooks/conversion-handlers/use-perform-conversion.ts` admits one conversion
intent for the selected file, captures the chosen settings and metadata with
that intent, validates duration, and creates the request passed to
`src/services/conversion-pipeline.ts` or the Worker path. Both routes use the
same serialized decoder fields, duration and framerate. The main-thread demux
receives request-owned metadata instead of reading the UI store when its task
starts. A programmatic request without metadata still extracts it from the
input. Progress and results are accepted only for the current intent.
Cancellation, output buffers and Worker transfer/disposal remain owned by the
conversion handlers and pipeline. The selected file and metadata are reactive
UI state until admission; the admitted file/settings/metadata and run token
belong to that job. See `test/unit/hooks/use-perform-conversion.test.ts`,
`test/unit/services/conversion-pipeline-options.test.ts` and the Worker proxy
tests for these boundaries.

For conversion experiments, use the [route and evidence table](docs/experiments/600-conversion-routes.md)
to distinguish encoder selection, first and repeat results, storage and physical save.

#### Realm buffer pool ownership (#467)

**Decision: retain the current realm-scoped
[`globalBufferPool`](src/services/buffer-pool.ts).** The supported
UI admits one conversion intent at a time through
`use-conversion-runtime-controller.ts`; the GIF conversion proxy creates and
terminates a Worker for one request. Main-thread and GIF Worker pipelines use
separate realm-local pools. `BufferPool` is an ordinary stateful collaborator,
not an inherited implementation base. Injecting an allocation capability now
would add a complete cross-module migration without a supported second
same-realm owner.

| Lifetime and realm | Owner and borrower | Return or retirement authority |
| --- | --- | --- |
| UI conversion intent | The handler owns the admitted file, settings, metadata, cancellation and result publication; the pipeline borrows the request. | The handler ends the intent only after physical pipeline settlement. |
| Main-thread conversion | `runConversionPipeline` owns demux, decoder, encoder, optional WebP Worker pool and the main-realm buffer-pool boundary. | It clears the realm pool at start and after processing, and disposes conversion resources in `finally`; its abort path terminates the WebP Worker pool. |
| Main-realm frame and decoder work | `frame-utils.ts` borrows `acquire`/`release`; `decoder-service.ts` returns skipped or failed pixels and transfers selected CPU pixels to an awaited consumer. It can lend an eligible decoded frame to the retained GIF encoder. | The receiving encoder returns handed-off CPU pixels after use. The decoder closes a borrowed frame after its read settles. `pooled-buffer.ts` returns its borrowed pixels in `finally`. |
| GIF, serial WebP and Canvas WebP encoders | `gif-encoder-service.ts`, `webp-encoder-service.ts` and `offscreen-webp-encoder.ts` borrow and return frame buffers. The retained GIF path can copy an unscaled opaque VideoFrame into the encoder’s reserved WASM input. | The encoder keeps that destination until asynchronous readback settles and uses the existing CPU path when direct input is unavailable. The pipeline clears the realm pool after settlement. |
| Parallel WebP task and Worker pool | `parallel-webp-encoder.ts` hands RGBA pixels to its conversion-scoped `WebpWorkerPool`; the pipeline owns pool disposal. Encoding Workers do not import `globalBufferPool`. | On failed transfer, `worker-pool.ts` returns attached pixels; after successful transfer it calls `releaseTransferred` in the sending realm. The Worker owns transferred pixels until task completion or failure. After admitting the overlap with the compressed backing, retire the completed task's pixel reservation. Keep its slot, result bytes and pressure charge through ordered muxing. The encoder does not dispose the Worker pool. |
| GIF conversion Worker realm | `main-thread-proxy.ts` owns Worker creation, input transfer, timeout, cancellation and termination; `pipeline-worker.ts` borrows its own realm-local pool. | The Worker pipeline clears its realm pool in `finally`; the proxy terminates the Worker. Main-realm clearing cannot settle Worker-realm accounting. |
| Returned output | The GIF Worker and parallel Canvas WebP UI publish immutable `Blob` results. The main-thread GIF fallback, serial Canvas and software VP8 return exact output buffers. Programmatic WebP callers still receive bytes by default. | Output is outside the frame pool. Clearing the pool does not release or invalidate the returned result. |

`BufferPool.clear()` drops retained buckets **and resets active-allocation
accounting**. Zero active bytes after a clear therefore does not prove that a
borrower returned its pixels. [Pool accounting tests](test/unit/services/buffer-pool-memory.test.ts)
check checked-out, returned and transferred accounting;
[decoder tests](test/unit/services/decoder-service.test.ts) use an active sentinel to test failure cleanup before
clearing; [frame-memory tests](test/unit/services/frame-memory.test.ts) check admission and reservation release. The
frame, GIF, WebP, parallel WebP and Worker-pool tests cover their own return,
cancellation and output paths. No explicit duplicate-return identity test was
found for the whole pool chain; `release()` can insert the same buffer into a
bucket twice if called twice. Such a control is a prerequisite for a future
chain migration, not evidence supplied by current tests.

This retain decision preserves current bucket caps, frame/task backpressure,
transfer accounting, return order, cancellation behavior and output ownership.
The exported `runConversionPipeline` and `runWorkerPipeline` have no same-realm
serialization guard; direct concurrent programmatic calls are **not** covered
by the supported UI/proxy lifetime, and one call's `clear()` could reset
another's accounting. Revisit this decision when a second same-realm job is
supported, a new consumer needs independent disposal, or a verified
acquire/release/clear chain crosses owners. Any migration must cover one
complete chain with a borrowed allocation/return capability and owner-only
clear/disposal authority, then verify accounting before teardown,
duplicate-return identity, failure/cancel recovery, unchanged output and
same-source resource observations. The optional `pool` parameter in
`frame-utils.ts` is only a partial seam; injecting it alone would split acquire
and release between owners. A partial migration risks returning pixels to a
different pool, losing transfer accounting, or clearing a live borrower's
accounting; those regression costs outweigh a new contract for current callers.

Analysis cancellation waits for metadata extraction and its owned input cleanup.
The metadata module import and the subsequent decoder support query are not
abortable and own no retained input; cancellation stops waiting for them and
observes late failures without publishing a retired result. An explicit false
support result still blocks conversion while unavailable or failed probes defer
to conversion-time decoder setup.

The WebP pool counts constructed workers as capacity, not proof of module
readiness. Each slot permits one replacement after an idle asynchronous error
for the lifetime of the conversion, then retires; other slots remain usable.
If no capacity remains, queued submissions fail and release their buffers, and
later submissions fail immediately. The pipeline owns pool disposal; a later
conversion creates a fresh pool. Active task errors retain their existing task
failure and replacement behavior.

`src/stores/conversion-settings-store.ts` owns the `conversion-settings`
localStorage record and schema version in
`src/stores/conversion-settings-constants.ts`. Missing storage starts with
defaults. A valid legacy record is migrated and queued for a microtask write;
an invalid JSON record or invalid version is normalized by the ordinary current
schema save. Versions are valid only when they are nonnegative safe integers;
an absent version denotes legacy schema 0. Known fields of a valid future
version remain usable in the current session, but its entire stored record is
preserved, including unknown fields. That tab displays a notice and will not
write conversion settings again until reload. `src/App.tsx` still schedules its
initial debounced save, saves edits, and flushes on unmount. All of these use
the same guarded writer, which re-reads the current record before each write so
an older tab also stops when it observes a newer version. A failed read blocks
writes for the rest of the tab's lifetime because the current record is unknown.
A failed write shows an unsaved notice and a subsequent edit can retry; success
clears that notice. There is no implicit downgrade or reset of a future record.
The read and write are separate localStorage operations, so this is not an
atomic cross-tab compare-and-swap; a write by another document between them can
still race. Conversion settings are only session-local while writes are blocked.

The [Solid effect timing contract](https://docs.solidjs.com/reference/basic-reactivity/create-effect)
explains why an initial effect schedules work after rendering. The
[Web Storage contract](https://html.spec.whatwg.org/multipage/webstorage.html)
does not provide an atomic read-modify-write transaction for this policy.
Version-separated keys would require a migration and rollback reader policy;
this single-record store currently has no such reader. A guarded single-record
writer keeps the existing key and call sites. The historical #427 assessment
found no same-job metadata race and retained the main-thread store read then.
The later composition policy in `.github#39` and conversion ownership work in
#466 replace that read with explicit admitted metadata. This design change does
not revise the #427 race finding or the settings writer's separate ownership.
The existing serialized decoder/config, duration and framerate boundary is
reused across Worker, main-thread and Worker-unavailable fallback paths.

Output advice uses the selected clip and the format limits. The forecast is
approximate. During encoding, four emitted frames spanning at least 250 ms
allow an updated warning based on completed container bytes and display time.
The warning neither rejects the conversion nor changes its settings.
Keeping the existing high/full pressure policy avoids changing
the cadence of newly assessed jobs. The 480p and 720p presets fit inside
854 × 480 and 1280 × 720 boxes in the source orientation without upscaling.
Schema 3 preserves older percentages and protects new presets from older tabs.

A parallel Canvas frame-budget refusal can offer a fresh single-task retry.
It limits both the Worker pool and target concurrency, leaving the decoded
source limits, quality and output ceilings intact. Output byte, frame and
input packet refusals carry distinct codes and do not trigger that recovery.

The proxy permits main-thread fallback for `WorkerUnavailableError`. Timeout,
memory, pipeline and cancellation failures terminate the current job.
`OutputLimitError` distinguishes the output byte and frame ceilings.
`DecoderInputPacketLimitError` identifies the independent input packet ceiling.
The UI recommends settings or clip changes for each ceiling. The owned VP8
host reports load and ABI failures with a retry phase that the UI preserves
when offering another conversion attempt.

Main and Worker conversion-owned memory guards emit `ConversionMemoryLimitError`;
the Worker entry sends its `OUT_OF_MEMORY` code with the diagnostic text. The UI
keeps known producer codes through presentation and uses text classification for
untyped external failures. Worker bootstrap readiness is a validated,
instance-scoped `ready` control event. Request progress, result and error still
require their exact request ID. Worker logs remain diagnostic and cannot grant
readiness or change fallback eligibility; the existing timeout owns a Worker
that never becomes ready.

Browser Mode coverage in
`test/browser/components/settings-persistence.browser.test.tsx` mounts the real
App through its initial effect, debounced edits and unmount flush; the store
tests cover migration, an older tab, invalid records and storage failures.
The production browser profile in `validation/windows/` covers the affected
rendered flow. The existing conversion tests own cancellation, stale result
rejection and output disposal; this storage correction does not change them.

### Long-lived tabs and prior build assets

The Pages source build serves the current generation and does not carry earlier
executable assets into `dist`. The app preserves recoverable in-memory results;
it does not guarantee that an old tab can load an asset it has never used.

| Situation | Support contract |
| --- | --- |
| Fresh navigation | Load the current document and its current asset graph. |
| Old open tab with loaded modules or a valid cached asset | An identified old client can continue using previously loaded modules and eligible cached assets during the transition. Cache storage is bounded. |
| Old open tab first requesting an asset after deployment | If its old URL is unavailable, show the asset failure and retain existing results and recovery actions. An update notice does not establish that old bytes still exist. |
| Offline cache hit, miss or eviction | A valid hit can work. A miss remains unavailable; neither the worker nor a longer HTTP cache lifetime can reconstruct missing bytes. Fully offline conversion is not guaranteed. |
| Expiry, emergency withdrawal or authorized rollback | An absent asset path must remain a genuine, non-immutable 404 at the origin, without substituting current code under an old URL. Withdrawal and rollback need separate review and do not promise to restore old assets. |

The GIF replacement uses a separate transition from the VP8 retirement.
When the service worker activates over the verified 02f1cc21 shell, it records
the app windows already controlled at activation. An old window confirms its
source over the existing retirement message. Those windows and the retired
generation's dedicated worker entries can use cached assets that match the
signed deployment's size and SHA-256. Fresh navigations use the current asset
graph. A cache miss or a skipped predecessor uses the recovery path above.
The worker sweeps replaced assets after it observes the last candidate window
close or change generations. If both predecessor generations used a removed
asset, the exact cached bytes remain eligible while either generation still has
a live owner. Current assets shared across the builds stay
eligible for the ordinary cache policy.

The recovery actions above require the application shell to have loaded. An
entry or static-module failure before it initializes remains outside that
boundary. For a recoverable failure, download any retained result, explicitly
clear it, then choose reload; an active operation must first finish or be safely
cancelled. The app never reloads or discards a result automatically. A failed
asset alone does not prove that a deployment occurred; the update notice uses
validated deployment metadata for that determination.

The measured fixed-recovery A/B comparison used source builds
`63707a7b404c7ef411a8a94ebd24d75536c5bf00` and
`3a40e006b1c6ab7e7beab361d73bc4aecaa8a7bb`. Retaining the earlier
generation's complete asset set in the latter build would add eight files
(708,328 decoded bytes), eight exact asset-header rules and at least 1,278
metadata bytes before recording prior-source provenance. Distribution size
would grow from 1,743,326 to 2,453,578 bytes, about 40.7%. These additions
fit the current file, header and metadata limits; retention is technically
possible. It would also require approved immutable prior-build inputs supplied
identically to CI and the Pages source build, final-byte provenance, collision
rejection, pruning and a withdrawal procedure. The selected policy is explicit
recovery without cross-deployment asset retention. Revisit it if measured need
and an approved delivery contract justify that work. This comparison did not
compose or deploy retained assets.

## Project constraints

- Keep media processing in the browser; do not add server uploads.
- Preserve the COOP/COEP security boundary and `SharedArrayBuffer`
  availability. The current single-threaded encoders do not require either
  cross-origin isolation or `SharedArrayBuffer`.
- Bundle runtime code locally; do not add runtime CDN dependencies.
- Keep progress, cancellation, error, and cleanup behavior explicit.
- Keep essential error, warning, and recovery UI eager: after application
  initialization, its first usable render must not require another network
  request. Keep heavy conversion code lazy. A feature boundary must preserve
  cancellation, diagnostics, existing result downloads, and explicit guarded
  reload outside the failing presentation subtree.

## Code style

- English is canonical for source, comments, documentation, and commit
  messages. The supported translated documentation is limited to the root
  `README.ko.md` and `README.ja.md`, which must keep the same product, privacy,
  support, and warning meaning as `README.md`.
- Keep diffs small and focused; keep loading/progress/error states intact.
- Provide explicit user feedback for long-running actions.

### Formatting and inspection scope

Vite+ runs Oxfmt and Oxlint for maintained JS/TS, configuration, CSS, and HTML files.
Oxfmt keeps two-space indentation, a 100-column target, LF, single quotes,
semicolons, ES5 trailing commas, and import sorting. The `fmt` block in
`vite.config.ts` is the formatting authority. Oxlint rules and browser-source
overrides live in that file too; `lint` denies warnings and enables both
type-aware lint and full type checking. Native Vite+ checking discovers each
file's nearest `tsconfig.json`: browser source, NodeNext scripts/tooling, test
and Browser Mode subcontexts, root Playwright/build configuration, Windows
helpers, and the service worker retain their environment boundaries. Quality
does not repeat the standalone type-only `check`/`typecheck` commands. Vite+
task caching is not enabled.

`tooling/vite/aliases.ts` owns the runtime aliases shared by the build preset
and the separate Vitest configuration. Tests keep their own plugins and defines;
importing the alias map does not load the production source or service-worker lifecycle.
The browser-app preset lazily imports and creates Solid and Tailwind plugins for
Vite execution, keeping metadata-only lint, format, check and task lookup lightweight.

The [workspace catalog](pnpm-workspace.yaml) pins the Vite+ CLI and its managed
Vite package separately. On upgrades, check each caller's declared range
against the bundled Vite version and keep strict peer validation enabled.
Validate fresh resolution as well as frozen install
because a migration lockfile can hide peer metadata conflicts.

The maintained scope covers browser source, Node scripts, tests and helpers,
Vite tooling, raw Windows validation modules, root TypeScript/JSON/HTML
configuration, the service worker, 404 page, and bundled dependency metadata.
The shared `packages/core` checkout,
dependencies, generated distributions and reports, lockfiles, media, binary
snapshots, patches, and generated Windows inputs/prior distributions/public
targets are excluded. Vite+ is the sole routine formatter/linter. Oxfmt formats
`src/index.css`; Tailwind/Vite compiles it. The residual Biome gate is retired
under the [common migration policy](https://github.com/PiesP/.github/issues/29).
Its former responsibilities have these dispositions; native alternatives are
purpose-level checks, not claims of identical diagnostics:

| Former Biome responsibility | Maintained policy |
| --- | --- |
| `useConst` | Native `eslint/prefer-const` (error). |
| `useExponentiationOperator` | Native `eslint/prefer-exponentiation-operator` (error). |
| `noSelfCompare` | Native `eslint/no-self-compare` (warning, denied by lint). |
| `useIterableCallbackReturn` | Native `eslint/array-callback-return` (error). |
| `noUselessTernary` | Native `eslint/no-unneeded-ternary` (error). |
| `noUselessSwitchCase` | Native `unicorn/no-useless-switch-case` (error). |
| `noUselessLoneBlockStatements` | Native `eslint/no-lone-blocks` (error). |
| `noSvgWithoutTitle`, `useSemanticElements` | Retired static restrictions; retain native JSX interaction/ARIA checks, meaningful rendered labels, keyboard and accessibility assertions. SVG-title and semantic-element diagnostic parity is not claimed. |
| `noUnusedTemplateLiteral` | Retired; no-substitution template literals are allowed. Unnecessary interpolations are a different question. |
| `noImplicitAnyLet` | Retired; strict TypeScript still permits evolving-any locals and is not an equivalent restriction. Explicit-any and unused-binding lint remain. |
| `useExhaustiveDependencies` (already off in product source) | Retired React-hook analysis; preserve Solid ownership and lifecycle assertions. |
| Recommended CSS lint | Retired; retain Oxfmt, Tailwind/Vite compilation and actual UI checks, without a separate CSS linter. |

Use `fmt:fix`, `lint:fix`, or `quality:fix` for repairs and review their diffs
before committing.

### Modules and TypeScript contracts

- In browser `src/**`, use alias-based leaf imports across folders. Same-folder
  relative imports and package subpaths are allowed. Oxlint's
  `no-restricted-imports` rejects parent-relative imports, `src/` and `/src/`
  absolute module paths, and child-folder relative imports. This covers static
  imports, type imports, applicable re-exports, and literal dynamic imports.
  Keep dynamic fallback, development-only, and lazy component loads dynamic.
- Do not add barrel imports. Whether an alias names a leaf or an intentional
  public compatibility export is a review responsibility: the restriction rule
  matches specifiers, not the resolved module graph. Computed module specifiers
  and CommonJS `require()` also require review: the locked rule does not diagnose
  these controls. `new URL('./worker.ts', import.meta.url)` and asset URLs
  are resource contracts, outside module-import restrictions.
- Node-executed scripts retain relative imports with explicit runtime file
  extensions, NodeNext resolution, and type-stripping-compatible syntax.
  The small Git-hook Bash adapters keep their documented execution exception.
  Browser aliases do not apply to these entrypoints.
- Prefer named exports for ordinary functions and types. Preserve component
  defaults required by lazy loading. Use PascalCase component names and
  kebab-case ordinary module filenames for new/touched code; avoid mass renames.
- Keep strict TypeScript, including `noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes`, and `verbatimModuleSyntax`. Prefer named domain
  contracts at module boundaries, local inference inside implementations, and
  `satisfies` at object construction. Avoid assertion chains between compatible
  types; legitimate `as const`, `Parameters`, `ReturnType`, and documented
  platform adapters remain useful.
- Model absent optional properties, explicit `undefined`, and `null` according
  to their contract. Do not mechanically remove `| undefined` from optional
  properties under `exactOptionalPropertyTypes`.

### Reactivity, ownership, and diagnostics

- Keep Solid props reactive through property access, accessors, or `splitProps`.
  Separate derived values from effects and owner-scoped cleanup. The React
  dependency-array rule `useExhaustiveDependencies` is disabled for Solid
  source; it does not verify Solid reactivity.
- Prefer immutable request/configuration boundaries. Owned mutable buffers,
  queues, counters, loops, and resource-holding classes are appropriate in media
  hot paths. Do not add copies merely to satisfy a style preference.
- Intentionally unawaited work needs an explicit rejection and cleanup owner;
  `void promise` alone does not handle rejection. Preserve meaningful awaits,
  microtasks, ordering, and backpressure boundaries.
- Use unit-bearing names for new time/size values. English comments should
  explain ownership, units, ordering, or platform constraints. Preserve
  serialized protocol names unless making an explicit compatibility change.
- Fix applicable diagnostics without weakening correctness, accessibility,
  explicit-any, unused-import, or accumulation-spread checks. Solid components
  do not use React's lint plugin. TypeScript's strict projects catch implicit
  `any` contracts but permits evolving-any locals; Oxlint checks explicit `any`.
  The table above records deliberately retired restrictions. The drag-and-drop
  group retains its file, cancellation and progress behavior; fieldset disabled
  semantics would change that behavior. Oxlint keeps `no-control-regex` disabled
  for the existing literal-regex policy. Retain narrowly
  explained exceptions for literal GitHub Actions assertions, inert native
  mocks, asynchronous receiver capture, and cleanup failures raised only when
  there is no primary failure. Do not apply unsafe automatic fixes, broad
  suppressions, automatic async rewrites, or new global warning policies.

The installed Vite+ boundary tests exercise actual warning failure and browser
import restrictions. Relevant references are [Oxlint import restrictions](https://oxc.rs/docs/guide/usage/linter/rules/eslint/no-restricted-imports),
[Oxfmt import sorting](https://oxc.rs/docs/guide/usage/formatter/sorting),
[Node TypeScript execution](https://nodejs.org/api/typescript.html), and
[Solid props](https://docs.solidjs.com/concepts/components/props).

## Dependency update policy

- Prefer current stable libraries and tools; this project intentionally adopts
  modern platform and ecosystem capabilities quickly.
- pnpm and Dependabot enforce a 24-hour cooling window for newly published
  packages. Do not bypass it for routine updates.
- Dependabot creates grouped npm and GitHub Action updates on the configured
  schedule. Every dependency update requires explicit maintainer review,
  including patch/minor, major and security updates; no auto-eligible category
  remains. An open security alert prioritizes review and never authorizes it.
- `package.json`, `pnpm-workspace.yaml`, and pinned workflow digests are the
  authoritative versions. Run `vp run verify:full` after substantive upgrades.

Vite+ owns the Vite, Vitest, coverage, and core-tool versions. Dependabot keeps
`vite-plus` update PRs visible while omitting ordinary component-version PRs for
`vite`, `vitest`, `@vitest/*`, and `@voidzero-dev/vite-plus-core`. Security updates
and alerts remain visible. For a Vite+ update, select an exact stable release
published at least 24 hours earlier and set `VERSION` to that release. Review
the managed Vite alias, Vitest and coverage catalog entries, and existing
targeted overrides against the bundled versions first. Perform a fresh
strict dependency resolution and audit the full graph before running the pinned
migrator, whose automatic install may rewrite the lockfile and workspace policy.
Follow the [project upgrade guide](https://viteplus.dev/guide/upgrade-project): run
`vp dlx --package="vite-plus@$VERSION" vp help migrate`, then
`vp dlx --package="vite-plus@$VERSION" vp migrate --no-interactive --no-agent --no-editor --no-hooks`.
Review and discard generated policy exceptions, restore the strict controls,
then repeat fresh resolution and confirm a frozen install and `vp run verify:full`
before merging.
Upgrading a global `vp` installation does not update this project's package graph.

Review the exact dependency/Action diff and its upstream source, release notes,
security advisory and changed executable/install behavior. Verify the selected
version or immutable Action SHA, frozen-lock installation and applicable CI at
the current PR head, then use the ordinary protected merge path. Re-review if
that head changes; never bypass protection or cooling/trust controls. Security
updates follow the same admission boundary with higher review priority.
Dependabot opens the update PR and requests PiesP's review; the ordinary CI and
security checks run on that PR before its protected merge.

The browser-core updater computes impact and previews publication in a read-only
job. A separate writer checks out trusted current source, installs no project
dependencies, reprepares the update and requires the classified base/target to
match before publishing only the gitlink PR. Its pinned runtime setup and
publication code still require maintainer trust. Manual review, pins, checksums
and attestations do not prove that an upstream compiler, Action or resulting
build is free of malicious code.

## License

Maintainer-controlled changes remain subject to the
[project license](./LICENSE).

Duplication is reviewed in context. Consolidate code only when responsibility, lifecycle, and reasons for change are compatible.

### Trusted Types deployment qualification

The production CSP admits the named conversion, encoder and service worker
policies. Preview enforces the same Trusted Types directives. Pages keeps the
two reviewed legacy inline-script hashes for older documents; local preview
serves the current external module. Development HMR uses its existing policy.

Before authorizing a Pages rollout, stage the exact candidate and the last
verified production deployment, including their manifests, headers and service
workers. Exercise Report-Only on the candidate first, then the actual enforcing
headers, with saved GIF/WebP output in fresh and retained documents. Verify
offline conversion after the origin is unavailable, interrupted updates,
activation and the transition back to the previous verified generation. Keep
the original asset URLs and digests for the entire transition.

Merging to master starts deployment. Record the authorized source and previous
Pages deployment ID before merging. Keep the staged hashes with the pre-merge
qualification record.

[Production verification](./.github/workflows/deployment-verification.yaml)
uses `build-<SHA>` from the successful CI run triggered by the push of the
landed commit to `master`. The workflow checks out that same commit and passes
its SHA as `EXPECTED_SOURCE_SHA` to `vp run verify:deploy`. The verifier uses
the artifact's `deployment-state.json` and file hashes to check the served
manifest and assets, including the service worker and both Worker bundles. It
also checks the production response headers. Preserve this result with the
landed SHA and Pages deployment ID. A failed startup, policy refusal for an
intended resource or failed saved-output oracle holds promotion.
A separately authorized rollback restores the verified previous Pages deployment;
repeat the identity, cache handoff and physical-download checks after rollback.
