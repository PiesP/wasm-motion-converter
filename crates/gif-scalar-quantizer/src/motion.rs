// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

use core::arch::wasm32::{
    i8x16_swizzle, memory_size, u32x4, u32x4_add, u32x4_extract_lane, u32x4_mul, u32x4_shr,
    u32x4_splat, u8x16, u8x16_max, u8x16_min, u8x16_splat, v128, v128_and, v128_load, v128_store,
};

use crate::palette::{MOTION_SCRATCH_ALIGN, MOTION_SCRATCH_BYTES};
use crate::{input_start, motion_scratch_ptr, PAGE_BYTES};

const TILE_COLS: usize = 16;
const TILE_COUNT: usize = TILE_COLS * TILE_COLS;
const CHANNELS: usize = 3;
const OUT_LEN: usize = TILE_COUNT * CHANNELS;

// Layout in linear memory (18,688 bytes, zero struct padding):
//   sums:      [u32; 768] @ 0     (3,072 B)
//   counts:    [u32; 256] @ 3072  (1,024 B)
//   h_moments: [f64; 768] @ 4096  (6,144 B)
//   v_moments: [f64; 768] @ 10240 (6,144 B)
//   means:     [u8; 768]  @ 16384 (768 B)
//   minima:    [u8; 768]  @ 17152 (768 B)
//   maxima:    [u8; 768]  @ 17920 (768 B)
#[repr(C)]
struct MotionOut {
    sums: [u32; OUT_LEN],
    counts: [u32; TILE_COUNT],
    h_moments: [f64; OUT_LEN],
    v_moments: [f64; OUT_LEN],
    means: [u8; OUT_LEN],
    minima: [u8; OUT_LEN],
    maxima: [u8; OUT_LEN],
}

const _: () = assert!(
    core::mem::size_of::<MotionOut>() == 18_688
        && core::mem::align_of::<MotionOut>() <= MOTION_SCRATCH_ALIGN
        && core::mem::size_of::<MotionOut>() <= MOTION_SCRATCH_BYTES
);

#[no_mangle]
pub extern "C" fn motion_output_ptr() -> u32 {
    motion_scratch_ptr() as u32
}

#[inline(always)]
fn ceil_div16(v: usize) -> usize {
    (v + 15) >> 4
}

#[inline(always)]
fn round_div_u32(sum: u32, count: u32) -> u8 {
    let s = sum as u64;
    let c = count as u64;
    ((s * 2 + c) / (c * 2)) as u8
}

#[inline(always)]
fn hsum_u32x4(v: v128) -> u32 {
    u32x4_extract_lane::<0>(v)
        .wrapping_add(u32x4_extract_lane::<1>(v))
        .wrapping_add(u32x4_extract_lane::<2>(v))
        .wrapping_add(u32x4_extract_lane::<3>(v))
}

#[inline(always)]
fn clear_tile(out: &mut MotionOut, tile: usize) {
    let idx = tile * CHANNELS;
    out.counts[tile] = 0;
    out.sums[idx] = 0;
    out.sums[idx + 1] = 0;
    out.sums[idx + 2] = 0;
    out.h_moments[idx] = 0.0;
    out.h_moments[idx + 1] = 0.0;
    out.h_moments[idx + 2] = 0.0;
    out.v_moments[idx] = 0.0;
    out.v_moments[idx + 1] = 0.0;
    out.v_moments[idx + 2] = 0.0;
    out.means[idx] = 0;
    out.means[idx + 1] = 0;
    out.means[idx + 2] = 0;
    out.minima[idx] = 255;
    out.minima[idx + 1] = 255;
    out.minima[idx + 2] = 255;
    out.maxima[idx] = 0;
    out.maxima[idx + 1] = 0;
    out.maxima[idx + 2] = 0;
}

