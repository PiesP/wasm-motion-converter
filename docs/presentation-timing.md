# Presentation timing

Automatic preset cadence uses an anchored timestamp grid. An overdue output
boundary accepts the next available source frame without inferring an input
frame gap from an integer ratio. An explicitly requested source-frame gap is
separate. Memory-pressure cadence filters normal admissions after their motion
history is updated, so controlled critical pressure cannot admit more work than
the corresponding normal selection. Pressure and smart skipping remove frames
approximately; original presentation timestamps still determine retained holds.

The GIF encoder establishes a viewer-safe schedule before exact duplicate and
palette optimization. Every emitted image record, including continuations,
lasts at least two centiseconds. Cumulative centisecond quantization avoids
adding a minimum to every input frame. A distinct interior scene without a
representable minimum hold is omitted and its predecessor remains visible.
The final scene may extend the endpoint within 20 ms. When quantization plus a
minimum terminal hold would exceed that budget, the final scene is omitted and
the predecessor holds to the rounded endpoint. No future image is advanced to
hide a short tail. The scheduler retains at most two pending indexed images;
it omits a risky terminal candidate if the existing memory guard cannot admit
that bounded ownership. Exact optimizations preserve this corrected schedule,
not an unrepresentable original timeline.

Decoded progress advances at the visible native decode boundary, independently
of cadence and smart selection. Count/time throttling bounds intermediate
reports, and successful completion reports the observed final count. Rates and
remaining-time estimates stay unknown when their measurement or denominator is
unavailable. Cancellation and errors do not report a synthetic successful tail.

The executable contracts are in
[`createPresentationSampler()`](../src/services/presentation-timing.ts),
[`decodeFrames()`](../src/services/decoder-service.ts), and
[`encodeGif()`](../src/services/gif-encoder-service.ts). The
[testing guide](../test/README.md) distinguishes source schedule correctness,
exact composited representation equivalence, and ordinary-image live playback.

## Source editing and motion analysis

The editor accepts seconds and stores the full-duration end as zero. Seek and
decode resolve the same half-open interval to integer microseconds. Stepping
reads distinct, ordered decoder timestamps in a one-second neighbourhood and
can use the file endpoint. A sparse gap or a long keyframe preroll may make a
step unavailable. Editing times remains possible. Repeat and join play muted
source frames. Join alternates the last and first half second, or repeats the
whole selection if those windows overlap. Seeking may pause playback.

Find loop and Suggest FPS are opt-in. They reuse the bounded decoder with
skipping off and reduce 64×48 RGB frames to 16×16 tile means. The search
keeps at most 720 samples, reads at most 480 additional packets per window
for preroll and lookahead, and cancels after 15 seconds including setup.
The search starts at the selected start and covers up to 12 seconds. Rate
analysis reads the entire clip up to four seconds, then samples one second
each at the beginning, middle and end. A stop discards pending advice.

The distance in 8-bit channel units is the larger of mean RGB error and a
sixth of the largest tile error. An excursion of 10 followed by a return
within 5 after 250 ms is a candidate. Compare at least 100 ms of subsequent
frames within 6, requiring aligned direction (cosine above 0.6) and speed
within a factor of two. Group adjacent matches by lowest sequence error.
This rejects single-frame coincidences, slow reverse crossings and holds.
Subtle motion, long stationary openings, heavy noise, camera cuts and a
short tail can hide real loops. Repeated but unrelated poses can still
match. Preview the join before applying a cut.

Rate advice checks each supported grid in ascending order. A change of at
least 2 with another change within 150 ms counts as sustained movement.
A grid may miss at most 5% of these changes by more than 5 units compared
with the held frame. This suppresses isolated cuts and low-level noise.
The tests use known periodic movement, reversed crossings, repeated drawings,
rapid alternating scenes and static clips. Sampling can miss short bursts
between windows. Advice never changes the selected interval or smart skip.
