// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP
// Bounded local display and SSIM for VP8 coefficient trials, plus a completed
// filtered-frame view. RGB approximates FFmpeg's default limited-range BT.601
// YUV420P conversion; neither view is a decoder RGB oracle.

#[derive(Clone, Copy)]
pub(super) struct Original<'a> {
    pub pixels: &'a [u8],
    pub stride: usize,
    pub layout: u32,
}

#[derive(Clone, Copy)]
struct OriginalReader<'a> {
    pixels: &'a [u8],
    stride: usize,
    bpp: usize,
    rgb_order: bool,
}

impl OriginalReader<'_> {
    #[inline]
    fn at(&self, x: usize, y: usize) -> [u8; 3] {
        let offset = y * self.stride + x * self.bpp;
        if self.rgb_order {
            [
                self.pixels[offset],
                self.pixels[offset + 1],
                self.pixels[offset + 2],
            ]
        } else {
            [
                self.pixels[offset + 2],
                self.pixels[offset + 1],
                self.pixels[offset],
            ]
        }
    }
}

impl<'a> Original<'a> {
    #[inline]
    fn reader(self) -> OriginalReader<'a> {
        OriginalReader {
            pixels: self.pixels,
            stride: self.stride,
            bpp: if self.layout == 4 { 3 } else { 4 },
            rgb_order: matches!(self.layout, 0 | 2 | 4),
        }
    }

    #[cfg(test)]
    fn at(self, x: usize, y: usize) -> [u8; 3] {
        self.reader().at(x, y)
    }
}

#[derive(Clone, Copy)]
struct Axis {
    at: [usize; 4],
    weight: [i32; 4],
    len: usize,
}

impl Axis {
    fn single(at: usize) -> Self {
        Self {
            at: [at, 0, 0, 0],
            weight: [4096, 0, 0, 0],
            len: 1,
        }
    }

    fn chroma(pixel: usize, output_len: usize, horizontal: bool, direct: bool) -> Self {
        let input_len = output_len.div_ceil(2);
        if direct || (horizontal && output_len.is_multiple_of(2)) {
            return Self::single(pixel / 2);
        }
        let count = input_len.saturating_sub(2).clamp(1, 4);
        // FFmpeg's short source planes collapse their bicubic support. With
        // one effective tap, centered scaling gives the observed 5->3 map.
        let position_q12 =
            ((2 * pixel + 1) as i64 * input_len as i64 * 4096 / (2 * output_len) as i64) - 2048;
        if count == 1 {
            let nearest = (position_q12 + 2048)
                .div_euclid(4096)
                .clamp(0, input_len as i64 - 1) as usize;
            return Self::single(nearest);
        }
        // The regular scaler starts its short filter at a truncating signed
        // quotient of the centered source position and (tap_count - 2)/2.
        let first = (position_q12 - (count as i64 - 2) * 2048) / 4096;
        let mut at = [0; 4];
        let mut numerator = [0i64; 4];
        let mut total = 0i64;
        for i in 0..count {
            let sample = first + i as i64;
            at[i] = sample.clamp(0, input_len as i64 - 1) as usize;
            numerator[i] = cubic((position_q12 - sample * 4096).unsigned_abs() as i64);
            total += numerator[i];
        }
        let mut weight = [0; 4];
        // Normalize the signed cubic weights, preserving their sum exactly.
        let mut assigned = 0;
        for i in 0..count - 1 {
            weight[i] = ((numerator[i] * 4096 + total.signum() * (total.abs() / 2)) / total) as i32;
            assigned += weight[i];
        }
        weight[count - 1] = 4096 - assigned;
        Self {
            at,
            weight,
            len: count,
        }
    }
}

// B=0, C=0.6 Keys cubic. Numerators share the denominator 5 * 4096^3.
fn cubic(distance: i64) -> i64 {
    const Q: i64 = 4096;
    if distance < Q {
        5 * Q.pow(3) - 12 * distance.pow(2) * Q + 7 * distance.pow(3)
    } else if distance < 2 * Q {
        12 * Q.pow(3) - 24 * distance * Q.pow(2) + 15 * distance.pow(2) * Q - 3 * distance.pow(3)
    } else {
        0
    }
}

// Visit the same row-major taps for both display chroma planes. Keep the
// signed multiply order of each scalar walk for the general filter.
fn paired_chroma_sum(
    h: Axis,
    v: Axis,
    mut sample: impl FnMut(usize, usize) -> (u8, u8),
) -> (i64, i64) {
    if h.len == 1 && v.len == 1 && h.weight[0] == 4096 && v.weight[0] == 4096 {
        let (u_sample, v_sample) = sample(h.at[0], v.at[0]);
        return (i64::from(u_sample) << 24, i64::from(v_sample) << 24);
    }
    let mut u_sum = 0i64;
    let mut v_sum = 0i64;
    for row in 0..v.len {
        for col in 0..h.len {
            let (u_sample, v_sample) = sample(h.at[col], v.at[row]);
            u_sum += i64::from(u_sample) * i64::from(h.weight[col]) * i64::from(v.weight[row]);
            v_sum += i64::from(v_sample) * i64::from(h.weight[col]) * i64::from(v.weight[row]);
        }
    }
    (u_sum, v_sum)
}

#[derive(Clone, Copy)]
pub(super) struct Frame<'a> {
    pub width: usize,
    pub height: usize,
    pub stride_y: usize,
    pub original: Original<'a>,
    pub source_y: &'a [u8],
    pub source_u: &'a [u8],
    pub source_v: &'a [u8],
    pub reconstructed_y: &'a [u8],
    pub reconstructed_u: &'a [u8],
    pub reconstructed_v: &'a [u8],
    pub tile_y: &'a [u8; 256],
    pub tile_u: &'a [u8; 64],
    pub tile_v: &'a [u8; 64],
    pub mx: usize,
    pub my: usize,
}

#[derive(Clone, Copy)]
pub(super) struct Change<'a> {
    pub plane: usize,
    pub bx: usize,
    pub by: usize,
    pub patch: &'a [u8; 16],
}

impl Frame<'_> {
    // Avoid duplicating the luma source selection in the unrolled 2x2 loop.
    #[inline(never)]
    fn y(&self, x: usize, y: usize) -> u8 {
        let bx = x / 16;
        let by = y / 16;
        if bx == self.mx && by == self.my {
            return self.tile_y[(y % 16) * 16 + x % 16];
        }
        let at = y * self.stride_y + x;
        if by < self.my || (by == self.my && bx < self.mx) {
            self.reconstructed_y[at]
        } else {
            self.source_y[at]
        }
    }

    fn baseline_uv_pair(&self, x: usize, y: usize) -> (u8, u8) {
        let bx = x / 8;
        let by = y / 8;
        if bx == self.mx && by == self.my {
            let at = (y % 8) * 8 + x % 8;
            return (self.tile_u[at], self.tile_v[at]);
        }
        let at = y * (self.stride_y / 2) + x;
        if by < self.my || (by == self.my && bx < self.mx) {
            (self.reconstructed_u[at], self.reconstructed_v[at])
        } else {
            (self.source_u[at], self.source_v[at])
        }
    }

    fn paired_chroma_sum(&self, h: Axis, v: Axis) -> (i64, i64) {
        paired_chroma_sum(h, v, |x, y| self.baseline_uv_pair(x, y))
    }

    #[cfg(test)]
    fn uv(&self, plane: usize, x: usize, y: usize, change: Option<Change<'_>>) -> u8 {
        let bx = x / 8;
        let by = y / 8;
        if bx == self.mx && by == self.my {
            if let Some(change) = change {
                let lx = x % 8;
                let ly = y % 8;
                if change.plane == plane && lx / 4 == change.bx && ly / 4 == change.by {
                    return change.patch[(ly % 4) * 4 + lx % 4];
                }
            }
            let tile = if plane == 0 { self.tile_u } else { self.tile_v };
            return tile[(y % 8) * 8 + x % 8];
        }
        let at = y * (self.stride_y / 2) + x;
        let committed = by < self.my || (by == self.my && bx < self.mx);
        match (plane, committed) {
            (0, true) => self.reconstructed_u[at],
            (1, true) => self.reconstructed_v[at],
            (0, false) => self.source_u[at],
            _ => self.source_v[at],
        }
    }

    #[cfg(test)]
    fn chroma_sum(&self, plane: usize, h: Axis, v: Axis) -> i64 {
        let mut sum = 0i64;
        for row in 0..v.len {
            for col in 0..h.len {
                sum += i64::from(self.uv(plane, h.at[col], v.at[row], None))
                    * i64::from(h.weight[col])
                    * i64::from(v.weight[row]);
            }
        }
        sum
    }

    #[cfg(test)]
    pub(super) fn rendered(&self, x: usize, y: usize, change: Option<Change<'_>>) -> [u8; 3] {
        let direct = self.height.is_multiple_of(2);
        let h = Axis::chroma(x, self.width, true, direct);
        let v = Axis::chroma(y, self.height, false, direct);
        let mut sums = [self.chroma_sum(0, h, v), self.chroma_sum(1, h, v)];
        if let Some(change) = change {
            sums[change.plane] += self.change_sum(h, v, change);
        }
        render(self.y(x, y), sums[0], sums[1])
    }

    pub(super) fn affected(&self, bx: usize, by: usize) -> (usize, usize, usize, usize) {
        self.chroma_footprint(self.mx * 16 + bx * 8, self.my * 16 + by * 8, 8)
    }

    fn chroma_footprint(&self, x: usize, y: usize, size: usize) -> (usize, usize, usize, usize) {
        // Direct chroma maps one sample to its own two-by-two display pixels.
        // The bicubic path can also affect neighboring pixels across the patch.
        let halo = if self.height.is_multiple_of(2) { 0 } else { 4 };
        self.footprint_with_halo(x, y, size, halo)
    }

    fn footprint_with_halo(
        &self,
        x: usize,
        y: usize,
        size: usize,
        halo: usize,
    ) -> (usize, usize, usize, usize) {
        (
            x.saturating_sub(halo),
            (x + size + halo).min(self.width),
            y.saturating_sub(halo),
            (y + size + halo).min(self.height),
        )
    }

    fn change_sum(&self, h: Axis, v: Axis, change: Change<'_>) -> i64 {
        let block_x = self.mx * 8 + change.bx * 4;
        let block_y = self.my * 8 + change.by * 4;
        let tile = if change.plane == 0 {
            self.tile_u
        } else {
            self.tile_v
        };
        let mut sum = 0i64;
        for row in 0..v.len {
            let sy = v.at[row];
            if !(block_y..block_y + 4).contains(&sy) {
                continue;
            }
            for col in 0..h.len {
                let sx = h.at[col];
                if !(block_x..block_x + 4).contains(&sx) {
                    continue;
                }
                let new = change.patch[(sy - block_y) * 4 + sx - block_x];
                let old = tile[(sy - self.my * 8) * 8 + sx - self.mx * 8];
                sum += i64::from(i32::from(new) - i32::from(old))
                    * i64::from(h.weight[col])
                    * i64::from(v.weight[row]);
            }
        }
        sum
    }

    fn tile_delta(&self, plane: usize, h: Axis, v: Axis, trial: &[u8; 64]) -> i64 {
        let tile = if plane == 0 { self.tile_u } else { self.tile_v };
        let x0 = self.mx * 8;
        let y0 = self.my * 8;
        let mut sum = 0i64;
        for row in 0..v.len {
            let sy = v.at[row];
            if !(y0..y0 + 8).contains(&sy) {
                continue;
            }
            for col in 0..h.len {
                let sx = h.at[col];
                if (x0..x0 + 8).contains(&sx) {
                    let index = (sy - y0) * 8 + sx - x0;
                    sum += i64::from(i32::from(trial[index]) - i32::from(tile[index]))
                        * i64::from(h.weight[col])
                        * i64::from(v.weight[row]);
                }
            }
        }
        sum
    }
}

fn render(luma: u8, u_sum: i64, v_sum: i64) -> [u8; 3] {
    let u = ((u_sum + (1 << 23)) >> 24).clamp(0, 255) as i32;
    let v = ((v_sum + (1 << 23)) >> 24).clamp(0, 255) as i32;
    render_from_terms(luma, chroma_terms(u, v))
}

fn chroma_terms(u: i32, v: i32) -> [i32; 3] {
    let u = u - 128;
    let v = v - 128;
    [104597 * v, -25675 * u - 53279 * v, 132201 * u]
}

fn render_from_terms(luma: u8, chroma: [i32; 3]) -> [u8; 3] {
    // These signed products and sums fit in i32 even before RGB clipping.
    let rounded_y = 76309 * (i32::from(luma) - 16) + (1 << 15);
    chroma.map(|term| ((rounded_y + term) >> 16).clamp(0, 255) as u8)
}

