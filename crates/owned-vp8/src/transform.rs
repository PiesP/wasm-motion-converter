// SPDX-License-Identifier: MIT AND BSD-3-Clause
// Copyright (c) 2026 PiesP
// Adapted forward transform arithmetic: Copyright (c) 2011 Google Inc.
// See ../LICENSE.libwebp and ../PATENTS.libwebp.
// VP8 integer transform rules: RFC 6386 sections 14.3-14.4.
// Forward transform scaling/rounding and its structure are adapted from
// libwebp 1.3.2 src/dsp/enc.c (Copyright 2011 Google Inc.; BSD-style license
// in libwebp COPYING, plus PATENTS). The inverse follows the RFC's normative
// decoder arithmetic, including signed arithmetic shifts. Preserve the
// upstream notice/license in the crate's provenance when integrating.

/// Transform a row-major 4x4 block of source-minus-predictor samples.
/// Each input must be in [-255, 255]. Output is in natural coefficient order.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn forward(residual: &[i16; 16]) -> [i32; 16] {
    let mut intermediate = [0i32; 16];
    let mut output = [0i32; 16];
    for row in 0..4 {
        let d0 = i32::from(residual[row * 4]);
        let d1 = i32::from(residual[row * 4 + 1]);
        let d2 = i32::from(residual[row * 4 + 2]);
        let d3 = i32::from(residual[row * 4 + 3]);
        let a0 = d0 + d3;
        let a1 = d1 + d2;
        let a2 = d1 - d2;
        let a3 = d0 - d3;
        intermediate[row * 4] = (a0 + a1) * 8;
        intermediate[row * 4 + 1] = (a2 * 2217 + a3 * 5352 + 1812) >> 9;
        intermediate[row * 4 + 2] = (a0 - a1) * 8;
        intermediate[row * 4 + 3] = (a3 * 2217 - a2 * 5352 + 937) >> 9;
    }
    for column in 0..4 {
        let a0 = intermediate[column] + intermediate[12 + column];
        let a1 = intermediate[4 + column] + intermediate[8 + column];
        let a2 = intermediate[4 + column] - intermediate[8 + column];
        let a3 = intermediate[column] - intermediate[12 + column];
        output[column] = (a0 + a1 + 7) >> 4;
        output[4 + column] = ((a2 * 2217 + a3 * 5352 + 12000) >> 16) + i32::from(a3 != 0);
        output[8 + column] = (a0 - a1 + 7) >> 4;
        output[12 + column] = (a3 * 2217 - a2 * 5352 + 51000) >> 16;
    }
    output
}

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
pub(crate) fn patch_ssd(source: &[u8; 16], patch: &[u8; 16]) -> u64 {
    source
        .iter()
        .zip(patch)
        .map(|(&a, &b)| u64::from(a.abs_diff(b)).pow(2))
        .sum()
}

