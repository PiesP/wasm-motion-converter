# Conversion routes and evidence

The [shipping baseline](https://github.com/PiesP/wasm-motion-converter/commit/99e3baad666d3c17a999d94737965d6cbd2a93b9)
uses Core `0c96cbd0`. The [experiment ledger](https://github.com/PiesP/wasm-motion-converter/issues/600)
preserves the workload definitions, prior revisions and original acceptance gates.
Each observation below applies only to the linked input, build and endpoint.

## Where the work waits

1. **Startup.** The [handler](../../src/hooks/conversion-handlers/use-perform-conversion.ts)
   admits a file, metadata, settings and an intent. Demux establishes the index,
   trim bounds and starting keyframe. Track file analysis separately from conversion.
2. **Steady state.** The [decoder](../../src/services/decoder-service.ts) admits
   packets against available credit. Range reads or reconstruction supply compressed
   bytes. Native callbacks deliver frames. Presentation intervals, cadence and
   optional analysis govern selection. Hardware and software preferences do not
   identify the actual decoder. Count decoded, delivered, encoded and emitted frames
   separately. Selected frames can still coalesce or produce multiple holds.
3. **Drain.** Preparation can borrow a frame, stage CPU pixels or transfer a whole
   backing buffer. Preserve each reservation until its owner releases it. A delayed
   callback can outlive native work. Record both boundaries. The last presentation
   needs an endpoint before the encoder can finish.
4. **Publication.** Measure result activation, explicit save and the final file
   independently. Validate the saved bytes and timeline. Keep Stop, teardown and
   retry separate. See the [pool ownership table](../../CONTRIBUTING.md#realm-buffer-pool-ownership-467)
   for who can return a frame and when.

## What the comparisons establish

| Route and workload | Ownership and endpoint | Stock and candidate evidence | Disposition and next observation |
| --- | --- | --- | --- |
| Ordinary GIF, eligible opaque input | The [GIF encoder](../../src/services/gif-encoder-service.ts) can await an eligible RGBX read into reserved memory or stage host pixels. The Worker returns a segmented Blob. [Startup fallback](../../src/services/conversion-worker/main-thread-proxy.ts) uses Main and a contiguous result. | The [half-scale bitmap experiment](https://github.com/PiesP/wasm-motion-converter/issues/554#issuecomment-7234932310) on `b481ae7d` replaced 16 host copies (14,745,600 bytes) with 16 RGBA/sRGB writes. [Stop during delayed delivery and exact retry passed](https://github.com/PiesP/wasm-motion-converter/issues/554#issuecomment-7234987175). Timing missed qualification. In a [separate Firefox experiment](https://github.com/PiesP/wasm-motion-converter/issues/601#issuecomment-7666830838) all 55 native reads had settled by reaction attachment. | **OPTIMIZE**. Measure staging, mapping and holds separately on the owner, TS and half-scale controls. Require a native read still pending when Stop reaches the job. |
| Tab GIF, four browser restart controls on `7894d419` | The document owns the lock and generation. Worker output drains to the [512 MiB store](../../src/services/gif-chunk-store.ts) before readiness. Prepare and Save are distinct. | [Both ready cases](https://github.com/PiesP/wasm-motion-converter/issues/569) retained 2,340,640 bytes. After abrupt exit during writing, 3 MiB survived versus 2 MiB last observed. The precise interruption point is unknown. | **BLOCKED** for folder publication. Establish exclusive creation and cleanup ownership before [parts](https://github.com/PiesP/wasm-motion-converter/pull/573), then [continuous output](https://github.com/PiesP/wasm-motion-converter/pull/575). |
| Parallel Canvas WebP, synthetic AVC at 192 × 128 and 1280 × 720 | Main submits RGBA. [Pool](../../src/services/worker-pool.ts) tasks finish independently. The [encoder](../../src/services/parallel-webp-encoder.ts) retains early results until ordered mux admission. | [Stock, Blob, readiness and both](https://github.com/PiesP/wasm-motion-converter/issues/600#issuecomment-7664856515) on `61016e85` matched after retry. Blob arms held a 16-byte prefix read and readiness arms held predecessor delivery, both after fulfilment. On [larger stock](https://github.com/PiesP/wasm-motion-converter/issues/600#issuecomment-7719836006) at `99e3baad`, 12 exports were pending at reaction attachment and zero at first direct read. The 7,323,216-byte save matched all twelve 100 ms frames. HOLD / NO_SCORE. | **OPTIMIZE**. Measure predecessor waits and Blob readback independently. In-call Stop and the performance interaction between #619 and #622 remain unverified. |
| Serial Canvas WebP, supported Canvas without an active pool | [Main](../../src/services/offscreen-webp-encoder.ts) draws, exports, reads and normalizes in sequence. The [muxer](../../src/services/streaming-webp-encoder.ts) retains completed chunks through Blob construction, then reads the output bytes. | No matched current serial comparison. Parallel Worker counts cannot bound this path. | **UNKNOWN**. Check export, normalization, output residency and physical save with the same owner and small inputs. |
| Owned VP8 WebP, 48 ABI2 controls | When Canvas is unsupported, [Main](../../src/services/webp-encoder-service.ts) prepares input, steps the encoder and consumes borrowed output before release. Its [broker](../../src/services/owned-vp8-memory.ts) charges both Blob and output buffer at finalization. | [Instrumented #620](https://github.com/PiesP/wasm-motion-converter/pull/620#issuecomment-7642235202) reduced luma prefix calculations from 91,448 to 22,862. Pair count stayed at 91,448. The [shipping build comparison](https://github.com/PiesP/wasm-motion-converter/pull/620) added 3,704 raw WASM bytes. | **OPTIMIZE**. Measure actual codec time, first and repeat costs, physical bytes and memory before considering adoption. Keep the Canvas controls independent. |

## Headroom and decision

On the [historical one-credit VP8 warm run](https://github.com/PiesP/wasm-motion-converter/issues/550#issuecomment-7097476130),
removing all 104.09 ms outside the active intervals while keeping those intervals
fixed could save at most 0.713% of 14,601.13 ms. Those intervals include waits.
The 15,250.53 ms result belongs to another arm. Neither figure measures current
CPU share. For overlapping stages use the longest dependency chain and observed
throughput. Adding Worker intervals can overstate elapsed time.

Retain the shipping routes. Before scoring, qualify identical stock and observers
under [measurement #57](https://github.com/PiesP/.github/issues/57). Freeze input,
settings, source, browser and order. Measure first and repeat actions independently,
including live payload, reserved capacity and process memory. For paired changes,
compare all four arms on one revision and report the interaction with uncertainty.