#[cfg(test)]
fn render_scalar(luma: u8, u_sum: i64, v_sum: i64) -> [u8; 3] {
    let y = i32::from(luma) - 16;
    let u = (((u_sum + (1 << 23)) >> 24).clamp(0, 255) as i32) - 128;
    let v = (((v_sum + (1 << 23)) >> 24).clamp(0, 255) as i32) - 128;
    [
        76309 * y + 104597 * v,
        76309 * y - 25675 * u - 53279 * v,
        76309 * y + 132201 * u,
    ]
    .map(|channel| ((channel + (1 << 15)) >> 16).clamp(0, 255) as u8)
}

// FFmpeg's nearest metric enlargement is applied only while sampling SSIM.
// Encoder reconstruction and the RGB display proxy keep physical dimensions.
fn metric_sample(pixel: usize, source_len: usize) -> usize {
    let metric_len = source_len.max(8);
    let increment = ((source_len * 65_536) + metric_len / 2) / metric_len;
    ((increment / 2 + pixel * increment) >> 16).min(source_len - 1)
}

#[derive(Clone, Copy)]
struct WindowRange {
    x0: usize,
    x1: usize,
    y0: usize,
    y1: usize,
}

fn metric_bounds(
    frame: &Frame<'_>,
    physical: (usize, usize, usize, usize),
) -> (usize, usize, usize, usize) {
    let (left, right, top, bottom) = physical;
    if left >= right || top >= bottom {
        return (0, 0, 0, 0);
    }
    (
        if frame.width < 8 { 0 } else { left },
        if frame.width < 8 { 8 } else { right },
        if frame.height < 8 { 0 } else { top },
        if frame.height < 8 { 8 } else { bottom },
    )
}

fn intersecting_windows(
    frame: &Frame<'_>,
    bounds: (usize, usize, usize, usize),
) -> Option<WindowRange> {
    let (left, right, top, bottom) = metric_bounds(frame, bounds);
    if left >= right || top >= bottom {
        return None;
    }
    let nx = (frame.width.max(8) >> 2) - 1;
    let ny = (frame.height.max(8) >> 2) - 1;
    let x0 = left.saturating_sub(7).div_ceil(4);
    let y0 = top.saturating_sub(7).div_ceil(4);
    let x1 = ((right - 1) / 4 + 1).min(nx);
    let y1 = ((bottom - 1) / 4 + 1).min(ny);
    (x0 < x1 && y0 < y1).then_some(WindowRange { x0, x1, y0, y1 })
}

impl Frame<'_> {
    pub(super) fn has_affected_windows(&self, bx: usize, by: usize) -> bool {
        intersecting_windows(self, self.affected(bx, by)).is_some()
    }

    // The budgeted beam admits descriptors in this original halo order. A
    // zero-score move can still consume a proposal or seed a later move.
    pub(super) fn admits_joint_patch(&self, bx: usize, by: usize) -> bool {
        let bounds = self.footprint_with_halo(self.mx * 16 + bx * 8, self.my * 16 + by * 8, 8, 4);
        intersecting_windows(self, bounds).is_some()
    }
}

// Original scalar expression of FFmpeg 7.1.5 vf_ssim.c's 8-bit 8x8
// moment contract. Each window is rounded to float before double aggregation.
// At most 64 byte pairs contribute. Each sum of squares is <= 64 * 255²,
// so even 2 * (64 * 255)² + 235963 fits i32. Chroma filtering stays i64.
#[derive(Clone, Copy, Default)]
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
struct Moment {
    source: i32,
    source_sq: i32,
    encoded: i32,
    encoded_sq: i32,
    cross: i32,
}

impl Moment {
    fn combine(self, other: Self) -> Self {
        Self {
            source: self.source + other.source,
            source_sq: self.source_sq + other.source_sq,
            encoded: self.encoded + other.encoded,
            encoded_sq: self.encoded_sq + other.encoded_sq,
            cross: self.cross + other.cross,
        }
    }
    #[cfg(any(test, not(all(target_arch = "wasm32", target_feature = "simd128"))))]
    fn add(&mut self, source: u8, encoded: u8) {
        let a = i32::from(source);
        let b = i32::from(encoded);
        self.source += a;
        self.source_sq += a * a;
        self.encoded += b;
        self.encoded_sq += b * b;
        self.cross += a * b;
    }

    #[cfg(test)]
    fn replace(&mut self, source: u8, before: u8, after: u8) {
        let a = i32::from(source);
        let before = i32::from(before);
        let after = i32::from(after);
        self.encoded += after - before;
        self.encoded_sq += after * after - before * before;
        self.cross += a * (after - before);
    }

    fn ssim(self) -> f64 {
        let s1 = self.source;
        let s2 = self.encoded;
        let variance = 64 * (self.source_sq + self.encoded_sq) - s1 * s1 - s2 * s2;
        let covariance = 64 * self.cross - s1 * s2;
        let numerator = (2 * s1 * s2 + 416) as f64 * (2 * covariance + 235_963) as f64;
        let denominator = (s1 * s1 + s2 * s2 + 416) as f64 * (variance + 235_963) as f64;
        (numerator / denominator) as f32 as f64
    }
}

/// Compact delta over at most 64 pixels; fits i32 with wide margin.
#[derive(Clone, Copy, Default)]
struct MomentDelta {
    encoded: i32,
    encoded_sq: i32,
    cross: i32,
}

impl MomentDelta {
    #[inline]
    fn add_replace(&mut self, source: u8, before: u8, after: u8) {
        let a = i32::from(source);
        let before = i32::from(before);
        let after = i32::from(after);
        let diff = after - before;
        self.encoded += diff;
        self.encoded_sq += after * after - before * before;
        self.cross += a * diff;
    }

    #[inline]
    fn is_zero(self) -> bool {
        self.encoded == 0 && self.encoded_sq == 0 && self.cross == 0
    }

    #[inline]
    fn add_assign(&mut self, other: Self) {
        self.encoded += other.encoded;
        self.encoded_sq += other.encoded_sq;
        self.cross += other.cross;
    }

    #[inline]
    fn apply(self, base: Moment) -> Moment {
        Moment {
            source: base.source,
            source_sq: base.source_sq,
            encoded: base.encoded + self.encoded,
            encoded_sq: base.encoded_sq + self.encoded_sq,
            cross: base.cross + self.cross,
        }
    }
}

/// Tier 3 experiment: exact 4x4 block Moment accumulation via simd128 on wasm32.
#[cfg(any(test, not(all(target_arch = "wasm32", target_feature = "simd128"))))]
fn block_moment_scalar(source: &[u8; 16], encoded: &[u8; 16]) -> Moment {
    let mut moment = Moment::default();
    for (&s, &e) in source.iter().zip(encoded.iter()) {
        moment.add(s, e);
    }
    moment
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline]
fn block_moment_v128(s: core::arch::wasm32::v128, e: core::arch::wasm32::v128) -> Moment {
    use core::arch::wasm32::{
        i16x8_splat, i32x4_add, i32x4_dot_i16x8, i32x4_shuffle, u16x8_add, u16x8_extend_high_u8x16,
        u16x8_extend_low_u8x16, u32x4_extract_lane, v128,
    };
    #[inline]
    fn hsum(v: v128) -> i32 {
        let p = i32x4_add(v, i32x4_shuffle::<2, 3, 0, 1>(v, v));
        (u32x4_extract_lane::<0>(p) + u32x4_extract_lane::<1>(p)) as i32
    }
    let s_lo = u16x8_extend_low_u8x16(s);
    let s_hi = u16x8_extend_high_u8x16(s);
    let e_lo = u16x8_extend_low_u8x16(e);
    let e_hi = u16x8_extend_high_u8x16(e);
    let ones = i16x8_splat(1);
    Moment {
        source: hsum(i32x4_dot_i16x8(u16x8_add(s_lo, s_hi), ones)),
        source_sq: hsum(i32x4_add(
            i32x4_dot_i16x8(s_lo, s_lo),
            i32x4_dot_i16x8(s_hi, s_hi),
        )),
        encoded: hsum(i32x4_dot_i16x8(u16x8_add(e_lo, e_hi), ones)),
        encoded_sq: hsum(i32x4_add(
            i32x4_dot_i16x8(e_lo, e_lo),
            i32x4_dot_i16x8(e_hi, e_hi),
        )),
        cross: hsum(i32x4_add(
            i32x4_dot_i16x8(s_lo, e_lo),
            i32x4_dot_i16x8(s_hi, e_hi),
        )),
    }
}

fn block_moment(source: &[u8; 16], encoded: &[u8; 16]) -> Moment {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        use core::arch::wasm32::v128_load;
        // SAFETY: Both arrays are 16 bytes; `v128_load` allows unaligned addresses.
        let (s, e) = unsafe {
            (
                v128_load(source.as_ptr().cast()),
                v128_load(encoded.as_ptr().cast()),
            )
        };
        block_moment_v128(s, e)
    }
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    {
        block_moment_scalar(source, encoded)
    }
}

// Read only completed, filtered planes. The trial Frame above intentionally
// substitutes source samples for future macroblocks; this view never does.
pub(super) struct CompleteFrame<'a> {
    width: usize,
    height: usize,
    stride_y: usize,
    original: Original<'a>,
    y: &'a [u8],
    u: &'a [u8],
    v: &'a [u8],
}

impl<'a> CompleteFrame<'a> {
    pub(super) fn checked(
        width: usize,
        height: usize,
        stride_y: usize,
        original: Original<'a>,
        y: &'a [u8],
        u: &'a [u8],
        v: &'a [u8],
    ) -> Option<Self> {
        let bpp = if original.layout == 4 { 3 } else { 4 };
        let uv_stride = stride_y / 2;
        let uv_width = width.div_ceil(2);
        let uv_height = height.div_ceil(2);
        let extent = |stride: usize, w: usize, h: usize| {
            stride
                .checked_mul(h.checked_sub(1)?)
                .and_then(|n| n.checked_add(w))
        };
        if width == 0
            || height == 0
            || original.layout > 4
            || !stride_y.is_multiple_of(2)
            || stride_y < width
            || original.stride < width.checked_mul(bpp)?
            || y.len() < extent(stride_y, width, height)?
            || u.len() < extent(uv_stride, uv_width, uv_height)?
            || v.len() < extent(uv_stride, uv_width, uv_height)?
            || original.pixels.len() < extent(original.stride, width.checked_mul(bpp)?, height)?
        {
            return None;
        }
        Some(Self {
            width,
            height,
            stride_y,
            original,
            y,
            u,
            v,
        })
    }

    #[cfg(test)]
    fn chroma_sum(&self, plane: &[u8], h: Axis, v: Axis) -> i64 {
        let mut sum = 0;
        for row in 0..v.len {
            for col in 0..h.len {
                sum += i64::from(plane[v.at[row] * (self.stride_y / 2) + h.at[col]])
                    * i64::from(h.weight[col])
                    * i64::from(v.weight[row]);
            }
        }
        sum
    }