/// Transform a packed row-major 4x4 source and predictor into natural-order coefficients.
#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
pub(crate) fn forward_predicted(source: &[u8; 16], predictor: &[u8; 16]) -> [i32; 16] {
    let residual = core::array::from_fn(|i| i16::from(source[i]) - i16::from(predictor[i]));
    forward(&residual)
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[allow(unused_imports)]
pub(crate) use simd::{
    add_dc_patch, add_residual_patch, dequantize_inverse_add_v128, forward_predicted,
    forward_predicted_v128, inverse, inverse_add_patch, load_u8x16, patch_ssd, patch_ssd_v128,
    store_u8x16,
};

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
pub(crate) fn inverse_add_patch(coefficients: &[i32; 16], predictor: &[u8; 16]) -> [u8; 16] {
    let residual = inverse(coefficients);
    add_residual_patch(predictor, &residual)
}

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
pub(crate) fn add_dc_patch(predictor: &[u8; 16], dc: i16) -> [u8; 16] {
    let dc = i32::from(dc);
    core::array::from_fn(|i| (i32::from(predictor[i]) + dc).clamp(0, 255) as u8)
}

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
pub(crate) fn add_residual_patch(predictor: &[u8; 16], residual: &[i16; 16]) -> [u8; 16] {
    core::array::from_fn(|i| (i32::from(predictor[i]) + i32::from(residual[i])).clamp(0, 255) as u8)
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
mod simd {
    use core::arch::wasm32::{
        i16x8, i16x8_add, i16x8_add_sat, i16x8_extract_lane, i16x8_narrow_i32x4, i16x8_shuffle,
        i16x8_splat, i16x8_sub, i32x4, i32x4_add, i32x4_dot_i16x8, i32x4_extend_high_i16x8,
        i32x4_extend_low_i16x8, i32x4_extract_lane, i32x4_mul, i32x4_ne, i32x4_shr, i32x4_shuffle,
        i32x4_splat, i32x4_sub, u16x8_extend_high_u8x16, u16x8_extend_low_u8x16,
        u32x4_extract_lane, u8x16_narrow_i16x8, v128, v128_and, v128_any_true, v128_load, v128_or,
        v128_store,
    };

    #[inline]
    pub(crate) fn load_u8x16(pixels: &[u8; 16]) -> v128 {
        // SAFETY: `pixels` is a valid 16-byte array; `v128_load` allows unaligned addresses.
        unsafe { v128_load(pixels.as_ptr().cast()) }
    }

    #[inline]
    pub(crate) fn store_u8x16(packed: v128) -> [u8; 16] {
        let mut out = [0u8; 16];
        // SAFETY: `out` is a valid 16-byte array; `v128_store` allows unaligned addresses.
        unsafe { v128_store(out.as_mut_ptr().cast(), packed) };
        out
    }

    #[cfg_attr(not(test), allow(dead_code))]
    #[inline]
    fn load_i16x8(slice: &[i16]) -> v128 {
        assert!(slice.len() >= 8);
        // SAFETY: `slice` has at least 8 `i16` elements (16 bytes); `v128_load` allows unaligned addresses.
        unsafe { v128_load(slice.as_ptr().cast()) }
    }

    #[inline]
    fn add_dc_patch_v128(p: v128, dc: i16) -> v128 {
        let d = i16x8_splat(dc);
        let lo = i16x8_add_sat(u16x8_extend_low_u8x16(p), d);
        let hi = i16x8_add_sat(u16x8_extend_high_u8x16(p), d);
        u8x16_narrow_i16x8(lo, hi)
    }

    /// Add a uniform signed DC residual to a 4x4 predictor with exact [0, 255] saturation.
    pub(crate) fn add_dc_patch(predictor: &[u8; 16], dc: i16) -> [u8; 16] {
        store_u8x16(add_dc_patch_v128(load_u8x16(predictor), dc))
    }

    /// Add a signed 4x4 residual to a predictor with exact [0, 255] saturation.
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn add_residual_patch(predictor: &[u8; 16], residual: &[i16; 16]) -> [u8; 16] {
        let p = load_u8x16(predictor);
        let lo = i16x8_add_sat(u16x8_extend_low_u8x16(p), load_i16x8(&residual[..8]));
        let hi = i16x8_add_sat(u16x8_extend_high_u8x16(p), load_i16x8(&residual[8..]));
        store_u8x16(u8x16_narrow_i16x8(lo, hi))
    }

    #[inline]
    fn mul_cos_vec(value: v128) -> v128 {
        i32x4_add(value, i32x4_shr(i32x4_mul(value, i32x4_splat(20091)), 16))
    }

    #[inline]
    fn mul_sin_vec(value: v128) -> v128 {
        i32x4_shr(i32x4_mul(value, i32x4_splat(35468)), 16)
    }

    #[inline]
    fn transpose4x4(r0: v128, r1: v128, r2: v128, r3: v128) -> (v128, v128, v128, v128) {
        let t0 = i32x4_shuffle::<0, 4, 1, 5>(r0, r1);
        let t1 = i32x4_shuffle::<2, 6, 3, 7>(r0, r1);
        let t2 = i32x4_shuffle::<0, 4, 1, 5>(r2, r3);
        let t3 = i32x4_shuffle::<2, 6, 3, 7>(r2, r3);
        (
            i32x4_shuffle::<0, 1, 4, 5>(t0, t2),
            i32x4_shuffle::<2, 3, 6, 7>(t0, t2),
            i32x4_shuffle::<0, 1, 4, 5>(t1, t3),
            i32x4_shuffle::<2, 3, 6, 7>(t1, t3),
        )
    }

    #[inline]
    fn load_i32x4(slice: &[i32]) -> v128 {
        assert!(slice.len() >= 4);
        // SAFETY: `slice` has at least 4 `i32` elements (16 bytes); `v128_load` allows unaligned addresses.
        unsafe { v128_load(slice.as_ptr().cast()) }
    }

    #[cfg_attr(not(test), allow(dead_code))]
    #[inline]
    fn extract_i16_4(vec: v128) -> [i16; 4] {
        [
            i32x4_extract_lane::<0>(vec) as i16,
            i32x4_extract_lane::<1>(vec) as i16,
            i32x4_extract_lane::<2>(vec) as i16,
            i32x4_extract_lane::<3>(vec) as i16,
        ]
    }

    #[inline]
    fn inverse_add_rows_v128(r0: v128, r1: v128, r2: v128, r3: v128, p: v128) -> v128 {
        let a = i32x4_add(r0, r2);
        let b = i32x4_sub(r0, r2);
        let c = i32x4_sub(mul_sin_vec(r1), mul_cos_vec(r3));
        let d = i32x4_add(mul_cos_vec(r1), mul_sin_vec(r3));
        let m0 = i32x4_add(a, d);
        let m1 = i32x4_add(b, c);
        let m2 = i32x4_sub(b, c);
        let m3 = i32x4_sub(a, d);

        let (c0, c1, c2, c3) = transpose4x4(m0, m1, m2, m3);
        let four = i32x4_splat(4);
        let a = i32x4_add(i32x4_add(c0, c2), four);
        let b = i32x4_add(i32x4_sub(c0, c2), four);
        let c = i32x4_sub(mul_sin_vec(c1), mul_cos_vec(c3));
        let d = i32x4_add(mul_cos_vec(c1), mul_sin_vec(c3));
        let (o0, o1, o2, o3) = transpose4x4(
            i32x4_shr(i32x4_add(a, d), 3),
            i32x4_shr(i32x4_add(b, c), 3),
            i32x4_shr(i32x4_sub(b, c), 3),
            i32x4_shr(i32x4_sub(a, d), 3),
        );
        let lo = i16x8_add_sat(u16x8_extend_low_u8x16(p), i16x8_narrow_i32x4(o0, o1));
        let hi = i16x8_add_sat(u16x8_extend_high_u8x16(p), i16x8_narrow_i32x4(o2, o3));
        u8x16_narrow_i16x8(lo, hi)
    }

    /// Fused dequantize + inverse DCT + saturating add directly in SIMD registers.
    #[inline]
    pub(crate) fn dequantize_inverse_add_v128(
        lo_i16: v128,
        hi_i16: v128,
        predictor: v128,
        dc_step: i32,
        ac_step: i32,
    ) -> v128 {
        if !v128_any_true(v128_or(lo_i16, hi_i16)) {
            return predictor;
        }
        let ac_lo = v128_and(lo_i16, i16x8(0, -1, -1, -1, -1, -1, -1, -1));
        if !v128_any_true(v128_or(ac_lo, hi_i16)) {
            let dc = i32::from(i16x8_extract_lane::<0>(lo_i16));
            return add_dc_patch_v128(predictor, ((dc * dc_step + 4) >> 3) as i16);
        }
        let ac_v = i32x4_splat(ac_step);
        let r0 = i32x4_mul(
            i32x4_extend_low_i16x8(lo_i16),
            i32x4(dc_step, ac_step, ac_step, ac_step),
        );
        let r1 = i32x4_mul(i32x4_extend_high_i16x8(lo_i16), ac_v);
        let r2 = i32x4_mul(i32x4_extend_low_i16x8(hi_i16), ac_v);
        let r3 = i32x4_mul(i32x4_extend_high_i16x8(hi_i16), ac_v);
        inverse_add_rows_v128(r0, r1, r2, r3, predictor)
    }

    /// Fused inverse DCT + saturating add onto a 4x4 predictor without
    /// extracting intermediate `i16` lanes through scalar registers.
    pub(crate) fn inverse_add_patch(coefficients: &[i32; 16], predictor: &[u8; 16]) -> [u8; 16] {
        if coefficients[1..] == [0; 15] {
            return add_dc_patch(predictor, ((coefficients[0] + 4) >> 3) as i16);
        }
        let r0 = load_i32x4(&coefficients[0..4]);
        let r1 = load_i32x4(&coefficients[4..8]);
        let r2 = load_i32x4(&coefficients[8..12]);
        let r3 = load_i32x4(&coefficients[12..16]);
        store_u8x16(inverse_add_rows_v128(r0, r1, r2, r3, load_u8x16(predictor)))
    }

    /// Decoder-equivalent SIMD inverse DCT matching RFC 6386 section 14.4 bit-for-bit.
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn inverse(coefficients: &[i32; 16]) -> [i16; 16] {
        if coefficients[1..] == [0; 15] {
            return [((coefficients[0] + 4) >> 3) as i16; 16];
        }
        let r0 = load_i32x4(&coefficients[0..4]);
        let r1 = load_i32x4(&coefficients[4..8]);
        let r2 = load_i32x4(&coefficients[8..12]);
        let r3 = load_i32x4(&coefficients[12..16]);

        // Vertical pass across all four columns simultaneously.
        let a = i32x4_add(r0, r2);
        let b = i32x4_sub(r0, r2);
        let c = i32x4_sub(mul_sin_vec(r1), mul_cos_vec(r3));
        let d = i32x4_add(mul_cos_vec(r1), mul_sin_vec(r3));
        let m0 = i32x4_add(a, d);
        let m1 = i32x4_add(b, c);
        let m2 = i32x4_sub(b, c);
        let m3 = i32x4_sub(a, d);

        // Transpose so horizontal rows become column lanes, then run the second pass.
        let (c0, c1, c2, c3) = transpose4x4(m0, m1, m2, m3);
        let four = i32x4_splat(4);
        let a = i32x4_add(i32x4_add(c0, c2), four);
        let b = i32x4_add(i32x4_sub(c0, c2), four);
        let c = i32x4_sub(mul_sin_vec(c1), mul_cos_vec(c3));
        let d = i32x4_add(mul_cos_vec(c1), mul_sin_vec(c3));
        let (o0, o1, o2, o3) = transpose4x4(
            i32x4_shr(i32x4_add(a, d), 3),
            i32x4_shr(i32x4_add(b, c), 3),
            i32x4_shr(i32x4_sub(b, c), 3),
            i32x4_shr(i32x4_sub(a, d), 3),
        );
        let [s0, s1, s2, s3] = [
            extract_i16_4(o0),
            extract_i16_4(o1),
            extract_i16_4(o2),
            extract_i16_4(o3),
        ];
        [
            s0[0], s0[1], s0[2], s0[3], s1[0], s1[1], s1[2], s1[3], s2[0], s2[1], s2[2], s2[3],
            s3[0], s3[1], s3[2], s3[3],
        ]
    }

    #[inline]
    fn pixel_lanes(pixels: &[u8; 16]) -> v128 {
        load_u8x16(pixels)
    }

    #[inline]
    fn butterfly(lo: v128, hi: v128) -> (v128, v128) {
        // Pack each group of four adjacent samples as two opposing pairs.
        let near = i16x8_shuffle::<0, 1, 4, 5, 8, 9, 12, 13>(lo, hi);
        let far = i16x8_shuffle::<3, 2, 7, 6, 11, 10, 15, 14>(lo, hi);
        (i16x8_add(near, far), i16x8_sub(near, far))
    }

    #[inline]
    fn dot(pairs: v128, a: i16, b: i16) -> v128 {
        i32x4_dot_i16x8(pairs, i16x8(a, b, a, b, a, b, a, b))
    }

    #[inline]
    fn rounded(value: v128, bias: i32, shift: u32) -> v128 {
        i32x4_shr(i32x4_add(value, i32x4_splat(bias)), shift)
    }

    #[inline]
    fn residuals_v128(a: v128, b: v128) -> (v128, v128) {
        (
            i16x8_sub(u16x8_extend_low_u8x16(a), u16x8_extend_low_u8x16(b)),
            i16x8_sub(u16x8_extend_high_u8x16(a), u16x8_extend_high_u8x16(b)),
        )
    }

    #[inline]
    pub(crate) fn patch_ssd_v128(a: v128, b: v128) -> u64 {
        // Even the full sum is at most 16 * 255².
        let (lo, hi) = residuals_v128(a, b);
        let sum = i32x4_add(i32x4_dot_i16x8(lo, lo), i32x4_dot_i16x8(hi, hi));
        let pairs = i32x4_add(sum, i32x4_shuffle::<2, 3, 0, 1>(sum, sum));
        u64::from(u32x4_extract_lane::<0>(pairs) + u32x4_extract_lane::<1>(pairs))
    }

    pub(crate) fn patch_ssd(source: &[u8; 16], patch: &[u8; 16]) -> u64 {
        patch_ssd_v128(pixel_lanes(source), pixel_lanes(patch))
    }

    /// Evaluate the two passes of forward() directly on SIMD pixel vectors.
    #[inline]
    pub(crate) fn forward_predicted_v128(
        source: v128,
        predictor: v128,
    ) -> (v128, v128, v128, v128) {
        let (residual_lo, residual_hi) = residuals_v128(source, predictor);
        let (sums, differences) = butterfly(residual_lo, residual_hi);
        let column0 = dot(sums, 8, 8);
        let column1 = rounded(dot(differences, 5352, 2217), 1812, 9);
        let column2 = dot(sums, 8, -8);
        let column3 = rounded(dot(differences, 2217, -5352), 937, 9);

        // Horizontal coefficients are within ±8160, so narrowing and the next butterfly are exact.
        let columns01 = i16x8_narrow_i32x4(column0, column1);
        let columns23 = i16x8_narrow_i32x4(column2, column3);
        let (sums, differences) = butterfly(columns01, columns23);
        // The low half of each i32 lane contains a3. A true SIMD comparison is -1.
        let a3 = v128_and(differences, i32x4_splat(0xffff));
        let nonzero_a3 = i32x4_ne(a3, i32x4_splat(0));
        (
            rounded(dot(sums, 1, 1), 7, 4),
            i32x4_sub(rounded(dot(differences, 5352, 2217), 12000, 16), nonzero_a3),
            rounded(dot(sums, 1, -1), 7, 4),
            rounded(dot(differences, 2217, -5352), 51000, 16),
        )
    }

    /// Evaluate the two passes of forward() across four rows, then four columns.
    pub(crate) fn forward_predicted(source: &[u8; 16], predictor: &[u8; 16]) -> [i32; 16] {
        let (r0, r1, r2, r3) = forward_predicted_v128(pixel_lanes(source), pixel_lanes(predictor));
        let mut out = [0i32; 16];
        // SAFETY: `out` has 16 `i32`s (64 bytes); each `v128_store` writes 16 bytes at disjoint offsets.
        unsafe {
            v128_store(out.as_mut_ptr().cast(), r0);
            v128_store(out.as_mut_ptr().add(4).cast(), r1);
            v128_store(out.as_mut_ptr().add(8).cast(), r2);
            v128_store(out.as_mut_ptr().add(12).cast(), r3);
        }
        out
    }
}

#[cfg(any(test, not(all(target_arch = "wasm32", target_feature = "simd128"))))]
#[inline]
fn mul_cos(value: i32) -> i32 {
    value + ((value * 20091) >> 16)
}
#[cfg(any(test, not(all(target_arch = "wasm32", target_feature = "simd128"))))]
#[inline]
fn mul_sin(value: i32) -> i32 {
    (value * 35468) >> 16
}

/// Decoder-equivalent inverse DCT of dequantized natural-order coefficients.
/// Caller must keep coefficients within the VP8 signed 16-bit decode domain.
#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
pub(crate) fn inverse(coefficients: &[i32; 16]) -> [i16; 16] {
    if coefficients[1..] == [0; 15] {
        return [((coefficients[0] + 4) >> 3) as i16; 16];
    }
    inverse_scalar(coefficients)
}

#[cfg(any(test, not(all(target_arch = "wasm32", target_feature = "simd128"))))]
fn inverse_scalar(coefficients: &[i32; 16]) -> [i16; 16] {
    let mut intermediate = [0i32; 16];
    let mut output = [0i16; 16];
    for column in 0..4 {
        let a = coefficients[column] + coefficients[8 + column];
        let b = coefficients[column] - coefficients[8 + column];
        let c = mul_sin(coefficients[4 + column]) - mul_cos(coefficients[12 + column]);
        let d = mul_cos(coefficients[4 + column]) + mul_sin(coefficients[12 + column]);
        intermediate[column] = a + d;
        intermediate[4 + column] = b + c;
        intermediate[8 + column] = b - c;
        intermediate[12 + column] = a - d;
    }
    for row in 0..4 {
        let a = intermediate[row * 4] + intermediate[row * 4 + 2] + 4;
        let b = intermediate[row * 4] - intermediate[row * 4 + 2] + 4;
        let c = mul_sin(intermediate[row * 4 + 1]) - mul_cos(intermediate[row * 4 + 3]);
        let d = mul_cos(intermediate[row * 4 + 1]) + mul_sin(intermediate[row * 4 + 3]);
        output[row * 4] = ((a + d) >> 3) as i16;
        output[row * 4 + 1] = ((b + c) >> 3) as i16;
        output[row * 4 + 2] = ((b - c) >> 3) as i16;
        output[row * 4 + 3] = ((a - d) >> 3) as i16;
    }
    output
}

/// Transform the sixteen Y1 DC values for I16 Y2 coding.
pub(crate) fn forward_wht(dc: &[i16; 16]) -> [i32; 16] {
    let mut intermediate = [0i32; 16];
    let mut output = [0i32; 16];
    for row in 0..4 {
        let a0 = i32::from(dc[row * 4]) + i32::from(dc[row * 4 + 2]);
        let a1 = i32::from(dc[row * 4 + 1]) + i32::from(dc[row * 4 + 3]);
        let a2 = i32::from(dc[row * 4 + 1]) - i32::from(dc[row * 4 + 3]);
        let a3 = i32::from(dc[row * 4]) - i32::from(dc[row * 4 + 2]);
        intermediate[row * 4] = a0 + a1;
        intermediate[row * 4 + 1] = a3 + a2;
        intermediate[row * 4 + 2] = a3 - a2;
        intermediate[row * 4 + 3] = a0 - a1;
    }
    for column in 0..4 {
        let a0 = intermediate[column] + intermediate[8 + column];
        let a1 = intermediate[4 + column] + intermediate[12 + column];
        let a2 = intermediate[4 + column] - intermediate[12 + column];
        let a3 = intermediate[column] - intermediate[8 + column];
        output[column] = (a0 + a1) >> 1;
        output[4 + column] = (a3 + a2) >> 1;
        output[8 + column] = (a3 - a2) >> 1;
        output[12 + column] = (a0 - a1) >> 1;
    }
    output
}

/// Decoder-equivalent inverse WHT. Output replaces the sixteen Y1 DC terms.
pub(crate) fn inverse_wht(coefficients: &[i32; 16]) -> [i16; 16] {
    let mut intermediate = [0i32; 16];
    let mut output = [0i16; 16];
    for column in 0..4 {
        let a = coefficients[column] + coefficients[12 + column];
        let b = coefficients[4 + column] + coefficients[8 + column];
        let c = coefficients[4 + column] - coefficients[8 + column];
        let d = coefficients[column] - coefficients[12 + column];
        intermediate[column] = a + b;
        intermediate[4 + column] = c + d;
        intermediate[8 + column] = a - b;
        intermediate[12 + column] = d - c;
    }
    for row in 0..4 {
        let a = intermediate[row * 4] + intermediate[row * 4 + 3];
        let b = intermediate[row * 4 + 1] + intermediate[row * 4 + 2];
        let c = intermediate[row * 4 + 1] - intermediate[row * 4 + 2];
        let d = intermediate[row * 4] - intermediate[row * 4 + 3];
        output[row * 4] = ((a + b + 3) >> 3) as i16;
        output[row * 4 + 1] = ((c + d + 3) >> 3) as i16;
        output[row * 4 + 2] = ((a - b + 3) >> 3) as i16;
        output[row * 4 + 3] = ((d - c + 3) >> 3) as i16;
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flat_residual_scaling_and_signed_rounding() {
        assert_eq!(
            forward(&[0; 16]),
            [0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
        );
        let positive = forward(&[1; 16]);
        let negative = forward(&[-1; 16]);
        assert_eq!(positive, [8, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        assert_eq!(negative, [-8, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        assert_eq!(inverse(&positive), [1; 16]);
        assert_eq!(inverse(&negative), [-1; 16]);
    }

    #[test]
    fn forward_impulses_match_pinned_reference() {
        // Fixed 16-bit output digests from libwebp v1.3.2 FTransform_C for
        // one -255 and +255 spatial impulse at each position.
        const EXPECTED: [[u64; 2]; 16] = [
            [11456212188769334215, 6039701707063888640],
            [6770454192274475097, 15351978075580462750],
            [5374463807870203990, 12391651678336837877],
            [5156749290359901480, 9387583273461820639],
            [4510737023213948861, 15591590576390352071],
            [11520148050690776020, 17593044642127076649],
            [7214951821568060877, 7643008735349894200],
            [2938982222963260079, 15549758757271639225],
            [18233046123811038624, 15443798598297305275],
            [1372205952901399249, 9906825475370619779],
            [7953945332276782623, 16112557680216150333],
            [14664900241848198827, 12468594237662143588],
            [9917613853279730543, 4898839901669101417],
            [9390043801848473, 7358104425916605238],
            [15463324814277392426, 769910053866682497],
            [10386578159440463453, 17603643874427880435],
        ];
        for (position, expected) in EXPECTED.iter().enumerate() {
            for (sign_index, sign) in [-1, 1].into_iter().enumerate() {
                let mut residual = [0; 16];
                residual[position] = sign * 255;
                let mut digest = 14_695_981_039_346_656_037u64;
                for coefficient in forward(&residual) {
                    for byte in (coefficient as i16).to_le_bytes() {
                        digest = (digest ^ u64::from(byte)).wrapping_mul(1_099_511_628_211);
                    }
                }
                assert_eq!(
                    digest, expected[sign_index],
                    "position={position} sign={sign}"
                );
            }
        }
    }

    #[test]
    fn inverse_one_hot_ac_positions_and_signs() {
        // FNV-1a digests of signed 16-bit row-major residuals from the
        // independent RFC 6386 section 14.4 C reference, for coefficients
        // -16 and +16 at each AC position. This catches axis and rounding
        // mistakes without sharing the Rust inverse implementation.
        const EXPECTED: [[u64; 2]; 15] = [
            [12719866681707157813, 5228418471149615701],
            [10687822588658036341, 17144130092006571189],
            [11519289430436116949, 6431302460511676693],
            [4088411577132651709, 2278273449795158597],
            [1705626118999799704, 17781399052441955251],
            [17716114881058250773, 9458709246524937717],
            [16585892488421105448, 2985471607051477955],
            [6410680724173142069, 8730433076006585397],
            [1723839147067052997, 17991253501097343461],
            [10182005976193480597, 17782411823830347157],
            [11226292458673798517, 10530648315910138933],
            [4611984901957219261, 9007035053896991045],
            [9710579376356912072, 3346784918306224075],
            [4034149346014009877, 4427685009576296437],
            [16712378367958516608, 9608585079233243099],
        ];
        for index in 1..16 {
            for (sign_index, sign) in [-1, 1].into_iter().enumerate() {
                let mut coefficients = [0; 16];
                coefficients[index] = sign * 16;
                let mut digest = 14_695_981_039_346_656_037u64;
                for sample in inverse(&coefficients) {
                    for byte in sample.to_le_bytes() {
                        digest = (digest ^ u64::from(byte)).wrapping_mul(1_099_511_628_211);
                    }
                }
                assert_eq!(
                    digest,
                    EXPECTED[index - 1][sign_index],
                    "index={index} sign={sign}"
                );
            }
        }
    }

    #[test]
    fn inverse_dc_only_and_patch_addition_match_scalar() {
        assert_eq!(inverse(&[0; 16]), [0; 16]);
        for dc in [-32_767, -1000, -5, -4, -1, 0, 1, 3, 4, 5, 1000, 32_767] {
            let mut coeffs = [0; 16];
            coeffs[0] = dc;
            assert_eq!(inverse(&coeffs), inverse_scalar(&coeffs), "dc={dc}");
        }
        let predictor: [u8; 16] = core::array::from_fn(|i| (i * 17) as u8);
        let residual: [i16; 16] = [
            -32_768, -500, -255, -1, 0, 1, 200, 32_767, 32_760, -300, 128, -128, 10, -10, 255, -255,
        ];
        assert_eq!(
            add_residual_patch(&predictor, &residual),
            core::array::from_fn(
                |i| (i32::from(predictor[i]) + i32::from(residual[i])).clamp(0, 255) as u8
            )
        );
        for dc in [-32_768i16, -256, -1, 0, 1, 255, 32_767] {
            assert_eq!(
                add_dc_patch(&predictor, dc),
                core::array::from_fn(
                    |i| (i32::from(predictor[i]) + i32::from(dc)).clamp(0, 255) as u8
                )
            );
        }
    }

    #[test]
    fn inverse_matches_scalar_across_mixed_blocks() {
        let mut seed = 0x9e37_79b9_7f4a_7c15u64;
        for _ in 0..200 {
            let coeffs: [i32; 16] = core::array::from_fn(|_| {
                seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
                ((seed >> 48) as i32 % 8193) - 4096
            });
            assert_eq!(inverse(&coeffs), inverse_scalar(&coeffs));
        }
    }

    #[test]
    fn wht_dc_and_zero_known_answers() {
        assert_eq!(forward_wht(&[0; 16]), [0; 16]);
        assert_eq!(forward_wht(&[1; 16])[0], 8);
        assert_eq!(forward_wht(&[-1; 16])[0], -8);
        assert_eq!(inverse_wht(&[0; 16]), [0; 16]);
        assert_eq!(
            inverse_wht(&[8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
            [1; 16]
        );
    }
}
