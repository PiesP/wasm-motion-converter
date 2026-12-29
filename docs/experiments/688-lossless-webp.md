# Animated WebP lossless feasibility

Keep the production lossless option disabled. The experimental encoder proves that a fixed-size Rust/Wasm still encoder can supply pixel-exact VP8L frames to the current animation writer. Its output reaches the existing WebP byte ceiling before it completes the one-second 720p60 noise fixture. A native libwebp comparison characterizes the tradeoff and provides no qualified browser runtime. [Issue #688](https://github.com/PiesP/wasm-motion-converter/issues/688)

## Scope and gates

Run on Debian x64 under WSL2 with Node 26.15.1, pinning all timed processes to one logical CPU. The muxer starts from `501d20faf12bedd25e85970fca2bd2a1463237d8`. The isolated copy changes the VP8L header check, frame FourCC, and full-canvas overwrite flag. It retains the existing timing, ownership, duplicate coalescing, output ceilings and Blob finalization. The experiment exercises prepared RGB through the muxer and the saved animation. Browser decode, transforms, export, integration and deployed behavior remain unverified.

The candidate uses fixed prefix tables and a previous-pixel run shortcut. Rust 1.99.1 builds it directly without Cargo dependencies. Two final builds produced an identical 4,893-byte module. The module has a fixed 6,750,208-byte linear memory including input, output and stack. It imports nothing. The baseline uses Debian libwebp 1.5.0-0.1, single-threaded opaque RGB with quality 75, `lossless=1`, `near_lossless=100` and `exact=1`. Methods 0 and 4 are separate columns in the assay. One native child invocation per frame adds startup and IPC overhead. Use its times as observations of this harness.

Before timing, set a 30s cold threshold, a 15s median warm threshold, a 100ms frame-step threshold as a cooperative Stop proxy and a 128 KiB asset limit. Use the existing 96 MiB output ceiling, reserving another 96 MiB output allocation for finalization, and 192 MiB for incremental frame and codec memory. The standalone Node peak RSS threshold is 384 MiB. Node RSS and fixed Wasm memory measure the standalone implementation. Native reference RSS in this table covers the Node process, and browser memory and Worker Stop remain admission gates.

The 640×360, one-second prepared RGB cohort covers synthetic text, line art, gradients, noise, and the first 60 frames of the Xiph FourPeople test clip. A 1280×720 noise cohort exercises the byte ceiling. Each encoder consumes the same RGB bytes and absolute microsecond schedule for each case. The 30fps case takes every other frame of the 60fps input. Historical #285 reported a natural-footage timeout under the 30s cold budget for libwebp 1.6.0 animation encoding and 2 B and 0 B from `minimize_size` on its bounded inputs at over twice the time. The #285 natural input was unavailable in this trial. FourPeople is a new workload with a separate identity. [Xiph test media](https://media.xiph.org/video/derf/) · [#285 result](https://github.com/PiesP/wasm-motion-converter/issues/285#issuecomment-6107014310)

## Results

Each timing case uses a fresh Node process for the first run and the same process for three subsequent runs. Timings cover prepared-frame reads, synchronous encode, muxing and finalization, plus Wasm instantiation in the first run. Fixture preparation, Node startup, hashing, writing the result, and independent verification sit outside the timer. Columns are cold seconds, median warm seconds, longest frame step in milliseconds, peak Node RSS in MiB, and animation bytes.

| Fixture | FPS | Rust/Wasm | libwebp method 0 | libwebp method 4 |
| --- | ---: | --- | --- | --- |
| Screen text | 30 | 0.032 / 0.016 / 5.7 / 88.0 / 453130 | 0.325 / 0.321 / 13.0 / 92.6 / 1179794 | 0.678 / 0.738 / 30.9 / 85.6 / 129080 |
| Screen text | 60 | 0.048 / 0.032 / 6.9 / 91.1 / 903738 | 0.813 / 0.811 / 15.7 / 104.9 / 2357862 | 1.372 / 1.669 / 39.2 / 86.6 / 256852 |
| Line art | 30 | 0.038 / 0.021 / 5.6 / 97.4 / 1808644 | 0.170 / 0.151 / 7.7 / 84.7 / 47740 | 0.279 / 0.265 / 11.0 / 85.2 / 34856 |
| Line art | 60 | 0.064 / 0.044 / 5.7 / 109.4 / 3617010 | 0.303 / 0.378 / 9.3 / 83.6 / 95536 | 0.681 / 0.721 / 18.0 / 84.1 / 69762 |
| Gradients | 30 | 0.106 / 0.069 / 8.8 / 173.1 / 13014584 | 0.253 / 0.235 / 10.6 / 84.1 / 50150 | 1.734 / 1.766 / 70.9 / 84.6 / 47748 |
| Gradients | 60 | 0.210 / 0.133 / 9.9 / 234.4 / 26029124 | 0.480 / 0.501 / 12.9 / 83.9 / 100136 | 3.075 / 3.489 / 77.8 / 84.8 / 95426 |
| Natural footage | 30 | 0.131 / 0.093 / 10.4 / 190.0 / 15653498 | 0.909 / 0.898 / 33.1 / 128.7 / 6466070 | 4.601 / 4.441 / 188.4 / 123.7 / 6043246 |
| Natural footage | 60 | 0.248 / 0.233 / 12.9 / 257.6 / 31164052 | 1.910 / 2.074 / 48.3 / 184.1 / 12933598 | 8.619 / 8.758 / 176.2 / 174.4 / 12080526 |
| Noise | 30 | 0.151 / 0.110 / 9.6 / 222.1 / 20412918 | 1.181 / 1.130 / 60.3 / 127.5 / 5500840 | 1.834 / 1.916 / 78.6 / 126.7 / 5442158 |
| Noise | 60 | 0.338 / 0.219 / 12.9 / 295.0 / 40824118 | 2.184 / 2.418 / 55.9 / 154.7 / 11002272 | 3.294 / 3.770 / 85.9 / 154.0 / 10884148 |
| HD noise | 30 | 0.577 / 0.475 / 27.7 / 481.1 / 81623480 | 8.810 / 8.783 / 364.1 / 224.3 / 22127072 | 10.488 / 10.240 / 587.1 / 213.6 / 21766668 |
| HD noise | 60 | 96 MiB cap at frame 36 | 17.786 / 18.051 / 560.3 / 303.3 / 44254436 | 24.787 / timeout (2/3 warm) / 870.4 / 296.7 / 43532980 |

The independent verifier accepted all 35 completed animations. FFmpeg's native decoder reconstructed every displayed RGB frame exactly. The verifier also checked each ANMF position, full-canvas overwrite, VP8L signature and dimensions, inner chunk bounds and padding, frame order, exact rounded holds, 1,000 ms total duration and infinite-loop metadata. The natural 60fps input starts with one exact adjacent duplicate. All three outputs merged it into the first hold and emitted 59 frames. Successful warm outputs matched their corresponding cold output byte for byte. Negative controls rejected a wrong codec in the second frame, disabled overwrite in the second frame, and mismatched prepared pixels.

The 720p60 Wasm job rejected frame 36 on the 100,663,296-byte muxer limit and left no saved result. The 720p60 method 4 comparison hit the 90-second whole-case watchdog during its third warm run. The two completed warm runs took 24.059 s and 22.231 s, each above the 15 s threshold. Its cold output passed the independent verifier. The native child RSS samples were at most 34.3 MiB on the last prepared frames of the natural and HD noise fixtures. These are spot checks of child memory.

A separate Node Worker microtest requested cooperative Stop at the start of a 720p Wasm encode. All 20 attempts reported cancellation and exited cleanly. Request-to-acknowledgment took a median of 26.9 ms and a maximum of 38.5 ms. This measures Wasm frame-boundary cancellation and acknowledgment in Node. Browser decode, product Worker transport, encoder cleanup and download behavior remain unverified.

## Decision and resume conditions

The fixed-table prototype turns over a frame quickly with a small codec module. It compresses long solid runs and leaves substantially larger gradient and natural-footage outputs than either reference method. Its standalone Node RSS exceeds 384 MiB on 720p30 noise. At 720p60, the existing muxer rejects the next frame before publication at the 96 MiB ceiling. The candidate needs both better compression and verified peak memory, including the overlap at finalization.

The native reference fits more pixels under the byte ceiling, but its long frame steps fail the cooperative Stop proxy on the natural or HD noise cases. Its installed ELF binary cannot be deployed as a browser codec. A new runtime would need a reproducible browser asset, dependency and license review, and measurements for the actual browser ownership and cancellation paths. The dev-only comparison package and the production VP8 path keep their current roles. Exact RGB is a correctness requirement. The measurements do not support promising smaller files.

Reopen integration when a materially different encoder passes the fixed prepared-input cohort at 30 and 60fps, meets the byte and memory ceilings without altering the selected range or cadence, and meets the cold, warm and Stop thresholds in the actual Worker path. Then verify mixed-codec rejection, absolute timing, loop reset and displayed RGB through a real saved file, along with source and artifact identity, notices, offline behavior and updated settings. A lower scale or FPS can be tested as a separate user-selected setting. [RFC 9649](https://www.rfc-editor.org/rfc/rfc9649.html) · [Integration criteria](https://github.com/PiesP/wasm-motion-converter/issues/688)

## Reproduction identities

- Fixed-memory prototype Wasm SHA-256 `ba474a7151db6b5f15d1ba0d74059b5c5f7fe5a8d5a10ef027ea0dc60b31ae99`.
- Debian libwebp shared object SHA-256 `5f547b804f9c8f70aa2d64a70d49eb406ec4e295fa0772ebcadfba719f8c8668`.
- Prepared RGB generator uses FFmpeg 7.1.6, single-threaded filters, 60 frames at each fixture size, and DejaVu Sans Mono for text. The table records SHA-256 over raw packed RGB24. The 60 fps case uses every frame, while the 30fps case uses the even positions.

| Input | SHA-256 |
| --- | --- |
| Screen text | `4b9ab3faedd5cca7434915dbaaaa71c4bfea901c9f38a702a6ccf77365f802cc` |
| Line art | `7ee465dc0921ffde607c76ea531f3135448a832319e892fd1f652befcf0326fc` |
| Gradient | `72565325734418eb80c5f06bc5593c046bf53a8da02b016d521e5d9cd85c4b9d` |
| Natural | `8e9a8c337ee7f04c1991d8bb41eee2d2f82cbd89331278e1d3227b69ed45b0aa` |
| Noise | `a431b83c2b7784560056abd75b3a37aed17a9ac49b8556ccf72870045f1cd03e` |
| HD noise | `de0c4e0aa60f7656437cb65384f2cc9d8fc8b15d248f6470ac6c6444f6749251` |
| FourPeople source WebM | `1e4a5df7e67ae985370321cc2c91b8595f7e3433ad8ee1e84da7a26ff5254deb` |

The local study preserves the fixture recipe, candidate and reference sources, muxer diff, oracle, commands, diagnostics and result digests. The experiment adds no codec source, compiled artifact, fixture, or third-party dependency to the production distribution.