    fn rendered(&self, x: usize, y: usize) -> [u8; 3] {
        let direct = self.height.is_multiple_of(2);
        let h = Axis::chroma(x, self.width, true, direct);
        let v = Axis::chroma(y, self.height, false, direct);
        let (u_sum, v_sum) = paired_chroma_sum(h, v, |x, y| {
            let at = y * (self.stride_y / 2) + x;
            (self.u[at], self.v[at])
        });
        render(self.y[y * self.stride_y + x], u_sum, v_sum)
    }

    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    fn direct_metric_block_moments_simd(&self, left: usize, top: usize) -> [Moment; 3] {
        use core::arch::wasm32::{
            i16x8_narrow_i32x4, i32x4, i32x4_add, i32x4_mul, i32x4_shr, i32x4_splat, i32x4_sub,
            u8x16_narrow_i16x8, v128_load,
        };
        let orig = self.original.reader();
        let mut orig_r = [0u8; 16];
        let mut orig_g = [0u8; 16];
        let mut orig_b = [0u8; 16];
        let mut r_q = [i32x4_splat(0); 4];
        let mut g_q = [i32x4_splat(0); 4];
        let mut b_q = [i32x4_splat(0); 4];
        let y_scale = i32x4_splat(76309);
        let y_bias = i32x4_splat(16);
        let round_bias = i32x4_splat(1 << 15);
        let mut q = 0usize;
        for dy in [0, 2] {
            let y = top + dy;
            let uv_row = (y / 2) * (self.stride_y / 2);
            let r0 = y * self.stride_y;
            let r1 = (y + 1) * self.stride_y;
            for dx in [0, 2] {
                let x = left + dx;
                let uv = uv_row + x / 2;
                let chroma = chroma_terms(i32::from(self.u[uv]), i32::from(self.v[uv]));
                let luma = i32x4(
                    i32::from(self.y[r0 + x]),
                    i32::from(self.y[r0 + x + 1]),
                    i32::from(self.y[r1 + x]),
                    i32::from(self.y[r1 + x + 1]),
                );
                let ry = i32x4_add(i32x4_mul(i32x4_sub(luma, y_bias), y_scale), round_bias);
                r_q[q] = i32x4_shr(i32x4_add(ry, i32x4_splat(chroma[0])), 16);
                g_q[q] = i32x4_shr(i32x4_add(ry, i32x4_splat(chroma[1])), 16);
                b_q[q] = i32x4_shr(i32x4_add(ry, i32x4_splat(chroma[2])), 16);
                let o0 = orig.at(x, y);
                let o1 = orig.at(x + 1, y);
                let o2 = orig.at(x, y + 1);
                let o3 = orig.at(x + 1, y + 1);
                let base = q * 4;
                orig_r[base] = o0[0];
                orig_r[base + 1] = o1[0];
                orig_r[base + 2] = o2[0];
                orig_r[base + 3] = o3[0];
                orig_g[base] = o0[1];
                orig_g[base + 1] = o1[1];
                orig_g[base + 2] = o2[1];
                orig_g[base + 3] = o3[1];
                orig_b[base] = o0[2];
                orig_b[base + 1] = o1[2];
                orig_b[base + 2] = o2[2];
                orig_b[base + 3] = o3[2];
                q += 1;
            }
        }
        let rend_r = u8x16_narrow_i16x8(
            i16x8_narrow_i32x4(r_q[0], r_q[1]),
            i16x8_narrow_i32x4(r_q[2], r_q[3]),
        );
        let rend_g = u8x16_narrow_i16x8(
            i16x8_narrow_i32x4(g_q[0], g_q[1]),
            i16x8_narrow_i32x4(g_q[2], g_q[3]),
        );
        let rend_b = u8x16_narrow_i16x8(
            i16x8_narrow_i32x4(b_q[0], b_q[1]),
            i16x8_narrow_i32x4(b_q[2], b_q[3]),
        );
        // SAFETY: All three arrays are 16 bytes; `v128_load` allows unaligned addresses.
        unsafe {
            [
                block_moment_v128(v128_load(orig_r.as_ptr().cast()), rend_r),
                block_moment_v128(v128_load(orig_g.as_ptr().cast()), rend_g),
                block_moment_v128(v128_load(orig_b.as_ptr().cast()), rend_b),
            ]
        }
    }

    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    fn visit_direct_metric_block(
        &self,
        left: usize,
        top: usize,
        mut visit: impl FnMut(usize, usize, [u8; 3]),
    ) {
        // Each aligned pair of rows and columns selects one shared UV sample.
        for dy in [0, 2] {
            let y = top + dy;
            let uv_row = (y / 2) * (self.stride_y / 2);
            for dx in [0, 2] {
                let x = left + dx;
                let uv = uv_row + x / 2;
                let chroma = chroma_terms(i32::from(self.u[uv]), i32::from(self.v[uv]));
                for py in y..y + 2 {
                    let at = py * self.stride_y + x;
                    visit(x, py, render_from_terms(self.y[at], chroma));
                    visit(x + 1, py, render_from_terms(self.y[at + 1], chroma));
                }
            }
        }
    }

    #[cfg(test)]
    fn rendered_scalar(&self, x: usize, y: usize) -> [u8; 3] {
        let direct = self.height.is_multiple_of(2);
        let h = Axis::chroma(x, self.width, true, direct);
        let v = Axis::chroma(y, self.height, false, direct);
        render_scalar(
            self.y[y * self.stride_y + x],
            self.chroma_sum(self.u, h, v),
            self.chroma_sum(self.v, h, v),
        )
    }

    // A profile trial owns a completed, filtered reconstruction. Keep the
    // objective in the visible RGB domain and bound each host step to pixels.
    // Tier 3 experiment: hoisted original layout + direct 2x2 UV fast path.
    pub(super) fn squared_error_chunk(&self, start: usize, count: usize) -> u64 {
        if count == 0 {
            return 0;
        }
        let orig = self.original.reader();
        let mut error = 0u64;
        if self.height.is_multiple_of(2) {
            let uv_stride = self.stride_y / 2;
            let end = start + count;
            let y_start = start / self.width;
            let y_end = (end - 1) / self.width;
            for y in y_start..=y_end {
                let x_start = if y == y_start { start % self.width } else { 0 };
                let x_end = if y == y_end {
                    (end - 1) % self.width + 1
                } else {
                    self.width
                };
                let uv_row = (y / 2) * uv_stride;
                let y_row = y * self.stride_y;
                let mut x = x_start;
                while x < x_end {
                    let uv = uv_row + x / 2;
                    let chroma = chroma_terms(i32::from(self.u[uv]), i32::from(self.v[uv]));
                    let source = orig.at(x, y);
                    let rendered = render_from_terms(self.y[y_row + x], chroma);
                    for channel in 0..3 {
                        let d = i32::from(source[channel]) - i32::from(rendered[channel]);
                        error += (d * d) as u64;
                    }
                    if x.is_multiple_of(2) && x + 1 < x_end {
                        let source = orig.at(x + 1, y);
                        let rendered = render_from_terms(self.y[y_row + x + 1], chroma);
                        for channel in 0..3 {
                            let d = i32::from(source[channel]) - i32::from(rendered[channel]);
                            error += (d * d) as u64;
                        }
                        x += 2;
                    } else {
                        x += 1;
                    }
                }
            }
            return error;
        }
        for pixel in start..start + count {
            let x = pixel % self.width;
            let y = pixel / self.width;
            let source = orig.at(x, y);
            let rendered = self.rendered(x, y);
            for channel in 0..3 {
                let difference = i32::from(source[channel]) - i32::from(rendered[channel]);
                error += (difference * difference) as u64;
            }
        }
        error
    }

    #[cfg(test)]
    fn squared_error_chunk_scalar(&self, start: usize, count: usize) -> u64 {
        let mut error = 0u64;
        for pixel in start..start + count {
            let x = pixel % self.width;
            let y = pixel / self.width;
            let source = self.original.at(x, y);
            let rendered = self.rendered(x, y);
            for channel in 0..3 {
                let difference = i32::from(source[channel]) - i32::from(rendered[channel]);
                error += (difference * difference) as u64;
            }
        }
        error
    }
}

pub(super) const MAX_QUALITY_CACHE_BYTES: usize = 1024 * 1024;
// Keep the ABI2 step limit even though more moments now fit into 64 KiB.
const QUALITY_CHUNK_MOMENTS: usize = 546;

pub(super) struct CompleteScore {
    moments: Vec<Vec<[Moment; 3]>>,
    initialized_moments: usize,
    columns: usize,
    rows: usize,
    next: usize,
    sum: f64,
}

impl CompleteScore {
    pub(super) fn new(width: usize, height: usize) -> Option<Self> {
        let columns = width.max(8) / 4;
        let rows = height.max(8) / 4;
        let count = columns.checked_mul(2)?;
        let bytes = count.checked_mul(std::mem::size_of::<[Moment; 3]>())?;
        if bytes > MAX_QUALITY_CACHE_BYTES {
            return None;
        }
        let mut moments = Vec::new();
        moments
            .try_reserve_exact(count.div_ceil(QUALITY_CHUNK_MOMENTS))
            .ok()?;
        let outer = moments
            .capacity()
            .checked_mul(std::mem::size_of::<Vec<[Moment; 3]>>())?;
        if bytes.checked_add(outer)? > MAX_QUALITY_CACHE_BYTES {
            return None;
        }
        Some(Self {
            moments,
            initialized_moments: 0,
            columns,
            rows,
            next: 0,
            sum: 0.0,
        })
    }

    pub(super) fn initialized(&self) -> bool {
        self.initialized_moments == self.columns * 2
    }

    pub(super) fn initialize_chunk(&mut self) -> bool {
        let count = (self.columns * 2 - self.initialized_moments).min(QUALITY_CHUNK_MOMENTS);
        let mut chunk = Vec::new();
        if chunk.try_reserve_exact(count).is_err() {
            return false;
        }
        if chunk.capacity() * std::mem::size_of::<[Moment; 3]>() > 64 * 1024 {
            return false;
        }
        chunk.resize(count, [Moment::default(); 3]);
        self.initialized_moments += count;
        self.moments.push(chunk);
        true
    }

    pub(super) fn initialization_progress(&self) -> (usize, usize) {
        (self.initialized_moments, self.columns * 2)
    }

    pub(super) fn release_one_chunk(&mut self) -> bool {
        if let Some(chunk) = self.moments.pop() {
            self.initialized_moments -= chunk.len();
        }
        self.moments.is_empty()
    }

    pub(super) fn release_progress(&self) -> (usize, usize) {
        (
            self.columns * 2 - self.initialized_moments,
            self.columns * 2,
        )
    }

    fn moment(&self, index: usize) -> [Moment; 3] {
        self.moments[index / QUALITY_CHUNK_MOMENTS][index % QUALITY_CHUNK_MOMENTS]
    }

    fn set_moment(&mut self, index: usize, value: [Moment; 3]) {
        self.moments[index / QUALITY_CHUNK_MOMENTS][index % QUALITY_CHUNK_MOMENTS] = value;
    }

    pub(super) fn progress(&self) -> (usize, usize) {
        (self.next, self.columns * self.rows)
    }

    pub(super) fn reset(&mut self) {
        self.next = 0;
        self.sum = 0.0;
    }

    pub(super) fn advance(&mut self, frame: &CompleteFrame<'_>) {
        let end = (self.next + 64).min(self.columns * self.rows);
        // For physical dimensions >=8, metric_sample is the identity for
        // every covered block. Even height makes both chroma axes direct.
        let direct = frame.width >= 8
            && frame.height >= 8
            && frame.height.is_multiple_of(2)
            && self.columns == frame.width / 4
            && self.rows == frame.height / 4;
        let orig = frame.original.reader();
        while self.next < end {
            let bx = self.next % self.columns;
            let by = self.next / self.columns;
            let moments = if direct {
                #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
                {
                    frame.direct_metric_block_moments_simd(bx * 4, by * 4)
                }
                #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
                {
                    let mut orig_samples = [[0u8; 16]; 3];
                    let mut rend_samples = [[0u8; 16]; 3];
                    let mut count = 0usize;
                    let add_pixel = |x, y, rendered: [u8; 3]| {
                        let original = orig.at(x, y);
                        for channel in 0..3 {
                            orig_samples[channel][count] = original[channel];
                            rend_samples[channel][count] = rendered[channel];
                        }
                        count += 1;
                    };
                    frame.visit_direct_metric_block(bx * 4, by * 4, add_pixel);
                    [
                        block_moment(&orig_samples[0], &rend_samples[0]),
                        block_moment(&orig_samples[1], &rend_samples[1]),
                        block_moment(&orig_samples[2], &rend_samples[2]),
                    ]
                }
            } else {
                let mut orig_samples = [[0u8; 16]; 3];
                let mut rend_samples = [[0u8; 16]; 3];
                let mut count = 0usize;
                for dy in 0..4 {
                    for dx in 0..4 {
                        let x = metric_sample(bx * 4 + dx, frame.width);
                        let y = metric_sample(by * 4 + dy, frame.height);
                        let original = orig.at(x, y);
                        let rendered = frame.rendered(x, y);
                        for channel in 0..3 {
                            orig_samples[channel][count] = original[channel];
                            rend_samples[channel][count] = rendered[channel];
                        }
                        count += 1;
                    }
                }
                [
                    block_moment(&orig_samples[0], &rend_samples[0]),
                    block_moment(&orig_samples[1], &rend_samples[1]),
                    block_moment(&orig_samples[2], &rend_samples[2]),
                ]
            };
            let index = (by % 2) * self.columns + bx;
            self.set_moment(index, moments);
            if bx > 0 && by > 0 {
                let previous = ((by - 1) % 2) * self.columns + bx - 1;
                let previous_right = previous + 1;
                let upper_left = self.moment(previous);
                let upper_right = self.moment(previous_right);
                let lower_left = self.moment(index - 1);
                let lower_right = self.moment(index);
                for channel in 0..3 {
                    let window = upper_left[channel]
                        .combine(upper_right[channel])
                        .combine(lower_left[channel])
                        .combine(lower_right[channel]);
                    self.sum += window.ssim();
                }
            }
            self.next += 1;
        }
    }

    pub(super) fn finish(&self) -> Option<f64> {
        if self.next != self.columns * self.rows {
            return None;
        }
        let score = self.sum / (3 * (self.columns - 1) * (self.rows - 1)) as f64;
        score.is_finite().then_some(score)
    }
}