#[no_mangle]
pub extern "C" fn compute_motion(width: u32, height: u32, stride: u32) -> i32 {
    let w = width as usize;
    let h = height as usize;
    let s = stride as usize;
    if w == 0 || h == 0 || (s != 3 && s != 4) {
        return -1;
    }
    let Some(pixel_count) = w.checked_mul(h) else {
        return -1;
    };
    let Some(len) = pixel_count.checked_mul(s) else {
        return -1;
    };
    let offset = input_start();
    let Some(end) = offset.checked_add(len) else {
        return -1;
    };
    if end > memory_size::<0>() * PAGE_BYTES {
        return -2;
    }
    if w.checked_mul(TILE_COLS).and_then(|v| v.checked_add(15)).is_none()
        || h.checked_mul(TILE_COLS).and_then(|v| v.checked_add(15)).is_none()
    {
        return -1;
    }
    let pixels = unsafe { core::slice::from_raw_parts(offset as *const u8, len) };
    // SAFETY: PaletteScratch.prefix.sums is u64-aligned, synchronous-only
    // scratch larger than MotionOut, and every tile is fully overwritten below.
    let out = unsafe { &mut *motion_scratch_ptr().cast::<MotionOut>() };

    if s == 4 {
        compute_rgba_simd(pixels, w, h, out);
    } else {
        compute_rgb_simd(pixels, w, h, out);
    }
    0
}

#[inline(always)]
fn lane_dot_0123(v: v128) -> u64 {
    let mut lanes = [0u32; 4];
    unsafe { v128_store(lanes.as_mut_ptr() as *mut v128, v) };
    lanes[1] as u64 + lanes[2] as u64 * 2 + lanes[3] as u64 * 3
}

