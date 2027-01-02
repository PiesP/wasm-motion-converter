// SPDX-License-Identifier: MIT AND BSD-3-Clause
// Copyright (c) 2026 PiesP
// RFC 6386 section 14.1 AC lookup values, checked against the reference
// decoder's dequant_data.h, RFC 6386 section 20.3. See ../LICENSE.rfc6386.
// The method-4 quantizer parameters derive from libwebp commit
// 6c484cbf92e81a5673b24485ac02d211f69be5b7 (Copyright 2011 Google Inc.),
// src/enc/quant_enc.c, src/enc/vp8i_enc.h and src/dsp/enc.c.
// See ../LICENSE.libwebp and ../PATENTS.libwebp.
use crate::dc_quant::DC_QUANT;

pub(crate) const AC_QUANT: [i32; 128] = [
    4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28,
    29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52,
    53, 54, 55, 56, 57, 58, 60, 62, 64, 66, 68, 70, 72, 74, 76, 78, 80, 82, 84, 86, 88, 90, 92, 94,
    96, 98, 100, 102, 104, 106, 108, 110, 112, 114, 116, 119, 122, 125, 128, 131, 134, 137, 140,
    143, 146, 149, 152, 155, 158, 161, 164, 167, 170, 173, 177, 181, 185, 189, 193, 197, 201, 205,
    209, 213, 217, 221, 225, 229, 234, 239, 245, 249, 254, 259, 264, 269, 274, 279, 284,
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Plane {
    Y1,
    Y2,
    UV,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Deltas {
    pub y1_dc: i8,
    pub y2_dc: i8,
    pub y2_ac: i8,
    pub uv_dc: i8,
    pub uv_ac: i8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Steps {
    pub dc: i32,
    pub ac: i32,
}

/// Resolve the decoder's six VP8 dequantization factors for a qindex and
/// signed header deltas. The caller validates a base index in 0..=127.
pub(crate) fn steps(qindex: u8, deltas: Deltas, plane: Plane) -> Steps {
    let q = i32::from(qindex);
    let index = |delta: i8, max: i32| (q + i32::from(delta)).clamp(0, max) as usize;
    match plane {
        Plane::Y1 => Steps {
            dc: DC_QUANT[index(deltas.y1_dc, 127)],
            ac: AC_QUANT[index(0, 127)],
        },
        Plane::Y2 => Steps {
            dc: 2 * DC_QUANT[index(deltas.y2_dc, 127)],
            ac: ((AC_QUANT[index(deltas.y2_ac, 127)] * 101_581) >> 16).max(8),
        },
        Plane::UV => Steps {
            dc: DC_QUANT[index(deltas.uv_dc, 117)],
            ac: AC_QUANT[index(deltas.uv_ac, 127)],
        },
    }
}

/// Nearest signed coefficient, conservatively capped to the encoder's
/// 2047 level policy and the signed 16-bit dequantized coefficient domain.
pub(crate) fn quantize(value: i32, step: i32) -> i16 {
    debug_assert!(step > 0);
    let magnitude = value.unsigned_abs();
    let quantized = ((magnitude + (step as u32 / 2)) / step as u32)
        .min(2047)
        .min((i16::MAX as u32) / step as u32) as i16;
    if value < 0 {
        -quantized
    } else {
        quantized
    }
}

pub(crate) fn dequantize(value: i16, step: i32) -> i32 {
    i32::from(value) * step
}

const MAX_FAST_STEP: usize = 300;
const MAX_FAST_DIVIDEND: u64 = 4096 + (MAX_FAST_STEP as u64) / 2;

/// Compute `(multiplier, shift)` such that `((n * multiplier) >> shift) == n / step`
/// for all `n` in `0..=MAX_FAST_DIVIDEND`.
const fn make_recip(step: u32) -> (u32, u32) {
    let mut s = 16u32;
    loop {
        let m = (1u64 << s).div_ceil(step as u64);
        let rem = m * step as u64 - (1u64 << s);
        if rem * MAX_FAST_DIVIDEND < (1u64 << s) {
            return (m as u32, s);
        }
        s += 1;
    }
}

const FAST_RECIP: [(u32, u8, u16); MAX_FAST_STEP + 1] = {
    let mut table = [(0u32, 0u8, 0u16); MAX_FAST_STEP + 1];
    let mut step = 1usize;
    while step <= MAX_FAST_STEP {
        let (m, s) = make_recip(step as u32);
        let limit = 32_767u32 / step as u32;
        let limit = if limit < 2047 { limit } else { 2047 };
        table[step] = (m, s as u8, limit as u16);
        step += 1;
    }
    table
};

/// Fast exact division `(mag + step/2) / step` clamped to `min(2047, 32767 / step)`.
/// Falls back to scalar `quantize` outside `|value| <= 4096` or `step` outside `1..=300`.
#[inline]
pub(crate) fn quantize_fast(value: i32, step: i32) -> i16 {
    debug_assert!(step > 0);
    let mag = value.unsigned_abs();
    if mag <= 4096 && step > 0 && step as usize <= MAX_FAST_STEP {
        let (m, s, limit) = FAST_RECIP[step as usize];
        let n = mag + (step as u32 >> 1);
        let q = ((u64::from(n) * u64::from(m)) >> s) as u32;
        let q = q.min(u32::from(limit)) as i16;
        return if value < 0 { -q } else { q };
    }
    quantize(value, step)
}

pub(crate) fn quantize_block(coefficients: &[i32; 16], steps: Steps) -> [i16; 16] {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        use core::arch::wasm32::{v128_load, v128_store};
        // SAFETY: `coefficients` is 16 `i32`s (64 bytes); `v128_load` allows unaligned addresses.
        let (v0, v1, v2, v3) = unsafe {
            let ptr = coefficients.as_ptr();
            (
                v128_load(ptr.cast()),
                v128_load(ptr.add(4).cast()),
                v128_load(ptr.add(8).cast()),
                v128_load(ptr.add(12).cast()),
            )
        };
        let (lo, hi) = quantize_v128(v0, v1, v2, v3, steps);
        let mut output = [0i16; 16];
        // SAFETY: `output` is 16 `i16`s (32 bytes); `v128_store` allows unaligned addresses.
        unsafe {
            v128_store(output.as_mut_ptr().cast(), lo);
            v128_store(output.as_mut_ptr().add(8).cast(), hi);
        }
        return output;
    }
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    {
        let mut output = [0; 16];
        output[0] = quantize_fast(coefficients[0], steps.dc);
        for index in 1..16 {
            output[index] = quantize_fast(coefficients[index], steps.ac);
        }
        output
    }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline]
pub(crate) fn quantize_v128(
    v0: core::arch::wasm32::v128,
    v1: core::arch::wasm32::v128,
    v2: core::arch::wasm32::v128,
    v3: core::arch::wasm32::v128,
    steps: Steps,
) -> (core::arch::wasm32::v128, core::arch::wasm32::v128) {
    use core::arch::wasm32::{
        i16x8_narrow_i32x4, i16x8_replace_lane, i32x4_abs, i32x4_add, i32x4_extract_lane, i32x4_lt,
        i32x4_min, i32x4_neg, i32x4_splat, i64x2_extmul_high_u32x4, i64x2_extmul_low_u32x4,
        i64x2_shr, u32x4_gt, u32x4_shuffle, v128, v128_any_true, v128_bitselect, v128_load,
        v128_or, v128_store,
    };
    if steps.dc > 0
        && steps.ac > 0
        && (steps.dc as usize) <= MAX_FAST_STEP
        && (steps.ac as usize) <= MAX_FAST_STEP
    {
        let a0 = i32x4_abs(v0);
        let a1 = i32x4_abs(v1);
        let a2 = i32x4_abs(v2);
        let a3 = i32x4_abs(v3);
        let any_oob = v128_or(v128_or(a0, a1), v128_or(a2, a3));
        if !v128_any_true(u32x4_gt(any_oob, i32x4_splat(4096))) {
            let (m_ac, s_ac, lim_ac) = FAST_RECIP[steps.ac as usize];
            let half_ac = i32x4_splat((steps.ac as u32 >> 1) as i32);
            let recip_ac = i32x4_splat(m_ac as i32);
            let limit_ac = i32x4_splat(i32::from(lim_ac));
            let zero = i32x4_splat(0);
            let s_ac = u32::from(s_ac);
            let quant_quad = |val: v128, abs_val: v128| {
                let n = i32x4_add(abs_val, half_ac);
                let lo = i64x2_shr(i64x2_extmul_low_u32x4(n, recip_ac), s_ac);
                let hi = i64x2_shr(i64x2_extmul_high_u32x4(n, recip_ac), s_ac);
                let q = u32x4_shuffle::<0, 2, 4, 6>(lo, hi);
                let lvl = i32x4_min(q, limit_ac);
                v128_bitselect(i32x4_neg(lvl), lvl, i32x4_lt(val, zero))
            };
            let q0 = quant_quad(v0, a0);
            let q1 = quant_quad(v1, a1);
            let q2 = quant_quad(v2, a2);
            let q3 = quant_quad(v3, a3);
            let lo = i16x8_narrow_i32x4(q0, q1);
            let hi = i16x8_narrow_i32x4(q2, q3);
            let dc = quantize_fast(i32x4_extract_lane::<0>(v0), steps.dc);
            return (i16x8_replace_lane::<0>(lo, dc), hi);
        }
    }
    let mut coeffs = [0i32; 16];
    let mut output = [0i16; 16];
    // SAFETY: `coeffs` is 16 `i32`s (64 bytes); `v128_store` allows unaligned addresses.
    unsafe {
        let ptr = coeffs.as_mut_ptr();
        v128_store(ptr.cast(), v0);
        v128_store(ptr.add(4).cast(), v1);
        v128_store(ptr.add(8).cast(), v2);
        v128_store(ptr.add(12).cast(), v3);
    }
    output[0] = quantize_fast(coeffs[0], steps.dc);
    for index in 1..16 {
        output[index] = quantize_fast(coeffs[index], steps.ac);
    }
    // SAFETY: `output` is 16 `i16`s (32 bytes); `v128_load` allows unaligned addresses.
    unsafe {
        (
            v128_load(output.as_ptr().cast()),
            v128_load(output.as_ptr().add(8).cast()),
        )
    }
}

const MATRIX_PRECISION: u32 = 17;

#[derive(Clone, Copy)]
struct MatrixCoefficient {
    reciprocal: u32,
    bias: u32,
    level_limit: u32,
}

impl MatrixCoefficient {
    fn new(step: i32, weight: u32) -> Self {
        let step = step as u32;
        let reciprocal = (1 << MATRIX_PRECISION) / step;
        let bias = weight << (MATRIX_PRECISION - 8);
        Self {
            reciprocal,
            bias,
            level_limit: 2047.min(i16::MAX as u32 / step),
        }
    }

    fn quantize(self, value: i32, sharpen: u8) -> i16 {
        let magnitude = value.unsigned_abs() + u32::from(sharpen);
        // A full signed i32 coefficient is permitted by the owned scalar
        // contract. Use a wide product before the existing signed-level cap.
        let scaled = u64::from(magnitude) * u64::from(self.reciprocal) + u64::from(self.bias);
        let level = (scaled >> MATRIX_PRECISION).min(u64::from(self.level_limit)) as i16;
        if value < 0 {
            -level
        } else {
            level
        }
    }
}

pub(crate) struct Method4Matrix {
    dc: MatrixCoefficient,
    ac: MatrixCoefficient,
    sharpen: [u8; 16],
}

impl Method4Matrix {
    fn new(steps: Steps, plane: Plane) -> Self {
        let (dc_bias, ac_bias) = match plane {
            Plane::Y1 => (96, 110),
            Plane::Y2 => (96, 108),
            Plane::UV => (110, 115),
        };
        let sharpen = if plane == Plane::Y1 {
            // Natural order, as used by the transform. All luma AC weights
            // are at most 90 and all physical Y1 AC steps at most 284.
            [
                0, 30, 60, 90, 30, 60, 90, 90, 60, 90, 90, 90, 90, 90, 90, 90,
            ]
            .map(|weight| ((weight * steps.ac) >> 11) as u8)
        } else {
            [0; 16]
        };
        Self {
            dc: MatrixCoefficient::new(steps.dc, dc_bias),
            ac: MatrixCoefficient::new(steps.ac, ac_bias),
            sharpen,
        }
    }

    pub(crate) fn quantize_block(
        &self,
        coefficients: &[i32; 16],
        preserved_dc: Option<i16>,
    ) -> [i16; 16] {
        let mut levels = [0; 16];
        levels[0] = preserved_dc.unwrap_or_else(|| self.dc.quantize(coefficients[0], 0));
        for index in 1..16 {
            levels[index] = self.ac.quantize(coefficients[index], self.sharpen[index]);
        }
        levels
    }

    /// Tier 3 experiment: SIMD quantization for bounded [-4096, 4096] transform
    /// outputs. Falls back to the full-i32 scalar path outside that domain.
    pub(crate) fn quantize_transform_block(
        &self,
        coefficients: &[i32; 16],
        preserved_dc: Option<i16>,
    ) -> [i16; 16] {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            use core::arch::wasm32::{v128_load, v128_store};
            // SAFETY: `coefficients` is 16 `i32`s (64 bytes); `v128_load` allows unaligned addresses.
            let (v0, v1, v2, v3) = unsafe {
                let ptr = coefficients.as_ptr();
                (
                    v128_load(ptr.cast()),
                    v128_load(ptr.add(4).cast()),
                    v128_load(ptr.add(8).cast()),
                    v128_load(ptr.add(12).cast()),
                )
            };
            let (lo, hi) = self.quantize_v128(v0, v1, v2, v3, preserved_dc);
            let mut levels = [0i16; 16];
            // SAFETY: `levels` is 16 `i16`s (32 bytes); `v128_store` allows unaligned addresses.
            unsafe {
                v128_store(levels.as_mut_ptr().cast(), lo);
                v128_store(levels.as_mut_ptr().add(8).cast(), hi);
            }
            levels
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            self.quantize_block(coefficients, preserved_dc)
        }
    }

    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    #[inline]
    pub(crate) fn quantize_v128(
        &self,
        v0: core::arch::wasm32::v128,
        v1: core::arch::wasm32::v128,
        v2: core::arch::wasm32::v128,
        v3: core::arch::wasm32::v128,
        preserved_dc: Option<i16>,
    ) -> (core::arch::wasm32::v128, core::arch::wasm32::v128) {
        use core::arch::wasm32::{
            i16x8_narrow_i32x4, i16x8_replace_lane, i32x4, i32x4_abs, i32x4_add,
            i32x4_extract_lane, i32x4_lt, i32x4_min, i32x4_mul, i32x4_neg, i32x4_splat, u32x4_gt,
            u32x4_shr, v128_any_true, v128_bitselect, v128_load, v128_or, v128_store,
        };
        let a0 = i32x4_abs(v0);
        let a1 = i32x4_abs(v1);
        let a2 = i32x4_abs(v2);
        let a3 = i32x4_abs(v3);
        let any_oob = v128_or(v128_or(a0, a1), v128_or(a2, a3));
        if v128_any_true(u32x4_gt(any_oob, i32x4_splat(4096))) {
            let mut coeffs = [0i32; 16];
            // SAFETY: `coeffs` is 16 `i32`s (64 bytes); `v128_store` allows unaligned addresses.
            unsafe {
                let ptr = coeffs.as_mut_ptr();
                v128_store(ptr.cast(), v0);
                v128_store(ptr.add(4).cast(), v1);
                v128_store(ptr.add(8).cast(), v2);
                v128_store(ptr.add(12).cast(), v3);
            }
            let levels = self.quantize_block(&coeffs, preserved_dc);
            // SAFETY: `levels` is 16 `i16`s (32 bytes); `v128_load` allows unaligned addresses.
            return unsafe {
                (
                    v128_load(levels.as_ptr().cast()),
                    v128_load(levels.as_ptr().add(8).cast()),
                )
            };
        }
        let ac_recip = i32x4_splat(self.ac.reciprocal as i32);
        let ac_bias = i32x4_splat(self.ac.bias as i32);
        let ac_limit = i32x4_splat(self.ac.level_limit as i32);
        let zero = i32x4_splat(0);
        let quant_quad = |val: _, abs_val: _, s0: u8, s1: u8, s2: u8, s3: u8| {
            let mag = i32x4_add(
                abs_val,
                i32x4(i32::from(s0), i32::from(s1), i32::from(s2), i32::from(s3)),
            );
            let scaled = i32x4_add(i32x4_mul(mag, ac_recip), ac_bias);
            let lvl = i32x4_min(u32x4_shr(scaled, MATRIX_PRECISION), ac_limit);
            v128_bitselect(i32x4_neg(lvl), lvl, i32x4_lt(val, zero))
        };
        let s = &self.sharpen;
        let q0 = quant_quad(v0, a0, s[0], s[1], s[2], s[3]);
        let q1 = quant_quad(v1, a1, s[4], s[5], s[6], s[7]);
        let q2 = quant_quad(v2, a2, s[8], s[9], s[10], s[11]);
        let q3 = quant_quad(v3, a3, s[12], s[13], s[14], s[15]);
        let lo = i16x8_narrow_i32x4(q0, q1);
        let hi = i16x8_narrow_i32x4(q2, q3);
        let dc = preserved_dc.unwrap_or_else(|| self.dc.quantize(i32x4_extract_lane::<0>(v0), 0));
        (i16x8_replace_lane::<0>(lo, dc), hi)
    }
}

pub(crate) struct Method4Matrices {
    pub y1: Method4Matrix,
    pub y2: Method4Matrix,
    pub uv: Method4Matrix,
}

impl Method4Matrices {
    pub(crate) fn on_grid(qindex: u8, deltas: Deltas) -> Self {
        Self {
            y1: Method4Matrix::new(steps(qindex, deltas, Plane::Y1), Plane::Y1),
            y2: Method4Matrix::new(steps(qindex, deltas, Plane::Y2), Plane::Y2),
            uv: Method4Matrix::new(steps(qindex, deltas, Plane::UV), Plane::UV),
        }
    }
}

pub(crate) fn quantize_block_with_matrix(
    coefficients: &[i32; 16],
    steps: Steps,
    matrix: Option<&Method4Matrix>,
) -> [i16; 16] {
    match matrix {
        Some(matrix) => matrix.quantize_transform_block(coefficients, None),
        None => quantize_block(coefficients, steps),
    }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline]
pub(crate) fn quantize_v128_with_matrix(
    v0: core::arch::wasm32::v128,
    v1: core::arch::wasm32::v128,
    v2: core::arch::wasm32::v128,
    v3: core::arch::wasm32::v128,
    steps: Steps,
    matrix: Option<&Method4Matrix>,
) -> (core::arch::wasm32::v128, core::arch::wasm32::v128) {
    match matrix {
        Some(matrix) => matrix.quantize_v128(v0, v1, v2, v3, None),
        None => quantize_v128(v0, v1, v2, v3, steps),
    }
}

pub(crate) fn dequantize_block(coefficients: &[i16; 16], steps: Steps) -> [i32; 16] {
    let mut output = [0; 16];
    for (index, &coefficient) in coefficients.iter().enumerate() {
        output[index] = dequantize(coefficient, if index == 0 { steps.dc } else { steps.ac });
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    // Direct C arithmetic oracle, independent of precomputed thresholds.
    fn native_level(value: i32, step: i32, weight: u32, sharpen: u8) -> i16 {
        let q17 = 131_072u64;
        let reciprocal = q17 / step as u64;
        let scaled = (u64::from(value.unsigned_abs()) + u64::from(sharpen)) * reciprocal
            + (u64::from(weight) * 512);
        let bound = (32_767 / step as u64).min(2_047);
        let level = (scaled / q17).min(bound) as i16;
        if value < 0 {
            -level
        } else {
            level
        }
    }

    #[test]
    fn quantize_fast_matches_exact_division_over_all_steps() {
        for step in 1..=MAX_FAST_STEP as i32 {
            for value in -4096..=4096 {
                assert_eq!(
                    quantize_fast(value, step),
                    quantize(value, step),
                    "step={step} value={value}"
                );
            }
            // Also check boundary outside fast domain
            for value in [-4097, 4097, i32::MIN + 1, i32::MAX] {
                assert_eq!(quantize_fast(value, step), quantize(value, step));
            }
        }
    }

    #[test]
    fn method4_matrix_matches_native_bias_threshold_and_owned_limits() {
        let mut changed_from_nearest = 0;
        for (plane, dc_bias, ac_bias) in [
            (Plane::Y1, 96, 110),
            (Plane::Y2, 96, 108),
            (Plane::UV, 110, 115),
        ] {
            let frequency = [
                0, 30, 60, 90, 30, 60, 90, 90, 60, 90, 90, 90, 90, 90, 90, 90,
            ];
            for q in 0..=127 {
                let steps = steps(q, Deltas::default(), plane);
                let matrix = Method4Matrix::new(steps, plane);
                for (index, sharpening_weight) in frequency.into_iter().enumerate() {
                    let (step, bias) = if index == 0 {
                        (steps.dc, dc_bias)
                    } else {
                        (steps.ac, ac_bias)
                    };
                    let sharpen = if plane == Plane::Y1 {
                        ((sharpening_weight * step) >> 11) as u8
                    } else {
                        0
                    };
                    for value in (-2 * step..=2 * step).chain([i32::MIN, i32::MAX]) {
                        let mut values = [0; 16];
                        values[index] = value;
                        let chosen = matrix.quantize_block(&values, None)[index];
                        assert_eq!(chosen, native_level(value, step, bias, sharpen));
                        assert!(
                            i32::from(chosen).abs() <= 2047
                                && (i32::from(chosen) * step).abs() <= 32767
                        );
                        changed_from_nearest += usize::from(chosen != quantize(value, step));
                    }
                }
            }
        }
        assert!(changed_from_nearest > 0);
    }

    #[test]
    fn quantize_transform_block_matches_scalar_in_and_out_of_domain() {
        for plane in [Plane::Y1, Plane::Y2, Plane::UV] {
            for q in [0, 17, 55, 100, 127] {
                let s = steps(q, Deltas::default(), plane);
                let matrix = Method4Matrix::new(s, plane);
                let bounded: [i32; 16] = [
                    -4096, -4095, -512, -17, -1, 0, 1, 17, 255, 512, 1024, 2048, 3000, 4095, 4096,
                    -2048,
                ];
                assert_eq!(
                    matrix.quantize_transform_block(&bounded, None),
                    matrix.quantize_block(&bounded, None)
                );
                assert_eq!(
                    matrix.quantize_transform_block(&bounded, Some(-7)),
                    matrix.quantize_block(&bounded, Some(-7))
                );
                let out_of_domain: [i32; 16] = [
                    i32::MIN,
                    -4097,
                    4097,
                    i32::MAX,
                    0,
                    1,
                    -1,
                    4096,
                    -4096,
                    100,
                    -100,
                    200,
                    -200,
                    300,
                    -300,
                    400,
                ];
                assert_eq!(
                    matrix.quantize_transform_block(&out_of_domain, None),
                    matrix.quantize_block(&out_of_domain, None)
                );
            }
        }
    }

    #[test]
    fn method4_matrix_can_preserve_corrected_chroma_dc_alone() {
        let steps = Steps { dc: 40, ac: 40 };
        let matrix = Method4Matrix::new(steps, Plane::UV);
        let mut values = [-20; 16];
        values[15] = -21;
        let ordinary = matrix.quantize_block(&values, None);
        let retained = matrix.quantize_block(&values, Some(quantize(values[0], steps.dc)));
        assert_eq!((ordinary[0], retained[0]), (0, -1));
        assert_eq!(ordinary[1..], retained[1..]);
    }

    #[test]
    fn decoder_steps_match_boundaries_and_plane_rules() {
        assert_eq!(AC_QUANT.len(), 128);
        assert_eq!(AC_QUANT[0], 4);
        assert_eq!(AC_QUANT[55], 60);
        assert_eq!(AC_QUANT[127], 284);
        assert_eq!(
            steps(0, Deltas::default(), Plane::Y1),
            Steps { dc: 4, ac: 4 }
        );
        assert_eq!(
            steps(0, Deltas::default(), Plane::Y2),
            Steps { dc: 8, ac: 8 }
        );
        assert_eq!(
            steps(127, Deltas::default(), Plane::Y2),
            Steps { dc: 314, ac: 440 }
        );
        assert_eq!(
            steps(127, Deltas::default(), Plane::UV),
            Steps { dc: 132, ac: 284 }
        );
        assert_eq!(
            steps(
                0,
                Deltas {
                    uv_dc: -15,
                    ..Deltas::default()
                },
                Plane::UV
            )
            .dc,
            4
        );
        let negative_uv = Deltas {
            uv_dc: -7,
            uv_ac: -7,
            ..Deltas::default()
        };
        assert_eq!(
            steps(23, negative_uv, Plane::UV),
            Steps {
                dc: DC_QUANT[16],
                ac: AC_QUANT[16]
            }
        );
        assert_eq!(
            steps(0, negative_uv, Plane::UV),
            Steps {
                dc: DC_QUANT[0],
                ac: AC_QUANT[0]
            }
        );
    }

    #[test]
    fn signed_quantization_and_dc_ac_position() {
        assert_eq!(quantize(0, 10), 0);
        assert_eq!(quantize(4, 10), 0);
        assert_eq!(quantize(5, 10), 1);
        assert_eq!(quantize(-5, 10), -1);
        assert_eq!(quantize(i32::MAX, 284), 115);
        let mut source = [0; 16];
        source[0] = 11;
        source[1] = -11;
        let levels = quantize_block(&source, Steps { dc: 10, ac: 20 });
        assert_eq!(levels[0], 1);
        assert_eq!(levels[1], -1);
        assert_eq!(
            dequantize_block(&levels, Steps { dc: 10, ac: 20 })[..2],
            [10, -20]
        );
    }
}