#[derive(Clone, Copy, Default)]
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
struct Pixel {
    luma: u8,
    u_sum: i64,
    v_sum: i64,
    original: [u8; 3],
    baseline: [u8; 3],
}

// One macroblock can touch at most a 32x32 metric-pixel cache and 7x7
// windows. Candidate updates scatter changed pixels to at most four windows
// each. UV influence lies in [MB-4, MB+20); aligned stride-4 window starts
// range from MB-8 through MB+16, giving cached samples [MB-8, MB+24).
// Clipped edges and minimum-8 metric dimensions only shrink that region.
// The single-edit cache is built after syntax/frontier checks; the bounded
// joint search also uses it for private full-tile trials.
pub(super) struct LocalCache {
    direct: bool,
    x0: usize,
    y0: usize,
    wx0: usize,
    wy0: usize,
    horizontal: [Axis; 32],
    vertical: [Axis; 32],
    pixels: [Pixel; 32 * 32],
    baseline: [[Moment; 3]; 7 * 7],
}

const _: () = assert!(
    std::mem::size_of::<LocalCache>()
        + std::mem::size_of::<[[Moment; 3]; 7 * 7]>()
        + std::mem::size_of::<[[Moment; 3]; 8 + 3]>()
        <= 64 * 1024
);

impl LocalCache {
    pub(super) fn new(frame: &Frame<'_>) -> Self {
        Self::build(frame, true, |h, v| frame.paired_chroma_sum(h, v))
    }

    #[cfg(test)]
    fn new_scalar(frame: &Frame<'_>) -> Self {
        Self::build(frame, false, |h, v| {
            (frame.chroma_sum(0, h, v), frame.chroma_sum(1, h, v))
        })
    }

    fn build(
        frame: &Frame<'_>,
        share_direct: bool,
        mut chroma_sum: impl FnMut(Axis, Axis) -> (i64, i64),
    ) -> Self {
        let bounds = frame.chroma_footprint(frame.mx * 16, frame.my * 16, 16);
        let windows = intersecting_windows(frame, bounds)
            .or_else(|| {
                // A tail tile admitted by the joint search can be invisible to
                // the direct metric. Its score is zero; preserve the old cache
                // construction contract for that otherwise valid descriptor.
                intersecting_windows(
                    frame,
                    frame.footprint_with_halo(frame.mx * 16, frame.my * 16, 16, 4),
                )
            })
            .expect("rate-qualified visible window");
        let x0 = windows.x0 * 4;
        let y0 = windows.y0 * 4;
        let right = (windows.x1 - 1) * 4 + 8;
        let bottom = (windows.y1 - 1) * 4 + 8;
        assert!(right - x0 <= 32 && bottom - y0 <= 32);
        assert!(windows.x1 - windows.x0 <= 7 && windows.y1 - windows.y0 <= 7);
        let direct = frame.height.is_multiple_of(2);
        let mut cache = Self {
            direct: share_direct && direct && frame.width.min(frame.height) >= 8,
            x0,
            y0,
            wx0: windows.x0,
            wy0: windows.y0,
            horizontal: [Axis::single(0); 32],
            vertical: [Axis::single(0); 32],
            pixels: [Pixel::default(); 32 * 32],
            baseline: [[Moment::default(); 3]; 7 * 7],
        };
        if !cache.direct {
            for x in x0..right {
                cache.horizontal[x - x0] =
                    Axis::chroma(metric_sample(x, frame.width), frame.width, true, direct);
            }
            for y in y0..bottom {
                cache.vertical[y - y0] =
                    Axis::chroma(metric_sample(y, frame.height), frame.height, false, direct);
            }
        }
        let orig = frame.original.reader();
        if cache.direct {
            // The metric coordinates are unscaled and the window bounds are
            // multiples of four, so each aligned 2x2 group shares one UV pair.
            for y in (y0..bottom).step_by(2) {
                for x in (x0..right).step_by(2) {
                    let (u, v) = frame.baseline_uv_pair(x / 2, y / 2);
                    let u_sum = i64::from(u) << 24;
                    let v_sum = i64::from(v) << 24;
                    let chroma = chroma_terms(i32::from(u), i32::from(v));
                    for i in 0..4 {
                        let py = y + i / 2;
                        let px = x + i % 2;
                        let luma = frame.y(px, py);
                        cache.pixels[(py - y0) * 32 + px - x0] = Pixel {
                            luma,
                            u_sum,
                            v_sum,
                            original: orig.at(px, py),
                            baseline: render_from_terms(luma, chroma),
                        };
                    }
                }
            }
        } else {
            for y in y0..bottom {
                for x in x0..right {
                    let px = metric_sample(x, frame.width);
                    let py = metric_sample(y, frame.height);
                    let h = cache.horizontal[x - x0];
                    let v = cache.vertical[y - y0];
                    let luma = frame.y(px, py);
                    let (u_sum, v_sum) = chroma_sum(h, v);
                    cache.pixels[(y - y0) * 32 + x - x0] = Pixel {
                        luma,
                        u_sum,
                        v_sum,
                        original: orig.at(px, py),
                        baseline: render(luma, u_sum, v_sum),
                    };
                }
            }
        }
        // Four neighboring windows share a 4x4 block. Its moments contain only
        // integer sums, so combining the blocks preserves every baseline SSIM.
        let mut previous_row = [[Moment::default(); 3]; 8];
        let columns = (right - x0) / 4;
        for by in 0..(bottom - y0) / 4 {
            let mut left = [Moment::default(); 3];
            let mut upper_left = left;
            for (bx, above) in previous_row[..columns].iter_mut().enumerate() {
                let mut orig_samples = [[0u8; 16]; 3];
                let mut base_samples = [[0u8; 16]; 3];
                for dy in 0..4 {
                    let offset = (by * 4 + dy) * 32 + bx * 4;
                    for (dx, pixel) in cache.pixels[offset..offset + 4].iter().enumerate() {
                        let i = dy * 4 + dx;
                        for channel in 0..3 {
                            orig_samples[channel][i] = pixel.original[channel];
                            base_samples[channel][i] = pixel.baseline[channel];
                        }
                    }
                }
                let block = [
                    block_moment(&orig_samples[0], &base_samples[0]),
                    block_moment(&orig_samples[1], &base_samples[1]),
                    block_moment(&orig_samples[2], &base_samples[2]),
                ];
                if bx > 0 && by > 0 {
                    cache.baseline[(by - 1) * 7 + bx - 1] = std::array::from_fn(|c| {
                        upper_left[c]
                            .combine(above[c])
                            .combine(left[c])
                            .combine(block[c])
                    });
                }
                upper_left = std::mem::replace(above, block);
                left = block;
            }
        }
        cache
    }

    fn scatter_block_delta(
        deltas: &mut [[MomentDelta; 2]],
        w_cols: usize,
        windows: WindowRange,
        bx: usize,
        by: usize,
        block_delta: [MomentDelta; 2],
    ) {
        if block_delta[0].is_zero() && block_delta[1].is_zero() {
            return;
        }
        let wx0 = bx.saturating_sub(1).max(windows.x0);
        let wx1 = (bx + 1).min(windows.x1);
        let wy0 = by.saturating_sub(1).max(windows.y0);
        let wy1 = (by + 1).min(windows.y1);
        for wy in wy0..wy1 {
            let row = (wy - windows.y0) * w_cols;
            for wx in wx0..wx1 {
                let entry = &mut deltas[row + wx - windows.x0];
                entry[0].add_assign(block_delta[0]);
                entry[1].add_assign(block_delta[1]);
            }
        }
    }

    fn sum_delta_gain(
        &self,
        deltas: &[[MomentDelta; 2]],
        w_cols: usize,
        windows: WindowRange,
        channels: [usize; 2],
    ) -> f64 {
        let mut gain = 0.0;
        for wy in windows.y0..windows.y1 {
            let delta_row = (wy - windows.y0) * w_cols;
            let base_row = (wy - self.wy0) * 7;
            for wx in windows.x0..windows.x1 {
                let delta = deltas[delta_row + wx - windows.x0];
                let base = &self.baseline[base_row + wx - self.wx0];
                for i in 0..2 {
                    if !delta[i].is_zero() {
                        let ch = channels[i];
                        gain += delta[i].apply(base[ch]).ssim() - base[ch].ssim();
                    }
                }
            }
        }
        gain
    }

    // Return the unnormalized sum over affected windows and all three RGB
    // components. The frame-wide 3*nx*ny divisor is a shared positive factor
    // for every trial and must not vary with the affected-window count.
    pub(super) fn score(
        &self,
        frame: &Frame<'_>,
        change: Change<'_>,
        bounds: (usize, usize, usize, usize),
    ) -> f64 {
        let Some(windows) = intersecting_windows(frame, bounds) else {
            return 0.0;
        };
        let (left, right, top, bottom) = metric_bounds(frame, bounds);
        // The final incomplete metric tail has no window and is absent from
        // the cache. Only visit metric pixels covered by an impacted window.
        let left = left.max(windows.x0 * 4);
        let right = right.min((windows.x1 - 1) * 4 + 8);
        let top = top.max(windows.y0 * 4);
        let bottom = bottom.min((windows.y1 - 1) * 4 + 8);
        let w_cols = windows.x1 - windows.x0;
        let w_rows = windows.y1 - windows.y0;
        // For unscaled direct chroma the 8x8 footprint starts at a multiple
        // of eight. Window clipping can only remove pixels from this patch.
        let direct = self.direct && bounds == frame.affected(change.bx, change.by);
        // Changing U leaves red untouched. Changing V leaves blue untouched.
        let channels = if change.plane == 0 { [1, 2] } else { [0, 1] };
        let accumulate = |deltas: &mut [[MomentDelta; 2]]| {
            let bx_start = left / 4;
            let bx_end = (right - 1) / 4 + 1;
            let by_start = top / 4;
            let by_end = (bottom - 1) / 4 + 1;
            if direct {
                let tile = if change.plane == 0 {
                    frame.tile_u
                } else {
                    frame.tile_v
                };
                let [c0, c1] = channels;
                for by in by_start..by_end {
                    let y_lo = (by * 4).max(top);
                    let y_hi = (by * 4 + 4).min(bottom);
                    for bx in bx_start..bx_end {
                        let x_lo = (bx * 4).max(left);
                        let x_hi = (bx * 4 + 4).min(right);
                        let mut block_delta = [MomentDelta::default(); 2];
                        for uy in (y_lo / 2)..=((y_hi - 1) / 2) {
                            let qy0 = (uy * 2).max(y_lo);
                            let qy1 = (uy * 2 + 2).min(y_hi);
                            for ux in (x_lo / 2)..=((x_hi - 1) / 2) {
                                let old = tile[(uy % 8) * 8 + (ux % 8)];
                                let new = change.patch[(uy % 4) * 4 + (ux % 4)];
                                if new == old {
                                    continue;
                                }
                                let qx0 = (ux * 2).max(x_lo);
                                let qx1 = (ux * 2 + 2).min(x_hi);
                                let first = self.pixels[(qy0 - self.y0) * 32 + qx0 - self.x0];
                                let (term0, term1) = if change.plane == 0 {
                                    let u = i32::from(new) - 128;
                                    let v = (first.v_sum >> 24) as i32 - 128;
                                    (-25675 * u - 53279 * v, 132201 * u)
                                } else {
                                    let u = (first.u_sum >> 24) as i32 - 128;
                                    let v = i32::from(new) - 128;
                                    (104597 * v, -25675 * u - 53279 * v)
                                };
                                for py in qy0..qy1 {
                                    let row_off = (py - self.y0) * 32;
                                    for px in qx0..qx1 {
                                        let pixel = self.pixels[row_off + (px - self.x0)];
                                        let rounded_y =
                                            76309 * (i32::from(pixel.luma) - 16) + (1 << 15);
                                        let after0 =
                                            ((rounded_y + term0) >> 16).clamp(0, 255) as u8;
                                        let after1 =
                                            ((rounded_y + term1) >> 16).clamp(0, 255) as u8;
                                        if after0 != pixel.baseline[c0] {
                                            block_delta[0].add_replace(
                                                pixel.original[c0],
                                                pixel.baseline[c0],
                                                after0,
                                            );
                                        }
                                        if after1 != pixel.baseline[c1] {
                                            block_delta[1].add_replace(
                                                pixel.original[c1],
                                                pixel.baseline[c1],
                                                after1,
                                            );
                                        }
                                    }
                                }
                            }
                        }
                        Self::scatter_block_delta(deltas, w_cols, windows, bx, by, block_delta);
                    }
                }
            } else {
                let [c0, c1] = channels;
                for by in by_start..by_end {
                    let y_lo = (by * 4).max(top);
                    let y_hi = (by * 4 + 4).min(bottom);
                    for bx in bx_start..bx_end {
                        let x_lo = (bx * 4).max(left);
                        let x_hi = (bx * 4 + 4).min(right);
                        let mut block_delta = [MomentDelta::default(); 2];
                        for y in y_lo..y_hi {
                            let row_off = (y - self.y0) * 32;
                            let v_axis = self.vertical[y - self.y0];
                            for x in x_lo..x_hi {
                                let delta =
                                    frame.change_sum(self.horizontal[x - self.x0], v_axis, change);
                                if delta == 0 {
                                    continue;
                                }
                                let pixel = self.pixels[row_off + (x - self.x0)];
                                let sums = if change.plane == 0 {
                                    (pixel.u_sum + delta, pixel.v_sum)
                                } else {
                                    (pixel.u_sum, pixel.v_sum + delta)
                                };
                                let updated = render(pixel.luma, sums.0, sums.1);
                                if updated[c0] != pixel.baseline[c0] {
                                    block_delta[0].add_replace(
                                        pixel.original[c0],
                                        pixel.baseline[c0],
                                        updated[c0],
                                    );
                                }
                                if updated[c1] != pixel.baseline[c1] {
                                    block_delta[1].add_replace(
                                        pixel.original[c1],
                                        pixel.baseline[c1],
                                        updated[c1],
                                    );
                                }
                            }
                        }
                        Self::scatter_block_delta(deltas, w_cols, windows, bx, by, block_delta);
                    }
                }
            }
        };
        if w_cols * w_rows <= 9 {
            let mut deltas = [[MomentDelta::default(); 2]; 9];
            accumulate(&mut deltas[..w_cols * w_rows]);
            self.sum_delta_gain(&deltas[..w_cols * w_rows], w_cols, windows, channels)
        } else {
            let mut deltas = [[MomentDelta::default(); 2]; 49];
            accumulate(&mut deltas[..w_cols * w_rows]);
            self.sum_delta_gain(&deltas[..w_cols * w_rows], w_cols, windows, channels)
        }
    }