fn compute_rgba_simd(pixels: &[u8], w: usize, h: usize, out: &mut MotionOut) {
    let mask_ff = u32x4_splat(0xff);
    let lane_dx = u32x4(0, 1, 2, 3);
    let row_bytes = w * 4;

    for tile_row in 0..TILE_COLS {
        let top = ceil_div16(tile_row * h);
        let bottom = ceil_div16((tile_row + 1) * h);
        for tile_col in 0..TILE_COLS {
            let left = ceil_div16(tile_col * w);
            let right = ceil_div16((tile_col + 1) * w);
            let count = (bottom - top) * (right - left);
            let tile = tile_row * TILE_COLS + tile_col;
            if count == 0 {
                clear_tile(out, tile);
                continue;
            }
            out.counts[tile] = count as u32;
            let tw = right - left;
            let quads = tw >> 2;
            let tail_start = left + (quads << 2);

            let mut r_sum: u32 = 0;
            let mut g_sum: u32 = 0;
            let mut b_sum: u32 = 0;
            let mut r_x: u64 = 0;
            let mut g_x: u64 = 0;
            let mut b_x: u64 = 0;
            let mut r_y: u64 = 0;
            let mut g_y: u64 = 0;
            let mut b_y: u64 = 0;

            let mut v_min = u8x16_splat(255);
            let mut v_max = u8x16_splat(0);
            let mut r_min: u8 = 255;
            let mut g_min: u8 = 255;
            let mut b_min: u8 = 255;
            let mut r_max: u8 = 0;
            let mut g_max: u8 = 0;
            let mut b_max: u8 = 0;

            for y in top..bottom {
                let row_ptr = unsafe { pixels.as_ptr().add(y * row_bytes + left * 4) };
                let mut v_r_row = u32x4_splat(0);
                let mut v_g_row = u32x4_splat(0);
                let mut v_b_row = u32x4_splat(0);

                let (mut row_r, mut row_g, mut row_b);
                if quads <= 4096 {
                    let mut v_r_acc = u32x4_splat(0);
                    let mut v_g_acc = u32x4_splat(0);
                    let mut v_b_acc = u32x4_splat(0);
                    for q in 0..quads {
                        let v = unsafe { v128_load(row_ptr.add(q * 16) as *const v128) };
                        v_min = u8x16_min(v_min, v);
                        v_max = u8x16_max(v_max, v);
                        let r = v128_and(v, mask_ff);
                        let g = v128_and(u32x4_shr(v, 8), mask_ff);
                        let b = v128_and(u32x4_shr(v, 16), mask_ff);
                        v_r_row = u32x4_add(v_r_row, r);
                        v_g_row = u32x4_add(v_g_row, g);
                        v_b_row = u32x4_add(v_b_row, b);
                        v_r_acc = u32x4_add(v_r_acc, v_r_row);
                        v_g_acc = u32x4_add(v_g_acc, v_g_row);
                        v_b_acc = u32x4_add(v_b_acc, v_b_row);
                    }
                    let q64 = quads as u64;
                    row_r = hsum_u32x4(v_r_row);
                    row_g = hsum_u32x4(v_g_row);
                    row_b = hsum_u32x4(v_b_row);
                    r_x += 4 * (q64 * row_r as u64 - hsum_u32x4(v_r_acc) as u64)
                        + lane_dot_0123(v_r_row);
                    g_x += 4 * (q64 * row_g as u64 - hsum_u32x4(v_g_acc) as u64)
                        + lane_dot_0123(v_g_row);
                    b_x += 4 * (q64 * row_b as u64 - hsum_u32x4(v_b_acc) as u64)
                        + lane_dot_0123(v_b_row);
                } else {
                    let mut v_r_x = u32x4_splat(0);
                    let mut v_g_x = u32x4_splat(0);
                    let mut v_b_x = u32x4_splat(0);
                    let mut v_dx = lane_dx;
                    for q in 0..quads {
                        let v = unsafe { v128_load(row_ptr.add(q * 16) as *const v128) };
                        v_min = u8x16_min(v_min, v);
                        v_max = u8x16_max(v_max, v);
                        let r = v128_and(v, mask_ff);
                        let g = v128_and(u32x4_shr(v, 8), mask_ff);
                        let b = v128_and(u32x4_shr(v, 16), mask_ff);
                        v_r_row = u32x4_add(v_r_row, r);
                        v_g_row = u32x4_add(v_g_row, g);
                        v_b_row = u32x4_add(v_b_row, b);
                        v_r_x = u32x4_add(v_r_x, u32x4_mul(r, v_dx));
                        v_g_x = u32x4_add(v_g_x, u32x4_mul(g, v_dx));
                        v_b_x = u32x4_add(v_b_x, u32x4_mul(b, v_dx));
                        v_dx = u32x4_add(v_dx, u32x4_splat(4));
                    }
                    row_r = hsum_u32x4(v_r_row);
                    row_g = hsum_u32x4(v_g_row);
                    row_b = hsum_u32x4(v_b_row);
                    r_x += hsum_u32x4(v_r_x) as u64;
                    g_x += hsum_u32x4(v_g_x) as u64;
                    b_x += hsum_u32x4(v_b_x) as u64;
                }

                let mut off = y * row_bytes + tail_start * 4;
                for x in tail_start..right {
                    let dx = (x - left) as u64;
                    let r = pixels[off];
                    let g = pixels[off + 1];
                    let b = pixels[off + 2];
                    off += 4;
                    row_r += r as u32;
                    row_g += g as u32;
                    row_b += b as u32;
                    r_x += (r as u64) * dx;
                    g_x += (g as u64) * dx;
                    b_x += (b as u64) * dx;
                    if r < r_min {
                        r_min = r;
                    }
                    if g < g_min {
                        g_min = g;
                    }
                    if b < b_min {
                        b_min = b;
                    }
                    if r > r_max {
                        r_max = r;
                    }
                    if g > g_max {
                        g_max = g;
                    }
                    if b > b_max {
                        b_max = b;
                    }
                }

                let dy = (y - top) as u64;
                r_sum += row_r;
                g_sum += row_g;
                b_sum += row_b;
                r_y += (row_r as u64) * dy;
                g_y += (row_g as u64) * dy;
                b_y += (row_b as u64) * dy;
            }

            let mut min_arr = [0u8; 16];
            let mut max_arr = [0u8; 16];
            unsafe {
                v128_store(min_arr.as_mut_ptr() as *mut v128, v_min);
                v128_store(max_arr.as_mut_ptr() as *mut v128, v_max);
            }
            for k in 0..4 {
                let p = k * 4;
                if min_arr[p] < r_min {
                    r_min = min_arr[p];
                }
                if min_arr[p + 1] < g_min {
                    g_min = min_arr[p + 1];
                }
                if min_arr[p + 2] < b_min {
                    b_min = min_arr[p + 2];
                }
                if max_arr[p] > r_max {
                    r_max = max_arr[p];
                }
                if max_arr[p + 1] > g_max {
                    g_max = max_arr[p + 1];
                }
                if max_arr[p + 2] > b_max {
                    b_max = max_arr[p + 2];
                }
            }

            let idx = tile * CHANNELS;
            let c32 = count as u32;
            out.sums[idx] = r_sum;
            out.sums[idx + 1] = g_sum;
            out.sums[idx + 2] = b_sum;
            out.h_moments[idx] = r_x as f64;
            out.h_moments[idx + 1] = g_x as f64;
            out.h_moments[idx + 2] = b_x as f64;
            out.v_moments[idx] = r_y as f64;
            out.v_moments[idx + 1] = g_y as f64;
            out.v_moments[idx + 2] = b_y as f64;
            out.minima[idx] = r_min;
            out.minima[idx + 1] = g_min;
            out.minima[idx + 2] = b_min;
            out.maxima[idx] = r_max;
            out.maxima[idx + 1] = g_max;
            out.maxima[idx + 2] = b_max;
            out.means[idx] = round_div_u32(r_sum, c32);
            out.means[idx + 1] = round_div_u32(g_sum, c32);
            out.means[idx + 2] = round_div_u32(b_sum, c32);
        }
    }
}

