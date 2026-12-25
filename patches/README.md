# Maintained dependency patches

## MediaBunny source for earlier releases

The v0.2.3 through v0.2.5 browser builds shipped patched MediaBunny under MPL-2.0.
Each published package includes its TypeScript source and license. The linked
patch supplies the project changes for that release. See the
[historical recipient index](https://wasm-motion-converter.pages.dev/notices/historical-gif/)
for supplemental notices and other builds.

| Application release | Original MediaBunny package | Project modifications at release | Distributed notices |
| --- | --- | --- | --- |
| v0.2.3 | [1.59.1 package](https://registry.npmjs.org/mediabunny/-/mediabunny-1.59.1.tgz) | [1.59.1 patch](https://raw.githubusercontent.com/PiesP/wasm-motion-converter/7de3449ea709e55168d7585dc97cd73de9357f59/patches/mediabunny@1.59.1.patch) | [v0.2.3 original notice](../public/notices/historical-gif/original/f9a12fea3060d940fd7513aac0f4e9ffda3a4c10fda951e35c06b269c6a14895.md) |
| v0.2.4 | [1.62.1 package](https://registry.npmjs.org/mediabunny/-/mediabunny-1.62.1.tgz) | [1.62.1 patch](https://raw.githubusercontent.com/PiesP/wasm-motion-converter/6de815e39678a07acf596824006fa5f41ed6329e/patches/mediabunny@1.62.1.patch) | [v0.2.4 notices](https://github.com/PiesP/wasm-motion-converter/blob/6de815e39678a07acf596824006fa5f41ed6329e/public/LICENSES.md) |
| v0.2.5 | [1.65.2 package](https://registry.npmjs.org/mediabunny/-/mediabunny-1.65.2.tgz) | [1.65.2 patch](https://raw.githubusercontent.com/PiesP/wasm-motion-converter/90b5e592755d5885b5ad67da19175f4fc017a10f/patches/mediabunny@1.65.2.patch) | [v0.2.5 notices](https://github.com/PiesP/wasm-motion-converter/blob/90b5e592755d5885b5ad67da19175f4fc017a10f/public/LICENSES.md) |

The v0.2.4 notices link to `patches/mediabunny@1.62.1.patch` on `master`.
The file at that location preserves the original release bytes. The [v0.2.4
lockfile](https://github.com/PiesP/wasm-motion-converter/blob/6de815e39678a07acf596824006fa5f41ed6329e/pnpm-lock.yaml#L186)
records patch SHA-256 `aaf7804347af70680e2e7ae3cdecd87ae79df5c776fe7cdc0e01dd68b77ad638`.
To assemble the v0.2.4 source, extract the 1.62.1 package and run
`git apply /path/to/mediabunny@1.62.1.patch` inside its `package/` directory.
For v0.2.5, the [release checkout](https://github.com/PiesP/wasm-motion-converter/tree/90b5e592755d5885b5ad67da19175f4fc017a10f)
selects the 1.65.2 patch through its frozen pnpm installation.

## MediaBunny memory limits

The active development oracle uses [MediaBunny 1.66.8](https://github.com/Vanilagy/mediabunny/releases/tag/v1.66.8)
with `mediabunny@1.66.8.patch`. Matroska now indexes frames within each lace
and stitches processed frames back together. The patch bounds both packet
payloads and the bytes retained for that assembly, including side data and
codec headers. The 41 source-locked inputs produced identical oracle records
with the patched 1.66.5 and 1.66.8 packages.


`mediabunny@1.66.2.patch` applies to the exact published 1.66.2 package. The
development-only oracle sets finite limits in `test/helpers/mediabunny-oracle.ts`.
The patch enforces them in the oracle's imported ESM modules and includes
changes for the shipped TypeScript source. Production metadata and demux use the
owned Rust/WASM core; MediaBunny and this patch remain development references.
The patch bounds contiguous reads, encoded packets, retained parser
buffers, nested HLS inputs, and packet-sink prefetch. MP4 parsing also enforces
cumulative metadata and logical-sample budgets before expanding tables or
fragments. FLAC, Ogg, Matroska, and MPEG-TS apply the same input budgets to their
retained data. The Reader and Matroska declarations match their patched source.

The development oracle does not use Matroska tags or attachments. Its inputs opt into skipping these
descriptive elements before reading their payloads, including leading metadata
and tags reached through seek entries in later segments. The shared element
traversal also skips descriptive IDs before decoding or retaining them, even in
malformed nested contexts or while parsing a cluster without a current segment.
Structural track, codec, timing, and cue elements remain parsed. Inputs without
the opt-in retain MediaBunny's original metadata behavior. The installed-parser
test sets its 256-byte Reader limit before format detection and checks reads at
and beyond that boundary; changing the Input field afterward would not update
the Reader.

The 1.66.2 port preserves upstream iterative fragment/cluster lookup and skips
position-cache entries without a key frame during key-packet searches. It also
retains the 1.63.0 reference-PES header fix. The 1.66.2 MPEG-TS reader consumes
PES payloads incrementally from transport packets, so the old full first-section
reread is obsolete. Its scratch growth, copied packets, and reordered packet
buffers remain subject to the local byte budgets. The local MP4 sample and
metadata budgets, both encryption auxiliary-info reservations, Matroska
descriptive skip and final packet/side-data check, nested HLS budgets, and
finite-budget packet-sink on-demand mode also remain in the imported ESM
modules. The patch includes TypeScript source and declarations. MP4
fragment-position cache entries retain
their 96-byte metadata reservation. Matroska cluster-position cache entries and
cluster summaries now share a finite lookup-cache allowance based on the input's
buffered-packet budget; conservative estimates reserve 96 bytes per position,
128 bytes per summary, and 64 bytes per summarized track before insertion.
The installed-parser tests in
`test/unit/utils/mediabunny-memory-limits.test.ts` and
`test/unit/utils/mediabunny-mp4-metadata-limits.test.ts` exercise bounded
rejection and valid media with the actual patched package.
`test/unit/utils/mediabunny-matroska-metadata.test.ts` covers the Matroska skip
policy and the dependency's unchanged default metadata behavior.
`test/unit/utils/mediabunny-packet-lookup.test.ts` covers cold and warm key-packet
lookup in cue-less WebM clusters and no-index MP4 fragments, plus a finite
Matroska lookup-cache rejection.

The port was checked against the published [1.66.2 npm tarball](https://registry.npmjs.org/mediabunny/-/mediabunny-1.66.2.tgz)
(`sha512-NTzRrBhAyRVi8qpJ9AH6XPyxiDVkfugxYY+gu3Z5zi+Nw2R/7nTAnXJEt2Ucy8wTIve1/UYGnCFf50x2LpvMDQ==`,
SHA-256 `0a1a1011496a7527175bb7ada56ecc4371244f6a00f082d77fd3e668230eb01e`),
the [1.65.2...1.66.2 source delta](https://github.com/Vanilagy/mediabunny/compare/v1.65.2...v1.66.2),
and [1.66.2 release notes](https://github.com/Vanilagy/mediabunny/releases/tag/v1.66.2).
The 1.65.1 retention decision in issue #453 remains historical evidence for
that version. Later key-packet lookup changes apply to the comparator's seek
results.
The 1.63.0 reference-PES change is upstream; the local limits above are still
required. The two MP4 auxiliary-info call sites retain their reservation
callback, and the Matroska final packet check follows codec-delay handling.
The 1.66.2 asynchronous MP4 fragment reader reserves its summary and position
cache before insertion and releases its transient budget on both success and
failure. The patched TypeScript source includes a second accounting reset after
auxiliary-data handling. The comparator executes the ESM files, where the reset
runs after synchronous fragment parsing. Rebuilding from the patched TypeScript
source and encrypted-fragment parity are outside this comparison.

The historical `test/fixtures/owned-demux/oracle.json` records the
1.65.2 comparator and the digest of `mediabunny@1.65.2.patch`.
The 1.66.2 comparison of the same 41 inputs found 17 packet durations rounded
from 166666 to 167000 microseconds in seven Matroska/WebM fixtures. Their
average packet rates and bitrates reflect the new final packet end times.
The `hevc-hvc1.mp4` decoder configuration now uses the container's `hvc1`
prefix for its codec string. Packet timestamps, types, sizes, data hashes,
verified-key seeks, and same-tool FFmpeg decoded-frame hashes matched.

For a new capture, run `scripts/test/freeze-demux-oracle.ts` with Git, FFmpeg,
and the repository's frozen pnpm installation. It checks the imported version,
selected patch bytes, and installed lock before reading inputs. New captures
record the lockfile SHA-256 alongside the version and patch SHA-256. To
reproduce a historical capture, use its recorded source revision and tools.

For a later MediaBunny update, review the complete published package delta and
port the patch to its runtime modules, source, and declarations. Update the exact
`package.json` version, `pnpm-workspace.yaml` selector, patch filename,
`pnpm-lock.yaml`, and generated `public/LICENSES.md` together. Run a clean
frozen install and the installed-parser tests before the full verification gate.
pnpm's unused-patch error is a guard
against shipping an unreviewed package. To roll back this update, restore those
five artifacts and this patch mapping together from the previous revision, then
use a frozen install.

## wasm-webp strict-CSP patch

`wasm-webp@0.1.0.patch` changes the ESM glue used by the development-only VP8 comparison encoder. Its
Emscripten bindings otherwise construct JavaScript functions from strings during
initialization, which the application's CSP rejects. The WebAssembly binary and
package version are unchanged.

The patch uses closures for bound calls and JavaScript method calls, with separate
argument storage for each invocation and the existing wire-type/destructor
contracts. Global lookup uses `globalThis`. Neither the application nor its
deployment headers permit JavaScript `unsafe-eval`.

This follows the static binding approach described by Emscripten's
[`DYNAMIC_EXECUTION=0` guidance](https://emscripten.org/docs/tools_reference/settings_reference.html#dynamic-execution).
The patch applies only to the imported ESM build; the unused CommonJS build is
unchanged. Remove it when an upstream release supplies compatible static glue,
after the same checks pass.

`test/unit/config/csp-policy.test.ts` initializes the real WASM module under
Node's `--disallow-code-generation-from-strings`, round-trips distinct RGB frames,
and checks repeated use and argument validation. The browser output-contract
suite forces the owned VP8 fallback under the application's actual CSP and decodes
the resulting animation to verify geometry, color order, and timing. pnpm binds
the exact patch hash in the lockfile and rejects an unapplied patch.

### Historical initialization behavior

The archived 7d9e0f1b application retained a rejected wasm-webp initialization
for the document lifetime and offered an explicit reload under its busy-work
and result protections. The pinned Emscripten factory keeps per-invocation
memory, binding registries and a dependency watcher. A failed streaming fetch
can reject `Module.ready` while that watcher still retains the partially
initialized instance. The factory provides no partial-runtime disposal API.

The current application loads the owned VP8 module. After an initialization
failure the user can retry in the same document. Installed-browser validation
checks failed fetch, invalid module, cancellation, physical settlement and
recovery. Older wasm-webp observations remain bound to the archived builds.

## Playwright and native tab visibility

The Windows service-worker migration profile attaches to an owned installed
browser with `connectOverCDP({ noDefaults: true })`. It needs real tab
visibility changes to exercise the foreground retirement check.
[Playwright #44101](https://github.com/microsoft/playwright/pull/44101)
keeps focus emulation enabled so background pages can render and receive
clicks. With Playwright 1.66.0 both tabs stayed visible during the switch.

The development-only `playwright-core@1.66.1` patch restores the earlier
focus guard for the existing default context when `noDefaults` is set. This
applies to any such connection using the patched package. Ordinary launches
and newly created contexts retain Playwright's default behavior.

On a driver update, test the unpatched version first. Remove this patch
when a supported connection can preserve real visibility. Verify reciprocal
hidden and visible events in the same window, then run the [installed
migration profile](../validation/windows/inputs/README.md#owned-vp8-final-removal-verification)
through closure of the last old tab, cache retirement and restart.