    #[cfg(test)]
    fn score_scalar(
        &self,
        frame: &Frame<'_>,
        change: Change<'_>,
        bounds: (usize, usize, usize, usize),
    ) -> f64 {
        let Some(windows) = intersecting_windows(frame, bounds) else {
            return 0.0;
        };
        let (left, right, top, bottom) = metric_bounds(frame, bounds);
        let left = left.max(windows.x0 * 4);
        let right = right.min((windows.x1 - 1) * 4 + 8);
        let top = top.max(windows.y0 * 4);
        let bottom = bottom.min((windows.y1 - 1) * 4 + 8);
        let direct = self.direct && bounds == frame.affected(change.bx, change.by);
        let tile = if change.plane == 0 {
            frame.tile_u
        } else {
            frame.tile_v
        };
        let mut trial = self.baseline;
        let channels = if change.plane == 0 { [1, 2] } else { [0, 1] };
        for y in top..bottom {
            for x in left..right {
                let pixel = self.pixels[(y - self.y0) * 32 + x - self.x0];
                let delta = if direct {
                    let old = tile[((y / 2) % 8) * 8 + (x / 2) % 8];
                    let new = change.patch[((y / 2) % 4) * 4 + (x / 2) % 4];
                    (i64::from(new) - i64::from(old)) << 24
                } else {
                    frame.change_sum(
                        self.horizontal[x - self.x0],
                        self.vertical[y - self.y0],
                        change,
                    )
                };
                if delta == 0 {
                    continue;
                }
                let sums = if change.plane == 0 {
                    (pixel.u_sum + delta, pixel.v_sum)
                } else {
                    (pixel.u_sum, pixel.v_sum + delta)
                };
                let updated = render(pixel.luma, sums.0, sums.1);
                if updated == pixel.baseline {
                    continue;
                }
                let wx0 = x.saturating_sub(7).div_ceil(4).max(windows.x0);
                let wx1 = (x / 4 + 1).min(windows.x1);
                let wy0 = y.saturating_sub(7).div_ceil(4).max(windows.y0);
                let wy1 = (y / 4 + 1).min(windows.y1);
                for wy in wy0..wy1 {
                    for wx in wx0..wx1 {
                        let index = (wy - self.wy0) * 7 + wx - self.wx0;
                        for channel in channels {
                            let a = i32::from(pixel.original[channel]);
                            let before = i32::from(pixel.baseline[channel]);
                            let after = i32::from(updated[channel]);
                            trial[index][channel].encoded += after - before;
                            trial[index][channel].encoded_sq += after * after - before * before;
                            trial[index][channel].cross += a * (after - before);
                        }
                    }
                }
            }
        }
        let mut gain = 0.0;
        for wy in windows.y0..windows.y1 {
            for wx in windows.x0..windows.x1 {
                let index = (wy - self.wy0) * 7 + wx - self.wx0;
                for channel in channels {
                    gain += trial[index][channel].ssim() - self.baseline[index][channel].ssim();
                }
            }
        }
        gain
    }

