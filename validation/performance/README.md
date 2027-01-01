# Hosted GIF and VP8 comparison

Run **Actions → Codec performance → Run workflow** on a reviewed ref. Supply the
full SHA of a baseline and optionally a candidate (defaults to the ref). Both
commits must be ancestors of the checkout, including the checkout itself. The
initial comparison uses 4846f433e64ab7ffc24efda6f7943c9a1018f00b before the
codec changes and 3bbb07394c28c44d14a21f6e172b4dd92685ea59 after them.
A same-repository PR changing this harness also exercises it. It has no deploy
step or write permissions and is advisory. Run a **new workflow** for a
replication. Do not mix artifacts across attempts.

## Inputs

- [Big Buck Bunny trailer](https://media.w3.org/2010/05/bunny/trailer.mp4),
  (c) 2008 Blender Foundation / www.bigbuckbunny.org,
  [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/).
  [Original credits](https://peach.blender.org/about/). The pinned file is
  excerpted from 10 seconds, muted, scaled and transcoded.
- FFmpeg testsrc2. Both inputs are normalized to 15 VP9 frames at 384×216
  and 10 fps. One job generates both clips once per run. Production runs,
  original user videos, private URLs and arbitrary input paths are outside
  the workflow's input contract. Only the generated WebM clips and credits (7 days)
  and numeric/hash reports (14 days) are uploaded.

To generate the fixtures locally, use the project's pinned Node.js runtime with
curl and FFmpeg on PATH. Pass a new directory whose parent exists.

```sh
node --experimental-strip-types validation/performance/fixtures.ts /path/to/new/clips
```

## Scope

Two independent Ubuntu 24.04 x64 jobs each compare both commits on one VM.
Only the two checked-in WASM files are read from the selected commits. Use
compatible GIF ABI3 and VP8 ABI2 revisions with identical output contracts.
The application, runner code and settings come from the workflow checkout.
This deliberately isolates engine changes from unrelated UI and pipeline
changes. Matching binaries are reported as identical only after both controls
pass. Failed calibration takes precedence even for identical binaries.

- Engine measures a fresh Node instance through all 15 decoded RGBA frames,
  including input and output copies. GIF covers preparation, quantization,
  retained mapping, promotion and LZW. VP8 uses the bounded ABI2 driver at
  quality 60. Compilation, FFmpeg decoding and hashing are outside the clock.
- Browser measures a trusted Convert click through publication of the matching
  visible download in a fresh Playwright Chromium context per sample. The
  production application runs on loopback. Routing substitutes the selected
  WASM bytes for the matching asset. VP8 deliberately disables Canvas WebP
  export to exercise the software path. Smart skipping is off, scale is 1,
  quality is medium for GIF and low for WebP. Native download and parsing
  follow the timer. Instrumented warmups require execution evidence for both
  arms. Worker evidence is matched to a completed conversion request. GIF
  reports linear memory capacity from the retained path or completed pooled
  encoding. Software VP8 reports encoded frames, ABI2 steps and peak linear
  memory capacity. For a page-owned encoder pool, the probe observes
  successful frame replies from its workers after the conversion click.
  For serial VP8 on the page, it observes ABI2 begin and step calls directly. Capacity measures WASM linear memory. It
  excludes other browser and GPU memory.

## Reading the summary

Each case warms up once per arm, then rotates A/A, A/B and A/delayed-A
in seven paired blocks. The second VM starts in the opposite order. There
are no timing retries, dropped samples or cross-machine absolute comparisons.
The delay adds 300 ms before engine return or inside the browser's WASM
response. This checks the timing boundary for a large known perturbation.
It does not establish sensitivity to arbitrary small changes.

The raw evidence keeps the original millisecond samples. After validation,
the analyzer rounds each elapsed time and measured delay to the nearest
nanosecond before subtraction. It computes the median, MAD and decision bounds
in that unit and converts the results to milliseconds for reporting. A tie at
the required gain or loss threshold is inconclusive.

For paired differences d = A − B, report median(d) and the median absolute
deviation (MAD). The A/A noise screen is |median(d)| + 2 MAD. It must be
at most max(15 ms, 15% of A). The delay must be detectable after subtracting
2 MAD and within 75 ms of the measured injection. These are screening rules,
not statistical confidence intervals. A direction must exceed both the
A/A screen and 5% of A after allowing 2 MAD, on both runners. Otherwise
the result is inconclusive, not reproduced or uncalibrated. P95 is reported
as the nearest rank in the raw JSON. With only seven observations it is
the maximum, so it is not used for decisions.

A green job means the comparison ran with matched identities and outputs. Read each
row before drawing a performance conclusion. Only compare runs with the
same binaries, input and decoded hashes, settings, tool versions and host
application. The public clips do not qualify owner media or native platforms.