fn compute_rgb_simd(pixels: &[u8], w: usize, h: usize, out: &mut MotionOut) {
    let row_bytes = w * 3;
    let mask_ff = u32x4_splat(0xff);
    let unpack_rgb = u8x16(0, 1, 2, 16, 3, 4, 5, 16, 6, 7, 8, 16, 9, 10, 11, 16);
    for tile_row in 0..TILE_COLS {
        let top = ceil_div16(tile_row * h);
        let bottom = ceil_div16((tile_row + 1) * h);
        for tile_col in 0..TILE_COLS {
            let left = ceil_div16(tile_col * w);
            let right = ceil_div16((tile_col + 1) * w);
            let count = (bottom - top) * (right - left);
            let tile = tile_row * TILE_COLS + tile_col;
            if count == 0 {
                clear_tile(out, tile);
                continue;
            }
            out.counts[tile] = count as u32;
            let tw = right - left;
            let quads = tw >> 2;
            let mut r_sum: u32 = 0;
            let mut g_sum: u32 = 0;
            let mut b_sum: u32 = 0;
            let mut r_x: u64 = 0;
            let mut g_x: u64 = 0;
            let mut b_x: u64 = 0;
            let mut r_y: u64 = 0;
            let mut g_y: u64 = 0;
            let mut b_y: u64 = 0;
            let mut v_min = u8x16_splat(255);
            let mut v_max = u8x16_splat(0);
            let mut r_min: u8 = 255;
            let mut g_min: u8 = 255;
            let mut b_min: u8 = 255;
            let mut r_max: u8 = 0;
            let mut g_max: u8 = 0;
            let mut b_max: u8 = 0;
            for y in top..bottom {
                let row_start = y * row_bytes + left * 3;
                let mut v_r_row = u32x4_splat(0);
                let mut v_g_row = u32x4_splat(0);
                let mut v_b_row = u32x4_splat(0);
                let mut v_r_acc = u32x4_splat(0);
                let mut v_g_acc = u32x4_splat(0);
                let mut v_b_acc = u32x4_splat(0);
                let mut done_quads = 0usize;
                if quads <= 4096 {
                    for q in 0..quads {
                        let off = row_start + q * 12;
                        if off + 16 > pixels.len() {
                            break;
                        }
                        let raw = unsafe { v128_load(pixels.as_ptr().add(off) as *const v128) };
                        let v = i8x16_swizzle(raw, unpack_rgb);
                        v_min = u8x16_min(v_min, v);
                        v_max = u8x16_max(v_max, v);
                        let r = v128_and(v, mask_ff);
                        let g = v128_and(u32x4_shr(v, 8), mask_ff);
                        let b = v128_and(u32x4_shr(v, 16), mask_ff);
                        v_r_row = u32x4_add(v_r_row, r);
                        v_g_row = u32x4_add(v_g_row, g);
                        v_b_row = u32x4_add(v_b_row, b);
                        v_r_acc = u32x4_add(v_r_acc, v_r_row);
                        v_g_acc = u32x4_add(v_g_acc, v_g_row);
                        v_b_acc = u32x4_add(v_b_acc, v_b_row);
                        done_quads += 1;
                    }
                }
                let q64 = done_quads as u64;
                let mut row_r = hsum_u32x4(v_r_row);
                let mut row_g = hsum_u32x4(v_g_row);
                let mut row_b = hsum_u32x4(v_b_row);
                if done_quads > 0 {
                    r_x += 4 * (q64 * row_r as u64 - hsum_u32x4(v_r_acc) as u64)
                        + lane_dot_0123(v_r_row);
                    g_x += 4 * (q64 * row_g as u64 - hsum_u32x4(v_g_acc) as u64)
                        + lane_dot_0123(v_g_row);
                    b_x += 4 * (q64 * row_b as u64 - hsum_u32x4(v_b_acc) as u64)
                        + lane_dot_0123(v_b_row);
                }
                let tail_start = left + (done_quads << 2);
                let mut off = y * row_bytes + tail_start * 3;
                for x in tail_start..right {
                    let dx = (x - left) as u64;
                    let r = pixels[off];
                    let g = pixels[off + 1];
                    let b = pixels[off + 2];
                    off += 3;
                    row_r += r as u32;
                    row_g += g as u32;
                    row_b += b as u32;
                    r_x += (r as u64) * dx;
                    g_x += (g as u64) * dx;
                    b_x += (b as u64) * dx;
                    if r < r_min {
                        r_min = r;
                    }
                    if g < g_min {
                        g_min = g;
                    }
                    if b < b_min {
                        b_min = b;
                    }
                    if r > r_max {
                        r_max = r;
                    }
                    if g > g_max {
                        g_max = g;
                    }
                    if b > b_max {
                        b_max = b;
                    }
                }
                let dy = (y - top) as u64;
                r_sum += row_r;
                g_sum += row_g;
                b_sum += row_b;
                r_y += (row_r as u64) * dy;
                g_y += (row_g as u64) * dy;
                b_y += (row_b as u64) * dy;
            }
            let mut min_arr = [0u8; 16];
            let mut max_arr = [0u8; 16];
            unsafe {
                v128_store(min_arr.as_mut_ptr() as *mut v128, v_min);
                v128_store(max_arr.as_mut_ptr() as *mut v128, v_max);
            }
            for k in 0..4 {
                let p = k * 4;
                if min_arr[p] < r_min {
                    r_min = min_arr[p];
                }
                if min_arr[p + 1] < g_min {
                    g_min = min_arr[p + 1];
                }
                if min_arr[p + 2] < b_min {
                    b_min = min_arr[p + 2];
                }
                if max_arr[p] > r_max {
                    r_max = max_arr[p];
                }
                if max_arr[p + 1] > g_max {
                    g_max = max_arr[p + 1];
                }
                if max_arr[p + 2] > b_max {
                    b_max = max_arr[p + 2];
                }
            }
            let idx = tile * CHANNELS;
            let c32 = count as u32;
            out.sums[idx] = r_sum;
            out.sums[idx + 1] = g_sum;
            out.sums[idx + 2] = b_sum;
            out.h_moments[idx] = r_x as f64;
            out.h_moments[idx + 1] = g_x as f64;
            out.h_moments[idx + 2] = b_x as f64;
            out.v_moments[idx] = r_y as f64;
            out.v_moments[idx + 1] = g_y as f64;
            out.v_moments[idx + 2] = b_y as f64;
            out.minima[idx] = r_min;
            out.minima[idx + 1] = g_min;
            out.minima[idx + 2] = b_min;
            out.maxima[idx] = r_max;
            out.maxima[idx + 1] = g_max;
            out.maxima[idx + 2] = b_max;
            out.means[idx] = round_div_u32(r_sum, c32);
            out.means[idx + 1] = round_div_u32(g_sum, c32);
            out.means[idx + 2] = round_div_u32(b_sum, c32);
        }
    }
}