    // Score the complete U/V trial jointly. Replacing the baseline moments
    // once per rendered pixel retains chroma coupling and overlapping windows.
    pub(super) fn score_tiles(&self, frame: &Frame<'_>, u: &[u8; 64], v: &[u8; 64]) -> f64 {
        let bounds = frame.chroma_footprint(frame.mx * 16, frame.my * 16, 16);
        let Some(windows) = intersecting_windows(frame, bounds) else {
            return 0.0;
        };
        let right = (windows.x1 - 1) * 4 + 8;
        let bottom = (windows.y1 - 1) * 4 + 8;
        let mut trial = self.baseline;
        if self.direct {
            let x_tile = frame.mx * 8;
            let y_tile = frame.my * 8;
            for y in (self.y0..bottom).step_by(2) {
                let uy = y / 2;
                if uy < y_tile || uy >= y_tile + 8 {
                    continue;
                }
                for x in (self.x0..right).step_by(2) {
                    let ux = x / 2;
                    if ux < x_tile || ux >= x_tile + 8 {
                        continue;
                    }
                    let ti = (uy - y_tile) * 8 + (ux - x_tile);
                    if u[ti] == frame.tile_u[ti] && v[ti] == frame.tile_v[ti] {
                        continue;
                    }
                    let chroma = chroma_terms(i32::from(u[ti]), i32::from(v[ti]));
                    for py in y..y + 2 {
                        let wy0 = py.saturating_sub(7).div_ceil(4).max(windows.y0);
                        let wy1 = (py / 4 + 1).min(windows.y1);
                        let row_off = (py - self.y0) * 32;
                        for px in x..x + 2 {
                            let pixel = self.pixels[row_off + px - self.x0];
                            let updated = render_from_terms(pixel.luma, chroma);
                            if updated == pixel.baseline {
                                continue;
                            }
                            let wx0 = px.saturating_sub(7).div_ceil(4).max(windows.x0);
                            let wx1 = (px / 4 + 1).min(windows.x1);
                            for wy in wy0..wy1 {
                                for wx in wx0..wx1 {
                                    let index = (wy - self.wy0) * 7 + wx - self.wx0;
                                    for channel in 0..3 {
                                        let a = i32::from(pixel.original[channel]);
                                        let before = i32::from(pixel.baseline[channel]);
                                        let after = i32::from(updated[channel]);
                                        trial[index][channel].encoded += after - before;
                                        trial[index][channel].encoded_sq +=
                                            after * after - before * before;
                                        trial[index][channel].cross += a * (after - before);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        } else {
            for y in self.y0..bottom {
                for x in self.x0..right {
                    let pixel = self.pixels[(y - self.y0) * 32 + x - self.x0];
                    let h = self.horizontal[x - self.x0];
                    let vertical = self.vertical[y - self.y0];
                    let u_sum = pixel.u_sum + frame.tile_delta(0, h, vertical, u);
                    let v_sum = pixel.v_sum + frame.tile_delta(1, h, vertical, v);
                    let updated = render(pixel.luma, u_sum, v_sum);
                    if updated == pixel.baseline {
                        continue;
                    }
                    let wx0 = x.saturating_sub(7).div_ceil(4).max(windows.x0);
                    let wx1 = (x / 4 + 1).min(windows.x1);
                    let wy0 = y.saturating_sub(7).div_ceil(4).max(windows.y0);
                    let wy1 = (y / 4 + 1).min(windows.y1);
                    for wy in wy0..wy1 {
                        for wx in wx0..wx1 {
                            let index = (wy - self.wy0) * 7 + wx - self.wx0;
                            for channel in 0..3 {
                                let a = i32::from(pixel.original[channel]);
                                let before = i32::from(pixel.baseline[channel]);
                                let after = i32::from(updated[channel]);
                                trial[index][channel].encoded += after - before;
                                trial[index][channel].encoded_sq += after * after - before * before;
                                trial[index][channel].cross += a * (after - before);
                            }
                        }
                    }
                }
            }
        }
        let mut gain = 0.0;
        for wy in windows.y0..windows.y1 {
            for wx in windows.x0..windows.x1 {
                let index = (wy - self.wy0) * 7 + wx - self.wx0;
                for (updated, original) in trial[index].iter().zip(self.baseline[index].iter()) {
                    gain += updated.ssim() - original.ssim();
                }
            }
        }
        gain
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn direct_chroma_terms_match_scalar_for_all_yuv_bytes() {
        for u in 0..=255i32 {
            for v in 0..=255i32 {
                let chroma = chroma_terms(u, v);
                for y in 0..=255u8 {
                    assert_eq!(
                        render_from_terms(y, chroma),
                        render_scalar(y, i64::from(u) << 24, i64::from(v) << 24)
                    );
                }
            }
        }
    }

    #[test]
    fn completed_stream_matches_fresh_scalar_windows_and_checks_extents() {
        for (width, height) in [
            (1usize, 1usize),
            (5, 1),
            (7, 8),
            (9, 6),
            (2, 9),
            (1, 11),
            (8, 8),
            (7, 9),
            (11, 10),
            (11, 13),
            (15, 19),
            (17, 19),
            (33, 16),
            (48, 26),
            (49, 26),
        ] {
            let stride_y = width.div_ceil(16) * 16;
            let padded_h = height.div_ceil(16) * 16;
            let y: Vec<u8> = (0..stride_y * padded_h)
                .map(|at| (at * 41 + 29) as u8)
                .collect();
            let u: Vec<u8> = (0..stride_y * padded_h / 4)
                .map(|at| (at * 67 + 91) as u8)
                .collect();
            let v: Vec<u8> = (0..stride_y * padded_h / 4)
                .map(|at| (at * 53 + 117) as u8)
                .collect();
            for layout in [0, 1, 2, 3, 4] {
                let bpp = if layout == 4 { 3 } else { 4 };
                let stride = width * bpp + 3;
                let input: Vec<u8> = (0..stride * height)
                    .map(|at| (at * 71 + 13) as u8)
                    .collect();
                let original = Original {
                    pixels: &input,
                    stride,
                    layout,
                };
                assert!(CompleteFrame::checked(
                    width,
                    height,
                    stride_y,
                    original,
                    &y[..height - 1],
                    &u,
                    &v
                )
                .is_none());
                assert!(CompleteFrame::checked(
                    width,
                    height,
                    stride_y,
                    Original {
                        pixels: &input[..stride * (height - 1)],
                        stride,
                        layout
                    },
                    &y,
                    &u,
                    &v
                )
                .is_none());
                let frame =
                    CompleteFrame::checked(width, height, stride_y, original, &y, &u, &v).unwrap();
                for row in 0..height {
                    for col in 0..width {
                        let direct = height.is_multiple_of(2);
                        let h = Axis::chroma(col, width, true, direct);
                        let v_axis = Axis::chroma(row, height, false, direct);
                        assert_eq!(
                            paired_chroma_sum(h, v_axis, |x, y| {
                                let at = y * (frame.stride_y / 2) + x;
                                (frame.u[at], frame.v[at])
                            }),
                            (
                                frame.chroma_sum(frame.u, h, v_axis),
                                frame.chroma_sum(frame.v, h, v_axis)
                            ),
                            "sums {width}x{height} layout={layout} pixel={col},{row}"
                        );
                        assert_eq!(
                            frame.rendered(col, row),
                            frame.rendered_scalar(col, row),
                            "{width}x{height} layout={layout} pixel={col},{row}"
                        );
                    }
                }
                if width >= 8 && height >= 8 && height.is_multiple_of(2) {
                    for by in 0..height / 4 {
                        for bx in 0..width / 4 {
                            let left = bx * 4;
                            let top = by * 4;
                            let mut seen = [false; 16];
                            let mut direct = [Moment::default(); 3];
                            frame.visit_direct_metric_block(left, top, |x, y, rgb| {
                                assert!((left..left + 4).contains(&x));
                                assert!((top..top + 4).contains(&y));
                                let index = (y - top) * 4 + x - left;
                                assert!(!std::mem::replace(&mut seen[index], true));
                                assert_eq!(rgb, frame.rendered_scalar(x, y));
                                let source = original.at(x, y);
                                for channel in 0..3 {
                                    direct[channel].add(source[channel], rgb[channel]);
                                }
                            });
                            assert!(seen.into_iter().all(|pixel| pixel));
                            let mut scalar = [Moment::default(); 3];
                            for y in top..top + 4 {
                                for x in left..left + 4 {
                                    let source = original.at(x, y);
                                    let rgb = frame.rendered_scalar(x, y);
                                    for channel in 0..3 {
                                        scalar[channel].add(source[channel], rgb[channel]);
                                    }
                                }
                            }
                            assert_eq!(direct, scalar, "{width}x{height} layout={layout}");
                        }
                    }
                }
                let scalar = metric_ssim(
                    width,
                    height,
                    |x, y| original.at(x, y),
                    |x, y| frame.rendered_scalar(x, y),
                );
                let mut stream = CompleteScore::new(width, height).unwrap();
                while !stream.initialized() {
                    assert!(stream.initialize_chunk());
                }
                while stream.progress().0 < stream.progress().1 {
                    stream.advance(&frame);
                }
                assert_eq!(
                    stream.finish().unwrap().to_bits(),
                    scalar.to_bits(),
                    "{width}x{height} layout={layout}"
                );
                stream.reset();
                while stream.progress().0 < stream.progress().1 {
                    stream.advance(&frame);
                }
                assert_eq!(stream.finish().unwrap().to_bits(), scalar.to_bits());
            }
        }
    }

    #[test]
    fn completed_row_cache_max_axis_allocates_and_releases_in_bounded_chunks() {
        let mut score = CompleteScore::new(16_383, 1).unwrap();
        let mut total_capacity = score.moments.capacity() * std::mem::size_of::<Vec<[Moment; 3]>>();
        while !score.initialized() {
            let before = score.initialization_progress().0;
            assert!(score.initialize_chunk());
            assert!(score.initialization_progress().0 - before <= QUALITY_CHUNK_MOMENTS);
        }
        for chunk in &score.moments {
            let bytes = chunk.capacity() * std::mem::size_of::<[Moment; 3]>();
            assert!(bytes <= 64 * 1024);
            total_capacity += bytes;
        }
        assert!(total_capacity <= MAX_QUALITY_CACHE_BYTES);
        let mut previous = 0;
        while !score.release_one_chunk() {
            let done = score.release_progress().0;
            assert!(done - previous <= QUALITY_CHUNK_MOMENTS);
            previous = done;
        }
        assert!(score.release_progress().0 - previous <= QUALITY_CHUNK_MOMENTS);
        assert_eq!(score.release_progress().0, score.release_progress().1);
    }

    fn bytes(hex: &str) -> Vec<u8> {
        hex.as_bytes()
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
            .collect()
    }

    fn metric_ssim(
        width: usize,
        height: usize,
        mut source: impl FnMut(usize, usize) -> [u8; 3],
        mut encoded: impl FnMut(usize, usize) -> [u8; 3],
    ) -> f64 {
        let metric_w = width.max(8);
        let metric_h = height.max(8);
        let nx = (metric_w >> 2) - 1;
        let ny = (metric_h >> 2) - 1;
        let mut sum = 0.0;
        for wy in 0..ny {
            for wx in 0..nx {
                let mut moments = [Moment::default(); 3];
                for dy in 0..8 {
                    for dx in 0..8 {
                        let px = metric_sample(wx * 4 + dx, width);
                        let py = metric_sample(wy * 4 + dy, height);
                        let a = source(px, py);
                        let b = encoded(px, py);
                        for channel in 0..3 {
                            moments[channel].add(a[channel], b[channel]);
                        }
                    }
                }
                for moment in moments {
                    sum += moment.ssim();
                }
            }
        }
        sum / (3 * nx * ny) as f64
    }

    fn full_proxy_ssim(frame: &Frame<'_>, change: Option<Change<'_>>) -> f64 {
        metric_ssim(
            frame.width,
            frame.height,
            |x, y| frame.original.at(x, y),
            |x, y| frame.rendered(x, y, change),
        )
    }

    #[test]
    fn scalar_window_math_matches_frozen_ffmpeg_controls() {
        // RGB pairs and six-decimal All values are frozen FFmpeg 7.1.5
        // decode-free controls; no FFmpeg code or process enters production.
        for (width, height, a, b, expected) in [
            (1, 1, "070e15", "281a27", 0.669798),
            (5, 1, "070e1526194a45247f642fb4833ae9", "0d1a272c255c6e30916a3bc68946fb", 0.961307),
            (1, 11, "070e150e2b1815481b1c651e2382212a9f2431bc2738d92a3ff62d4613304d3033", "0d1a2714372a1b542d227130298e3315ab3637c8393ee53c45023f4c1f42533c45", 0.920340),
            (2, 9, "070e1526194a0e2b182d364d15481b3453501c651e3b7053238221428d562a9f2449aa5931bc2750c75c38d92a57e45f3ff62d5e0162", "0d1a272c255c14372a33425f1b542d3a5f62227130417c65298e336d996830ab364fb66b37c83956d36e3ee53c5df07145023f640d74", 0.960711),
        ] {
            let a = bytes(a);
            let b = bytes(b);
            let value = metric_ssim(width, height,
                |x, y| a[(y * width + x) * 3..][..3].try_into().unwrap(),
                |x, y| b[(y * width + x) * 3..][..3].try_into().unwrap(),
            );
            assert!((value - expected).abs() < 1e-6, "{width}x{height}: {value}");
        }
    }

    #[test]
    fn compact_moments_match_wide_arithmetic_at_the_window_limits() {
        let mut moment = Moment::default();
        for _ in 0..64 {
            moment.add(255, 255);
        }
        for changed in 0..=64i64 {
            let source = 64 * 255i64;
            let encoded = (64 - changed) * 255;
            let variance = 64 * encoded * 255 - encoded * encoded;
            let numerator = (2 * source * encoded + 416) as f64 * 235_963.0;
            let denominator =
                (source * source + encoded * encoded + 416) as f64 * (variance + 235_963) as f64;
            assert_eq!(moment.ssim(), (numerator / denominator) as f32 as f64);
            if changed < 64 {
                moment.replace(255, 255, 0);
            }
        }
    }

    #[test]
    fn negative_flat_and_omitted_tail_windows() {
        let mut flat = Moment::default();
        let mut opposite = Moment::default();
        for i in 0..64 {
            flat.add(73, 73);
            let a = if i < 32 { 0 } else { 255 };
            opposite.add(a, 255 - a);
        }
        assert_eq!(flat.ssim(), 1.0);
        assert!(opposite.ssim() < 0.0);
        assert_eq!(
            (0..8).map(|x| metric_sample(x, 5)).collect::<Vec<_>>(),
            [0, 0, 1, 2, 2, 3, 4, 4]
        );
        assert_eq!(
            (0..8).map(|x| metric_sample(x, 2)).collect::<Vec<_>>(),
            [0, 0, 0, 0, 1, 1, 1, 1]
        );
        let before = metric_ssim(2, 9, |_x, y| [y as u8; 3], |_x, y| [y as u8; 3]);
        let after = metric_ssim(
            2,
            9,
            |_x, y| [y as u8; 3],
            |_x, y| [if y == 8 { 255 } else { y as u8 }; 3],
        );
        assert_eq!(before, after);
        let before = metric_ssim(1, 11, |_x, y| [y as u8; 3], |_x, y| [y as u8; 3]);
        let after = metric_ssim(
            1,
            11,
            |_x, y| [y as u8; 3],
            |_x, y| [if y >= 8 { 255 } else { y as u8 }; 3],
        );
        assert_eq!(before, after);
    }

    #[test]
    fn paired_chroma_keeps_scalar_signed_tap_order_and_fast_path_guard() {
        let samples =
            |x: usize, y: usize| ((x * 37 + y * 53 + 11) as u8, (x * 71 + y * 19 + 223) as u8);
        let scalar = |plane: usize, h: Axis, v: Axis| {
            let mut sum = 0i64;
            for row in 0..v.len {
                for col in 0..h.len {
                    let (u, chroma_v) = samples(h.at[col], v.at[row]);
                    let value = if plane == 0 { u } else { chroma_v };
                    sum += i64::from(value) * i64::from(h.weight[col]) * i64::from(v.weight[row]);
                }
            }
            sum
        };
        for h_len in 1..=4 {
            for v_len in 1..=4 {
                let h = Axis {
                    at: [0, 1, 1, 3],
                    weight: [-512, 4096, 1024, -512],
                    len: h_len,
                };
                let v = Axis {
                    at: [3, 3, 1, 0],
                    weight: [4096, -384, 768, -384],
                    len: v_len,
                };
                let sums = paired_chroma_sum(h, v, samples);
                assert_eq!(sums, (scalar(0, h, v), scalar(1, h, v)));
            }
        }
        for (h_weight, v_weight) in [(4096, 4096), (4095, 4096), (4096, -4096)] {
            let mut h = Axis::single(3);
            let mut v = Axis::single(1);
            h.weight[0] = h_weight;
            v.weight[0] = v_weight;
            let mut calls = 0;
            let sums = paired_chroma_sum(h, v, |x, y| {
                calls += 1;
                samples(x, y)
            });
            assert_eq!(calls, 1);
            assert_eq!(sums, (scalar(0, h, v), scalar(1, h, v)));
        }
    }

    #[test]
    fn short_plane_phase_and_direct_height() {
        let horizontal: Vec<_> = (0..5)
            .map(|x| Axis::chroma(x, 5, true, false).at[0])
            .collect();
        assert_eq!(horizontal, [0, 0, 1, 2, 2]);
        let vertical: Vec<_> = (0..9)
            .map(|y| Axis::chroma(y, 9, false, true).at[0])
            .collect();
        assert_eq!(vertical, [0, 0, 1, 1, 2, 2, 3, 3, 4]);
        let regular = Axis::chroma(3, 9, false, false);
        assert!(regular.len > 1);
        assert_eq!(regular.weight[..regular.len].iter().sum::<i32>(), 4096);
        for dimension in 1..=128 {
            for pixel in 0..dimension {
                for horizontal in [false, true] {
                    let axis = Axis::chroma(pixel, dimension, horizontal, false);
                    assert!(axis.at[..axis.len]
                        .iter()
                        .all(|&sample| sample < dimension.div_ceil(2)));
                    assert_eq!(axis.weight[..axis.len].iter().sum::<i32>(), 4096);
                }
            }
        }
        for dimension in [1, 2, 3, 5, 9, 16_383] {
            for pixel in [0, 1, dimension / 2, dimension - 1] {
                if pixel >= dimension {
                    continue;
                }
                for horizontal in [false, true] {
                    let axis = Axis::chroma(pixel, dimension, horizontal, false);
                    assert!(axis.at[..axis.len]
                        .iter()
                        .all(|&sample| sample < dimension.div_ceil(2)));
                    assert_eq!(axis.weight[..axis.len].iter().sum::<i32>(), 4096);
                }
            }
        }
    }

    #[test]
    fn original_layout_and_stride() {
        let rgba = [10, 20, 30, 255, 99, 99, 40, 50, 60, 255, 99, 99];
        let bgra = [30, 20, 10, 255, 99, 99, 60, 50, 40, 255, 99, 99];
        assert_eq!(
            Original {
                pixels: &rgba,
                stride: 6,
                layout: 0
            }
            .at(0, 1),
            [40, 50, 60]
        );
        assert_eq!(
            Original {
                pixels: &bgra,
                stride: 6,
                layout: 1
            }
            .at(0, 1),
            [40, 50, 60]
        );
        assert_eq!(
            Original {
                pixels: &rgba,
                stride: 6,
                layout: 2
            }
            .at(0, 1),
            [40, 50, 60]
        );
        assert_eq!(
            Original {
                pixels: &bgra,
                stride: 6,
                layout: 3
            }
            .at(0, 1),
            [40, 50, 60]
        );
        let rgb = [10, 20, 30, 99, 40, 50, 60, 99];
        assert_eq!(
            Original {
                pixels: &rgb,
                stride: 4,
                layout: 4
            }
            .at(0, 1),
            [40, 50, 60]
        );
    }

    #[test]
    fn completed_rgb_squared_error_chunks_cover_layouts_strides_and_tails() {
        for (width, height) in [(1usize, 1usize), (5, 9), (17, 13), (33, 31)] {
            let padded_w = width.div_ceil(16) * 16;
            let padded_h = height.div_ceil(16) * 16;
            let y: Vec<u8> = (0..padded_w * padded_h)
                .map(|index| (index * 37 + 31) as u8)
                .collect();
            let u: Vec<u8> = (0..padded_w * padded_h / 4)
                .map(|index| (index * 17 + 89) as u8)
                .collect();
            let v: Vec<u8> = (0..padded_w * padded_h / 4)
                .map(|index| (index * 29 + 123) as u8)
                .collect();
            for layout in 0..=4 {
                let bpp = if layout == 4 { 3 } else { 4 };
                let stride = width * bpp + 5;
                let mut pixels = vec![42u8; stride * height];
                for row in 0..height {
                    for col in 0..width {
                        let rgb = [
                            (col * 31 + row * 7 + 11) as u8,
                            (col * 13 + row * 19 + 23) as u8,
                            (col * 3 + row * 43 + 47) as u8,
                        ];
                        let at = row * stride + col * bpp;
                        let stored = if layout == 1 || layout == 3 {
                            [rgb[2], rgb[1], rgb[0]]
                        } else {
                            rgb
                        };
                        pixels[at..at + 3].copy_from_slice(&stored);
                    }
                }
                let frame = CompleteFrame::checked(
                    width,
                    height,
                    padded_w,
                    Original {
                        pixels: &pixels,
                        stride,
                        layout,
                    },
                    &y,
                    &u,
                    &v,
                )
                .unwrap();
                let mut scalar = 0u64;
                for row in 0..height {
                    for col in 0..width {
                        let source = frame.original.at(col, row);
                        let rendered = frame.rendered_scalar(col, row);
                        for channel in 0..3 {
                            let difference =
                                i32::from(source[channel]) - i32::from(rendered[channel]);
                            scalar += (difference * difference) as u64;
                        }
                    }
                }
                let mut chunked = 0u64;
                let mut cursor = 0;
                while cursor < width * height {
                    let count = (width * height - cursor).min(17);
                    chunked += frame.squared_error_chunk(cursor, count);
                    cursor += count;
                }
                assert_eq!(chunked, scalar, "{width}x{height} layout={layout}");
            }
        }
    }

    #[test]
    fn cached_patch_delta_matches_full_local_render_and_halo() {
        let y = [128u8; 256];
        let uv = [128u8; 64];
        let mut u_tile = uv;
        for row in 0..4 {
            for col in 0..4 {
                u_tile[row * 8 + col] = 133;
            }
        }
        let original = [120u8; 16 * 16 * 3];
        let frame = Frame {
            width: 16,
            height: 11,
            stride_y: 16,
            original: Original {
                pixels: &original,
                stride: 16 * 3,
                layout: 4,
            },
            source_y: &y,
            source_u: &uv,
            source_v: &uv,
            reconstructed_y: &y,
            reconstructed_u: &uv,
            reconstructed_v: &uv,
            tile_y: &y,
            tile_u: &u_tile,
            tile_v: &uv,
            mx: 0,
            my: 0,
        };
        let patch = [129u8; 16];
        let change = Change {
            plane: 0,
            bx: 0,
            by: 0,
            patch: &patch,
        };
        let bounds = frame.affected(0, 0);
        assert_eq!(bounds, (0, 12, 0, 11));
        let cache = LocalCache::new(&frame);
        let cached = cache.score(&frame, change, bounds);
        let direct = full_proxy_ssim(&frame, Some(change)) - full_proxy_ssim(&frame, None);
        let global_windows = ((frame.width.max(8) >> 2) - 1) * ((frame.height.max(8) >> 2) - 1);
        assert!((cached / (3 * global_windows) as f64 - direct).abs() < 1e-9);
        let mut trial_u = u_tile;
        for row in 0..4 {
            trial_u[row * 8..row * 8 + 4].copy_from_slice(&patch[row * 4..row * 4 + 4]);
        }
        assert!((cache.score_tiles(&frame, &trial_u, &uv) - cached).abs() < 1e-9);
        let mut trial_v = uv;
        trial_v[0] = 74;
        trial_v[3 * 8 + 3] = 211;
        let joint = cache.score_tiles(&frame, &trial_u, &trial_v);
        let direct_joint = full_proxy_ssim(
            &Frame {
                tile_u: &trial_u,
                tile_v: &trial_v,
                ..frame
            },
            None,
        ) - full_proxy_ssim(&frame, None);
        assert!((joint / (3 * global_windows) as f64 - direct_joint).abs() < 1e-9);
        assert_ne!(cached, 0.0);
        let hidden = Frame {
            width: 1,
            height: 1,
            ..frame
        };
        let bounds = hidden.affected(1, 1);
        assert!(bounds.0 >= bounds.1 || bounds.2 >= bounds.3);
    }

    #[test]
    fn combined_tiles_match_full_rerender_at_tiny_tails_and_macroblock_edges() {
        for (width, height) in [
            (1usize, 1usize),
            (5, 1),
            (1, 11),
            (2, 9),
            (2, 8),
            (8, 2),
            (8, 8),
            (7, 9),
            (9, 8),
            (10, 10),
            (12, 12),
            (17, 18),
            (11, 13),
            (15, 19),
            (17, 17),
            (31, 31),
            (30, 18),
            (32, 32),
            (33, 35),
        ] {
            let padded_w = width.div_ceil(16) * 16;
            let padded_h = height.div_ceil(16) * 16;
            let uv_stride = padded_w / 2;
            let source_y: Vec<_> = (0..padded_w * padded_h)
                .map(|i| ((i * 29 + 41) % 256) as u8)
                .collect();
            let reconstructed_y: Vec<_> = (0..padded_w * padded_h)
                .map(|i| ((i * 47 + 71) % 256) as u8)
                .collect();
            let source_u: Vec<_> = (0..padded_w * padded_h / 4)
                .map(|i| ((i * 13 + 91) % 256) as u8)
                .collect();
            let source_v: Vec<_> = (0..padded_w * padded_h / 4)
                .map(|i| ((i * 23 + 123) % 256) as u8)
                .collect();
            let reconstructed_u: Vec<_> = (0..padded_w * padded_h / 4)
                .map(|i| ((i * 31 + 101) % 256) as u8)
                .collect();
            let reconstructed_v: Vec<_> = (0..padded_w * padded_h / 4)
                .map(|i| ((i * 19 + 149) % 256) as u8)
                .collect();
            for layout in 0..=4 {
                let bpp = if layout == 4 { 3 } else { 4 };
                let stride = width * bpp + 3;
                let mut original = vec![0; stride * height];
                for y in 0..height {
                    for x in 0..width {
                        let rgb = [
                            ((x * 53 + y * 7) % 256) as u8,
                            ((x * 11 + y * 31) % 256) as u8,
                            ((x * 17 + y * 19) % 256) as u8,
                        ];
                        let pixel = &mut original[y * stride + x * bpp..][..bpp];
                        if layout == 1 || layout == 3 {
                            pixel[..3].copy_from_slice(&[rgb[2], rgb[1], rgb[0]]);
                        } else {
                            pixel[..3].copy_from_slice(&rgb);
                        }
                    }
                }
                for my in 0..padded_h / 16 {
                    for mx in 0..padded_w / 16 {
                        let mut tile_y = [0; 256];
                        let mut tile_u = [0; 64];
                        let mut tile_v = [0; 64];
                        for row in 0..16 {
                            tile_y[row * 16..row * 16 + 16].copy_from_slice(
                                &reconstructed_y[(my * 16 + row) * padded_w + mx * 16..][..16],
                            );
                        }
                        for row in 0..8 {
                            tile_u[row * 8..row * 8 + 8].copy_from_slice(
                                &reconstructed_u[(my * 8 + row) * uv_stride + mx * 8..][..8],
                            );
                            tile_v[row * 8..row * 8 + 8].copy_from_slice(
                                &reconstructed_v[(my * 8 + row) * uv_stride + mx * 8..][..8],
                            );
                        }
                        for i in 0..64 {
                            tile_u[i] = tile_u[i].wrapping_add(17);
                            tile_v[i] = tile_v[i].wrapping_sub(29);
                        }
                        let frame = Frame {
                            width,
                            height,
                            stride_y: padded_w,
                            original: Original {
                                pixels: &original,
                                stride,
                                layout,
                            },
                            source_y: &source_y,
                            source_u: &source_u,
                            source_v: &source_v,
                            reconstructed_y: &reconstructed_y,
                            reconstructed_u: &reconstructed_u,
                            reconstructed_v: &reconstructed_v,
                            tile_y: &tile_y,
                            tile_u: &tile_u,
                            tile_v: &tile_v,
                            mx,
                            my,
                        };
                        for y in 0..height.div_ceil(2) {
                            for x in 0..width.div_ceil(2) {
                                assert_eq!(
                                    frame.baseline_uv_pair(x, y),
                                    (frame.uv(0, x, y, None), frame.uv(1, x, y, None)),
                                    "UV owner {width}x{height} MB={mx},{my} sample={x},{y}"
                                );
                            }
                        }
                        let direct = height.is_multiple_of(2);
                        for y in 0..height {
                            for x in 0..width {
                                let h = Axis::chroma(x, width, true, direct);
                                let v = Axis::chroma(y, height, false, direct);
                                assert_eq!(
                                    frame.paired_chroma_sum(h, v),
                                    (frame.chroma_sum(0, h, v), frame.chroma_sum(1, h, v)),
                                    "sums {width}x{height} MB={mx},{my} pixel={x},{y}"
                                );
                            }
                        }
                        for patch in 0..4 {
                            let bx = patch % 2;
                            let by = patch / 2;
                            let x = mx * 16 + bx * 8;
                            let y = my * 16 + by * 8;
                            let original = (
                                x.saturating_sub(4),
                                (x + 12).min(width),
                                y.saturating_sub(4),
                                (y + 12).min(height),
                            );
                            assert_eq!(
                                frame.admits_joint_patch(bx, by),
                                intersecting_windows(&frame, original).is_some()
                            );
                        }
                        if !(0..4).any(|patch| frame.has_affected_windows(patch % 2, patch / 2)) {
                            if (0..4).any(|patch| frame.admits_joint_patch(patch % 2, patch / 2)) {
                                let cache = LocalCache::new(&frame);
                                assert_eq!(cache.score_tiles(&frame, &[0; 64], &[255; 64]), 0.0);
                            }
                            continue;
                        }
                        let cache = LocalCache::new(&frame);
                        let scalar_cache = LocalCache::new_scalar(&frame);
                        assert_eq!(cache.baseline, scalar_cache.baseline);
                        // The cache stores only windows that can see this tile. Check the
                        // full original halo independently: a window excluded by the new
                        // direct footprint cannot sample even one chroma pixel in this tile.
                        let halo = (
                            (mx * 16).saturating_sub(4),
                            (mx * 16 + 20).min(width),
                            (my * 16).saturating_sub(4),
                            (my * 16 + 20).min(height),
                        );
                        let original_windows = intersecting_windows(&frame, halo).unwrap();
                        let bounds = frame.chroma_footprint(mx * 16, my * 16, 16);
                        let retained_windows = intersecting_windows(&frame, bounds).unwrap();
                        for wy in original_windows.y0..original_windows.y1 {
                            for wx in original_windows.x0..original_windows.x1 {
                                if (retained_windows.y0..retained_windows.y1).contains(&wy)
                                    && (retained_windows.x0..retained_windows.x1).contains(&wx)
                                {
                                    continue;
                                }
                                assert!(direct);
                                for py in wy * 4..wy * 4 + 8 {
                                    for px in wx * 4..wx * 4 + 8 {
                                        let sx = metric_sample(px, width) / 2;
                                        let sy = metric_sample(py, height) / 2;
                                        assert!(sx / 8 != mx || sy / 8 != my);
                                    }
                                }
                            }
                        }
                        for wy in retained_windows.y0..retained_windows.y1 {
                            for wx in retained_windows.x0..retained_windows.x1 {
                                let mut expected = [Moment::default(); 3];
                                for dy in 0..8 {
                                    for dx in 0..8 {
                                        let px = metric_sample(wx * 4 + dx, width);
                                        let py = metric_sample(wy * 4 + dy, height);
                                        let original = frame.original.at(px, py);
                                        let rendered = frame.rendered(px, py, None);
                                        for channel in 0..3 {
                                            expected[channel]
                                                .add(original[channel], rendered[channel]);
                                        }
                                    }
                                }
                                let index = (wy - cache.wy0) * 7 + wx - cache.wx0;
                                assert_eq!(cache.baseline[index], expected);
                            }
                        }
                        for (paired, scalar) in cache.pixels.iter().zip(scalar_cache.pixels.iter())
                        {
                            assert_eq!(
                                paired, scalar,
                                "cache {width}x{height} layout={layout} MB={mx},{my}"
                            );
                        }
                        assert_eq!(cache.score_tiles(&frame, &tile_u, &tile_v), 0.0);
                        let mut trial_u = tile_u;
                        let mut trial_v = tile_v;
                        for i in 0..64 {
                            if i % 7 == 0 {
                                trial_u[i] = trial_u[i].wrapping_add(67);
                            }
                            if i % 11 == 0 {
                                trial_v[i] = trial_v[i].wrapping_sub(83);
                            }
                        }
                        assert_eq!(
                            cache.score_tiles(&frame, &trial_u, &trial_v).to_bits(),
                            scalar_cache
                                .score_tiles(&frame, &trial_u, &trial_v)
                                .to_bits(),
                            "joint score {width}x{height} layout={layout} MB={mx},{my}"
                        );
                        let patch = std::array::from_fn(|i| 17 + 13 * i as u8);
                        for plane in 0..2 {
                            for by in 0..2 {
                                for bx in 0..2 {
                                    if !frame.has_affected_windows(bx, by) {
                                        continue;
                                    }
                                    let change = Change {
                                        plane,
                                        bx,
                                        by,
                                        patch: &patch,
                                    };
                                    let bounds = frame.affected(bx, by);
                                    assert_eq!(
                                        cache.score(&frame, change, bounds).to_bits(),
                                        scalar_cache.score(&frame, change, bounds).to_bits(),
                                        "patch score {width}x{height} layout={layout} MB={mx},{my} plane={plane} patch={bx},{by}"
                                    );
                                }
                            }
                        }
                        let count = ((width.max(8) >> 2) - 1) * ((height.max(8) >> 2) - 1);
                        let actual =
                            cache.score_tiles(&frame, &trial_u, &trial_v) / (3 * count) as f64;
                        let expected = full_proxy_ssim(
                            &Frame {
                                tile_u: &trial_u,
                                tile_v: &trial_v,
                                ..frame
                            },
                            None,
                        ) - full_proxy_ssim(&frame, None);
                        assert!(
                            (actual - expected).abs() < 1e-9,
                            "{width}x{height} layout={layout} MB={mx},{my}: {actual} != {expected}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn cached_delta_at_macroblock_edges_matches_full_render() {
        for (width, height) in [(17, 17), (31, 30), (31, 31), (32, 32)] {
            let source_y = [126u8; 32 * 32];
            let source_uv = [123u8; 16 * 16];
            let reconstructed_y = [131u8; 32 * 32];
            let reconstructed_uv = [135u8; 16 * 16];
            let tile_y = [128u8; 256];
            let tile_u = [127u8; 64];
            let tile_v = [129u8; 64];
            let original = [100u8; 32 * 32 * 3];
            let frame = Frame {
                width,
                height,
                stride_y: 32,
                original: Original {
                    pixels: &original,
                    stride: 32 * 3,
                    layout: 4,
                },
                source_y: &source_y,
                source_u: &source_uv,
                source_v: &source_uv,
                reconstructed_y: &reconstructed_y,
                reconstructed_u: &reconstructed_uv,
                reconstructed_v: &reconstructed_uv,
                tile_y: &tile_y,
                tile_u: &tile_u,
                tile_v: &tile_v,
                mx: 1,
                my: 1,
            };
            let cache = LocalCache::new(&frame);
            if width >= 31 {
                let first = intersecting_windows(&frame, frame.affected(0, 0)).unwrap();
                let last = intersecting_windows(&frame, frame.affected(1, 1)).unwrap();
                assert_ne!(
                    (first.x1 - first.x0) * (first.y1 - first.y0),
                    (last.x1 - last.x0) * (last.y1 - last.y0),
                );
            }
            let patch = std::array::from_fn(|index| 87 + (index * 7) as u8);
            for plane in 0..2 {
                for by in 0..2 {
                    for bx in 0..2 {
                        let change = Change {
                            plane,
                            bx,
                            by,
                            patch: &patch,
                        };
                        let bounds = frame.affected(bx, by);
                        let cached = cache.score(&frame, change, bounds);
                        let full =
                            full_proxy_ssim(&frame, Some(change)) - full_proxy_ssim(&frame, None);
                        let global_windows = ((width.max(8) >> 2) - 1) * ((height.max(8) >> 2) - 1);
                        assert!(
                            (cached / (3 * global_windows) as f64 - full).abs() < 1e-9,
                            "{width}x{height} plane={plane} block={bx},{by}: {cached} vs {full}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn metric_cache_matches_full_proxy_at_minimum_eight_and_tail_edges() {
        for (width, height) in [(1usize, 1usize), (2, 9), (5, 1), (1, 11), (4, 7), (13, 11)] {
            let padded_w = width.div_ceil(16) * 16;
            let padded_h = height.div_ceil(16) * 16;
            let source_y = vec![128u8; padded_w * padded_h];
            let source_uv = vec![128u8; padded_w * padded_h / 4];
            let reconstructed_y = vec![0u8; padded_w * padded_h];
            let reconstructed_uv = vec![0u8; padded_w * padded_h / 4];
            let tile_y = [128u8; 256];
            let mut tile_u = [128u8; 64];
            let tile_v = [128u8; 64];
            for y in 0..4 {
                for x in 0..4 {
                    tile_u[y * 8 + x] = 134;
                }
            }
            let stride = width * 3 + 3;
            let mut original = vec![0u8; stride * height];
            for y in 0..height {
                for x in 0..width {
                    let at = y * stride + x * 3;
                    original[at..at + 3].copy_from_slice(&[
                        ((x * 23 + y * 17 + 19) & 255) as u8,
                        ((x * 11 + y * 31 + 29) & 255) as u8,
                        ((x * 37 + y * 13 + 39) & 255) as u8,
                    ]);
                }
            }
            let frame = Frame {
                width,
                height,
                stride_y: padded_w,
                original: Original {
                    pixels: &original,
                    stride,
                    layout: 4,
                },
                source_y: &source_y,
                source_u: &source_uv,
                source_v: &source_uv,
                reconstructed_y: &reconstructed_y,
                reconstructed_u: &reconstructed_uv,
                reconstructed_v: &reconstructed_uv,
                tile_y: &tile_y,
                tile_u: &tile_u,
                tile_v: &tile_v,
                mx: 0,
                my: 0,
            };
            let cache = LocalCache::new(&frame);
            let patch = [121u8; 16];
            for plane in 0..2 {
                for by in 0..2 {
                    for bx in 0..2 {
                        if !frame.has_affected_windows(bx, by) {
                            continue;
                        }
                        let change = Change {
                            plane,
                            bx,
                            by,
                            patch: &patch,
                        };
                        let gain = cache.score(&frame, change, frame.affected(bx, by));
                        let full =
                            full_proxy_ssim(&frame, Some(change)) - full_proxy_ssim(&frame, None);
                        let nx = (width.max(8) >> 2) - 1;
                        let ny = (height.max(8) >> 2) - 1;
                        assert!(
                            (gain / (3 * nx * ny) as f64 - full).abs() < 1e-9,
                            "{width}x{height} plane={plane} block={bx},{by}: {gain} vs {full}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn seven_by_seven_window_and_thirty_two_pixel_cache_bound() {
        let tile_y = [0u8; 256];
        let tile_uv = [0u8; 64];
        for width in [1usize, 2, 5, 8, 9, 17, 31, 32, 373, 16_383] {
            for height in [1usize, 2, 9, 11, 17, 31, 32, 263, 16_383] {
                let mx_last = (width - 1) / 16;
                let my_last = (height - 1) / 16;
                for mx in [0, mx_last / 2, mx_last] {
                    for my in [0, my_last / 2, my_last] {
                        let frame = Frame {
                            width,
                            height,
                            stride_y: width.div_ceil(16) * 16,
                            original: Original {
                                pixels: &[],
                                stride: 0,
                                layout: 4,
                            },
                            source_y: &[],
                            source_u: &[],
                            source_v: &[],
                            reconstructed_y: &[],
                            reconstructed_u: &[],
                            reconstructed_v: &[],
                            tile_y: &tile_y,
                            tile_u: &tile_uv,
                            tile_v: &tile_uv,
                            mx,
                            my,
                        };
                        let union = (
                            (mx * 16).saturating_sub(4),
                            (mx * 16 + 20).min(width),
                            (my * 16).saturating_sub(4),
                            (my * 16 + 20).min(height),
                        );
                        let Some(windows) = intersecting_windows(&frame, union) else {
                            continue;
                        };
                        assert!(windows.x1 - windows.x0 <= 7);
                        assert!(windows.y1 - windows.y0 <= 7);
                        assert!((windows.x1 - windows.x0 - 1) * 4 + 8 <= 32);
                        assert!((windows.y1 - windows.y0 - 1) * 4 + 8 <= 32);
                        for by in 0..2 {
                            for bx in 0..2 {
                                if let Some(part) =
                                    intersecting_windows(&frame, frame.affected(bx, by))
                                {
                                    assert!(part.x0 >= windows.x0 && part.x1 <= windows.x1);
                                    assert!(part.y0 >= windows.y0 && part.y1 <= windows.y1);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn block_moment_matches_scalar_accumulation() {
        let source: [u8; 16] = std::array::from_fn(|i| ((i * 17 + 5) & 255) as u8);
        let encoded: [u8; 16] = std::array::from_fn(|i| (255 - (i * 13)) as u8);
        assert_eq!(
            block_moment(&source, &encoded),
            block_moment_scalar(&source, &encoded)
        );
    }

    #[test]
    fn local_cache_score_and_complete_squared_error_are_bit_identical_to_scalar() {
        for (width, height) in [(32usize, 32usize), (33, 32), (32, 31), (6, 6)] {
            let stride_y = width.div_ceil(16) * 16;
            let stride_uv = stride_y / 2;
            let height_padded = height.div_ceil(16) * 16;
            let len_y = stride_y * height_padded;
            let len_uv = stride_uv * (height_padded / 2);
            let orig: Vec<u8> = (0..width * height * 4)
                .map(|i| ((i * 31 + 19) & 255) as u8)
                .collect();
            let src_y: Vec<u8> = (0..len_y).map(|i| ((i * 17 + 3) & 255) as u8).collect();
            let src_u: Vec<u8> = (0..len_uv).map(|i| ((i * 23 + 71) & 255) as u8).collect();
            let src_v: Vec<u8> = (0..len_uv).map(|i| ((i * 41 + 11) & 255) as u8).collect();
            let rec_y: Vec<u8> = (0..len_y).map(|i| ((i * 19 + 5) & 255) as u8).collect();
            let rec_u: Vec<u8> = (0..len_uv).map(|i| ((i * 29 + 67) & 255) as u8).collect();
            let rec_v: Vec<u8> = (0..len_uv).map(|i| ((i * 43 + 13) & 255) as u8).collect();
            let tile_y: [u8; 256] = std::array::from_fn(|i| ((i * 7 + 40) & 255) as u8);
            let tile_u: [u8; 64] = std::array::from_fn(|i| ((i * 5 + 90) & 255) as u8);
            let tile_v: [u8; 64] = std::array::from_fn(|i| ((i * 11 + 140) & 255) as u8);
            let original = Original {
                pixels: &orig,
                stride: width * 4,
                layout: 0,
            };
            let mx = if width >= 32 { 1 } else { 0 };
            let my = if height >= 32 { 1 } else { 0 };
            let frame = Frame {
                width,
                height,
                stride_y,
                original,
                source_y: &src_y,
                source_u: &src_u,
                source_v: &src_v,
                reconstructed_y: &rec_y,
                reconstructed_u: &rec_u,
                reconstructed_v: &rec_v,
                tile_y: &tile_y,
                tile_u: &tile_u,
                tile_v: &tile_v,
                mx,
                my,
            };
            let cache = LocalCache::new(&frame);
            let patch: [u8; 16] = std::array::from_fn(|i| ((i * 19 + 120) & 255) as u8);
            for plane in 0..2 {
                for by in 0..2 {
                    for bx in 0..2 {
                        let change = Change {
                            plane,
                            bx,
                            by,
                            patch: &patch,
                        };
                        let bounds = frame.affected(bx, by);
                        let got = cache.score(&frame, change, bounds);
                        let exp = cache.score_scalar(&frame, change, bounds);
                        assert_eq!(
                            got.to_bits(),
                            exp.to_bits(),
                            "w={width} h={height} plane={plane} bx={bx} by={by}"
                        );
                    }
                }
            }
            let complete =
                CompleteFrame::checked(width, height, stride_y, original, &rec_y, &rec_u, &rec_v)
                    .unwrap();
            let total = width * height;
            for (start, count) in [(0, total), (1, total - 1), (3, (total / 2).max(1))] {
                assert_eq!(
                    complete.squared_error_chunk(start, count),
                    complete.squared_error_chunk_scalar(start, count),
                    "w={width} h={height} start={start} count={count}"
                );
            }
        }
    }
}
