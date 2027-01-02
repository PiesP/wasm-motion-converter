// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

use core::arch::wasm32::memory_size;
use core::cell::UnsafeCell;
use core::ptr::addr_of;

mod lzw;
mod mapper;
mod motion;
mod palette;

use lzw::{encode_lzw, LzwError};

use mapper::{map_compact_in_place, map_in_place, CELL_COUNT};
pub use motion::{compute_motion, motion_output_ptr};
use palette::{build_palette, PaletteMethod, PaletteScratch};

pub(crate) const PAGE_BYTES: usize = 65_536;
const MAX_RETAINED_GENERATION: u32 = (i32::MAX as u32) >> 2;
const BAYER_8X8: [i16; 64] = [
    0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38, 60,
    28, 52, 20, 62, 30, 54, 22, 3, 35, 11, 43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57, 25, 15,
    47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23, 61, 29, 53, 21,
];

#[derive(Clone, Copy)]
struct RetainedSlot {
    palette: [u8; 256 * 3],
    palette_len: u16,
    hash: i32,
    generation: u32,
    live: bool,
}

impl RetainedSlot {
    const EMPTY: Self = Self {
        palette: [0; 256 * 3],
        palette_len: 0,
        hash: 0,
        generation: 0,
        live: false,
    };
}

#[repr(C)]
struct RetainedResult {
    status: i32,
    handle: u32,
}

impl RetainedResult {
    const EMPTY: Self = Self {
        status: 0,
        handle: 0,
    };
}

struct State {
    scratch: PaletteScratch,
    mapper: [u16; CELL_COUNT],
    palette: [u8; 256 * 3],
    reserved_input_len: u32,
    input_was_mapped: bool,
    input_prepared: bool,
    retained: [RetainedSlot; 3],
    retained_len: u32,
    retained_enabled: bool,
    generation: u32,
    global_palette: [u8; 256 * 3],
    global_len: u16,
    retained_result: RetainedResult,
    worker_hash: i32,
    worker_used_global: u32,
}

struct ConversionState(UnsafeCell<State>);

// Each GIF conversion instantiates its own module and calls it serially, in
// the usual Worker route or the existing main-thread fallback. No threads,
// shared memory or references into State escape the ABI.
unsafe impl Sync for ConversionState {}

static STATE: ConversionState = ConversionState(UnsafeCell::new(State {
    scratch: PaletteScratch::EMPTY,
    mapper: [0; CELL_COUNT],
    palette: [0; 256 * 3],
    reserved_input_len: 0,
    input_was_mapped: false,
    input_prepared: false,
    retained: [RetainedSlot::EMPTY; 3],
    retained_len: 0,
    retained_enabled: false,
    generation: 0,
    global_palette: [0; 256 * 3],
    global_len: 0,
    retained_result: RetainedResult::EMPTY,
    worker_hash: 0,
    worker_used_global: 0,
}));

#[no_mangle]
pub extern "C" fn abi_version() -> u32 {
    3
}

extern "C" {
    static __heap_base: u8;
}

#[inline]
pub(crate) fn input_start() -> usize {
    // Keep the shipped ABI 3 arena floor. A smaller static image can otherwise
    // admit retained indexes across a page boundary and leave too little room
    // for the main-thread output copy. Larger images still own all their data.
    const ABI3_INPUT_FLOOR: usize = 3_130_768;
    (addr_of!(__heap_base) as usize).max(ABI3_INPUT_FLOOR)
}

#[inline]
pub(crate) fn motion_scratch_ptr() -> *mut u8 {
    unsafe { (*STATE.0.get()).scratch.motion_output_ptr() }
}

#[no_mangle]
pub extern "C" fn input_ptr() -> u32 {
    input_start() as u32
}

#[no_mangle]
pub extern "C" fn palette_ptr() -> u32 {
    unsafe { (*STATE.0.get()).palette.as_ptr() as u32 }
}

// JS grows memory after charging both old and new capacities to the existing
// Worker guard. This function checks that capacity; Rust never allocates input.
#[no_mangle]
pub extern "C" fn reserve_input(input_len: u32) -> i32 {
    let len = input_len as usize;
    if len == 0 || (len & 3) != 0 {
        return -1;
    }
    let Some(end) = input_start().checked_add(len) else {
        return -1;
    };
    if end > memory_size::<0>() * PAGE_BYTES {
        return -2;
    }
    let state = unsafe { &mut *STATE.0.get() };
    if state.retained_enabled && (state.retained_len != input_len || state.retained[0].live) {
        return -1;
    }
    state.reserved_input_len = input_len;
    state.input_was_mapped = false;
    state.input_prepared = false;
    0
}

fn retained_end(input_len: u32) -> Option<usize> {
    if input_len == 0 || (input_len & 3) != 0 {
        return None;
    }
    let pixels = (input_len / 4) as usize;
    retained_ptr(2, pixels)?.checked_add(pixels)
}

#[no_mangle]
pub extern "C" fn retained_layout_end(input_len: u32) -> u32 {
    retained_end(input_len)
        .and_then(|end| u32::try_from(end).ok())
        .unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn enable_retained(input_len: u32) -> i32 {
    let Some(end) = retained_end(input_len) else {
        return -1;
    };
    if end > u32::MAX as usize {
        return -1;
    }
    if end > memory_size::<0>() * PAGE_BYTES {
        return -2;
    }
    let state = unsafe { &mut *STATE.0.get() };
    if state.retained_enabled
        || state.reserved_input_len != 0
        || state.retained.iter().any(|slot| slot.live)
    {
        return -1;
    }
    state.retained_len = input_len;
    state.retained_enabled = true;
    0
}

#[inline]
fn retained_ptr(slot: usize, pixels: usize) -> Option<usize> {
    match slot {
        0 => Some(input_start()),
        1 | 2 => {
            // For tiny frames the conservative LZW bound can extend past the
            // 4N RGBA arena. Keep both protected slots beyond that bound.
            let rgba_end = pixels.checked_mul(4)?;
            let image_end = pixels.checked_add(image_data_bound(u32::try_from(pixels).ok()?)?)?;
            input_start()
                .checked_add(rgba_end.max(image_end))?
                .checked_add(pixels.checked_mul(slot - 1)?)
        }
        _ => None,
    }
}

#[inline]
fn checked_slot(state: &State, handle: u32) -> Option<usize> {
    let slot = (handle & 3) as usize;
    let generation = handle >> 2;
    if slot < 3 && generation != 0 {
        let entry = &state.retained[slot];
        if entry.live && entry.generation == generation {
            return Some(slot);
        }
    }
    None
}

fn fresh_handle(state: &mut State, slot: usize) -> Option<u32> {
    if state.generation >= MAX_RETAINED_GENERATION {
        return None;
    }
    state.generation += 1;
    state.retained[slot].generation = state.generation;
    state.retained[slot].live = true;
    Some((state.generation << 2) | slot as u32)
}

#[inline]
fn record_retained_result(state: &mut State, status: i32, handle: u32) -> i32 {
    state.retained_result = RetainedResult {
        status,
        handle: if status == 0 { handle } else { 0 },
    };
    status
}

#[no_mangle]
pub extern "C" fn retained_result_ptr() -> u32 {
    unsafe { core::ptr::addr_of!((*STATE.0.get()).retained_result) as u32 }
}

// Apply the locked JS 8x8 Bayer threshold after the host has made its one
// admitted RGBA copy. Signed integer division truncates toward zero, matching
// the Int8 LUT's `(value * strength / 64) | 0` for every supported strength.
fn prepare_input(input_len: u32, width: u32, height: u32, strength: u32, swap_rb: bool) -> i32 {
    if input_len == 0
        || input_len as usize > isize::MAX as usize
        || width == 0
        || height == 0
        || strength > 255
    {
        return -1;
    }
    let Some(pixels) = width.checked_mul(height) else {
        return -1;
    };
    if pixels.checked_mul(4) != Some(input_len) {
        return -1;
    }
    let state = unsafe { &mut *STATE.0.get() };
    if state.reserved_input_len != input_len || state.input_was_mapped || state.input_prepared {
        return -1;
    }
    let Some(end) = input_start().checked_add(input_len as usize) else {
        return -1;
    };
    if end > memory_size::<0>() * PAGE_BYTES {
        return -2;
    }
    // The input arena begins at or above __heap_base, disjoint from static State.
    // No input borrow survives this synchronous ABI call.
    let rgba =
        unsafe { core::slice::from_raw_parts_mut(input_start() as *mut u8, input_len as usize) };
    if swap_rb {
        prepare_bgrx_pixels(rgba, width as usize, strength);
    } else if strength != 0 {
        apply_bayer_dither(rgba, width as usize, strength);
    }
    state.input_prepared = true;
    0
}

#[no_mangle]
pub extern "C" fn prepare_rgba(input_len: u32, width: u32, height: u32, strength: u32) -> i32 {
    prepare_input(input_len, width, height, strength, false)
}

#[no_mangle]
pub extern "C" fn prepare_bgrx(input_len: u32, width: u32, height: u32, strength: u32) -> i32 {
    prepare_input(input_len, width, height, strength, true)
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn prepare_scaled_rotated(
    src_offset: u32,
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
    rotation: u32,
    swap_rb: u32,
    strength: u32,
) -> i32 {
    if src_w == 0
        || src_h == 0
        || dst_w == 0
        || dst_h == 0
        || !matches!(rotation, 0 | 90 | 180 | 270)
        || swap_rb > 1
        || strength > 255
        || (src_offset & 3) != 0
    {
        return -1;
    }
    let (rot_src_w, rot_src_h) = if rotation == 90 || rotation == 270 {
        (src_h, src_w)
    } else {
        (src_w, src_h)
    };
    if dst_w > rot_src_w || dst_h > rot_src_h {
        return -1;
    }
    let Some(src_pixels) = src_w.checked_mul(src_h) else {
        return -1;
    };
    let Some(src_len_u32) = src_pixels.checked_mul(4) else {
        return -1;
    };
    let Some(dst_pixels) = dst_w.checked_mul(dst_h) else {
        return -1;
    };
    let Some(dst_len_u32) = dst_pixels.checked_mul(4) else {
        return -1;
    };
    let (src_len, dst_len) = (src_len_u32 as usize, dst_len_u32 as usize);
    if src_len > isize::MAX as usize || dst_len > isize::MAX as usize {
        return -1;
    }
    let state = unsafe { &mut *STATE.0.get() };
    if state.reserved_input_len != dst_len_u32 || state.input_was_mapped || state.input_prepared {
        return -1;
    }
    let dst_start = input_start();
    let Some(dst_end) = dst_start.checked_add(dst_len) else {
        return -1;
    };
    let src_start = src_offset as usize;
    let Some(src_end) = src_start.checked_add(src_len) else {
        return -1;
    };
    let in_place = src_start == dst_start;
    if in_place {
        if rotation != 0 || dst_w > src_w || dst_h > src_h {
            return -1;
        }
    } else {
        let min_src = if state.retained_enabled {
            let Some(ret_end) = retained_end(dst_len_u32) else {
                return -1;
            };
            ret_end
        } else {
            dst_end
        };
        if src_start < min_src {
            return -1;
        }
    }
    let mem_bytes = memory_size::<0>() * PAGE_BYTES;
    if dst_end > mem_bytes || src_end > mem_bytes {
        return -2;
    }

    let swap = swap_rb == 1;
    if in_place {
        // SAFETY: `in_place` guarantees dst_len <= src_len and both lie within
        // linear memory starting at input_start(), disjoint from static State.
        let buf = unsafe { core::slice::from_raw_parts_mut(dst_start as *mut u8, src_len) };
        if dst_w == src_w && dst_h == src_h {
            if swap {
                prepare_bgrx_pixels(buf, dst_w as usize, strength);
            } else {
                for px in buf.as_chunks_mut::<4>().0 {
                    px[3] = 255;
                }
                if strength != 0 {
                    apply_bayer_dither(buf, dst_w as usize, strength);
                }
            }
        } else {
            downscale_in_place(
                buf,
                src_w as usize,
                src_h as usize,
                dst_w as usize,
                dst_h as usize,
                swap,
            );
            if strength != 0 {
                apply_bayer_dither(&mut buf[..dst_len], dst_w as usize, strength);
            }
        }
    } else {
        // SAFETY: src and dst ranges are strictly disjoint and within linear memory.
        let src_buf = unsafe { core::slice::from_raw_parts_mut(src_start as *mut u8, src_len) };
        let dst_buf = unsafe { core::slice::from_raw_parts_mut(dst_start as *mut u8, dst_len) };
        if rotation == 0 {
            if dst_w == src_w && dst_h == src_h {
                copy_opaque_rgba(src_buf, dst_buf, swap);
            } else {
                downscale_to(
                    src_buf,
                    src_w as usize,
                    src_h as usize,
                    dst_buf,
                    dst_w as usize,
                    dst_h as usize,
                    swap,
                );
            }
        } else {
            let (mid_w, mid_h) = if rotation == 90 || rotation == 270 {
                (dst_h as usize, dst_w as usize)
            } else {
                (dst_w as usize, dst_h as usize)
            };
            let (rot_src, rot_swap) = if mid_w != src_w as usize || mid_h != src_h as usize {
                downscale_in_place(src_buf, src_w as usize, src_h as usize, mid_w, mid_h, swap);
                (&src_buf[..mid_w * mid_h * 4], false)
            } else {
                (&src_buf[..src_len], swap)
            };
            rotate_opaque_rgba(rot_src, mid_w, mid_h, dst_buf, rotation, rot_swap);
        }
        if strength != 0 {
            apply_bayer_dither(dst_buf, dst_w as usize, strength);
        }
    }

    state.input_prepared = true;
    0
}

#[inline(always)]
fn load_opaque_u32(px: &[u8], swap_rb: bool) -> u32 {
    if swap_rb {
        u32::from_le_bytes([px[2], px[1], px[0], 255])
    } else {
        u32::from_le_bytes([px[0], px[1], px[2], 255])
    }
}

fn copy_opaque_rgba(src: &[u8], dst: &mut [u8], swap_rb: bool) {
    for (s, d) in src
        .as_chunks::<4>()
        .0
        .iter()
        .zip(dst.as_chunks_mut::<4>().0)
    {
        let word = load_opaque_u32(s, swap_rb).to_le_bytes();
        d.copy_from_slice(&word);
    }
}

fn downscale_in_place(
    buf: &mut [u8],
    src_w: usize,
    src_h: usize,
    dst_w: usize,
    dst_h: usize,
    swap_rb: bool,
) {
    if src_w == dst_w * 2 && src_h == dst_h * 2 {
        box2x_in_place(buf, src_w, dst_w, dst_h, swap_rb);
    } else {
        bilinear_in_place(buf, src_w, src_h, dst_w, dst_h, swap_rb);
    }
}

fn downscale_to(
    src: &[u8],
    src_w: usize,
    src_h: usize,
    dst: &mut [u8],
    dst_w: usize,
    dst_h: usize,
    swap_rb: bool,
) {
    if src_w == dst_w * 2 && src_h == dst_h * 2 {
        box2x_to(src, src_w, dst, dst_w, dst_h, swap_rb);
    } else {
        bilinear_to(src, src_w, src_h, dst, dst_w, dst_h, swap_rb);
    }
}

#[cfg(target_feature = "simd128")]
#[inline(always)]
unsafe fn box2x_4px_simd(
    r0: *const u8,
    r1: *const u8,
    dst: *mut u8,
    swap_rb: bool,
    swap_mask: core::arch::wasm32::v128,
    alpha_mask: core::arch::wasm32::v128,
    two: core::arch::wasm32::v128,
) {
    use core::arch::wasm32::{
        i32x4_shuffle, u16x8_add, u16x8_extend_high_u8x16, u16x8_extend_low_u8x16, u16x8_shr,
        u8x16_narrow_i16x8, u8x16_swizzle, v128_load, v128_or, v128_store,
    };
    let mut a0 = v128_load(r0.cast());
    let mut a1 = v128_load(r0.add(16).cast());
    let mut b0 = v128_load(r1.cast());
    let mut b1 = v128_load(r1.add(16).cast());
    if swap_rb {
        a0 = u8x16_swizzle(a0, swap_mask);
        a1 = u8x16_swizzle(a1, swap_mask);
        b0 = u8x16_swizzle(b0, swap_mask);
        b1 = u8x16_swizzle(b1, swap_mask);
    }
    let ae = i32x4_shuffle::<0, 2, 4, 6>(a0, a1);
    let ao = i32x4_shuffle::<1, 3, 5, 7>(a0, a1);
    let be = i32x4_shuffle::<0, 2, 4, 6>(b0, b1);
    let bo = i32x4_shuffle::<1, 3, 5, 7>(b0, b1);

    let lo = u16x8_shr(
        u16x8_add(
            u16x8_add(
                u16x8_add(u16x8_extend_low_u8x16(ae), u16x8_extend_low_u8x16(ao)),
                u16x8_add(u16x8_extend_low_u8x16(be), u16x8_extend_low_u8x16(bo)),
            ),
            two,
        ),
        2,
    );
    let hi = u16x8_shr(
        u16x8_add(
            u16x8_add(
                u16x8_add(u16x8_extend_high_u8x16(ae), u16x8_extend_high_u8x16(ao)),
                u16x8_add(u16x8_extend_high_u8x16(be), u16x8_extend_high_u8x16(bo)),
            ),
            two,
        ),
        2,
    );
    v128_store(dst.cast(), v128_or(u8x16_narrow_i16x8(lo, hi), alpha_mask));
}

#[inline(always)]
unsafe fn box2x_1px_scalar(r0: *const u8, r1: *const u8, dst: *mut u8, swap_rb: bool) {
    let (c0, c2) = if swap_rb { (2, 0) } else { (0, 2) };
    let avg = |ch: usize| -> u8 {
        ((u16::from(*r0.add(ch))
            + u16::from(*r0.add(4 + ch))
            + u16::from(*r1.add(ch))
            + u16::from(*r1.add(4 + ch))
            + 2)
            >> 2) as u8
    };
    let r = avg(c0);
    let g = avg(1);
    let b = avg(c2);
    *dst = r;
    *dst.add(1) = g;
    *dst.add(2) = b;
    *dst.add(3) = 255;
}

fn box2x_in_place(buf: &mut [u8], src_w: usize, dst_w: usize, dst_h: usize, swap_rb: bool) {
    let src_stride = src_w * 4;
    let dst_stride = dst_w * 4;
    let base = buf.as_mut_ptr();
    #[cfg(target_feature = "simd128")]
    let (swap_mask, alpha_mask, two) = {
        use core::arch::wasm32::{i8x16, u16x8_splat, u32x4_splat};
        (
            i8x16(2, 1, 0, 3, 6, 5, 4, 7, 10, 9, 8, 11, 14, 13, 12, 15),
            u32x4_splat(0xff00_0000),
            u16x8_splat(2),
        )
    };
    for dy in 0..dst_h {
        // SAFETY: `dy * dst_stride + dx * 4 <= dy * 2 * src_stride + dx * 8`
        // for every row/pixel; row-major order reads strictly ahead of writes.
        unsafe {
            let r0 = base.add((dy * 2) * src_stride);
            let r1 = r0.add(src_stride);
            let out_row = base.add(dy * dst_stride);
            let mut dx = 0usize;
            #[cfg(target_feature = "simd128")]
            while dx + 4 <= dst_w {
                box2x_4px_simd(
                    r0.add(dx * 8),
                    r1.add(dx * 8),
                    out_row.add(dx * 4),
                    swap_rb,
                    swap_mask,
                    alpha_mask,
                    two,
                );
                dx += 4;
            }
            while dx < dst_w {
                box2x_1px_scalar(r0.add(dx * 8), r1.add(dx * 8), out_row.add(dx * 4), swap_rb);
                dx += 1;
            }
        }
    }
}

fn box2x_to(src: &[u8], src_w: usize, dst: &mut [u8], dst_w: usize, dst_h: usize, swap_rb: bool) {
    let src_stride = src_w * 4;
    let dst_stride = dst_w * 4;
    let src_ptr = src.as_ptr();
    let dst_ptr = dst.as_mut_ptr();
    #[cfg(target_feature = "simd128")]
    let (swap_mask, alpha_mask, two) = {
        use core::arch::wasm32::{i8x16, u16x8_splat, u32x4_splat};
        (
            i8x16(2, 1, 0, 3, 6, 5, 4, 7, 10, 9, 8, 11, 14, 13, 12, 15),
            u32x4_splat(0xff00_0000),
            u16x8_splat(2),
        )
    };
    for dy in 0..dst_h {
        // SAFETY: caller guarantees `src` and `dst` are disjoint and hold full planes.
        unsafe {
            let r0 = src_ptr.add((dy * 2) * src_stride);
            let r1 = r0.add(src_stride);
            let out_row = dst_ptr.add(dy * dst_stride);
            let mut dx = 0usize;
            #[cfg(target_feature = "simd128")]
            while dx + 4 <= dst_w {
                box2x_4px_simd(
                    r0.add(dx * 8),
                    r1.add(dx * 8),
                    out_row.add(dx * 4),
                    swap_rb,
                    swap_mask,
                    alpha_mask,
                    two,
                );
                dx += 4;
            }
            while dx < dst_w {
                box2x_1px_scalar(r0.add(dx * 8), r1.add(dx * 8), out_row.add(dx * 4), swap_rb);
                dx += 1;
            }
        }
    }
}

#[inline(always)]
unsafe fn bilinear_pixel(
    r0: *const u8,
    r1: *const u8,
    sx0: usize,
    sx1: usize,
    wx: u32,
    wy: u32,
    out: *mut u8,
    swap_rb: bool,
) {
    let iwx = 256 - wx;
    let iwy = 256 - wy;
    let w00 = iwx * iwy;
    let w01 = wx * iwy;
    let w10 = iwx * wy;
    let w11 = wx * wy;
    let p00 = r0.add(sx0 * 4);
    let p01 = r0.add(sx1 * 4);
    let p10 = r1.add(sx0 * 4);
    let p11 = r1.add(sx1 * 4);
    let (c0, c2) = if swap_rb { (2, 0) } else { (0, 2) };
    let interp = |ch: usize| -> u8 {
        ((w00 * u32::from(*p00.add(ch))
            + w01 * u32::from(*p01.add(ch))
            + w10 * u32::from(*p10.add(ch))
            + w11 * u32::from(*p11.add(ch))
            + 32_768)
            >> 16) as u8
    };
    let r = interp(c0);
    let g = interp(1);
    let b = interp(c2);
    *out = r;
    *out.add(1) = g;
    *out.add(2) = b;
    *out.add(3) = 255;
}

fn bilinear_in_place(
    buf: &mut [u8],
    src_w: usize,
    src_h: usize,
    dst_w: usize,
    dst_h: usize,
    swap_rb: bool,
) {
    let src_stride = src_w * 4;
    let dst_stride = dst_w * 4;
    let max_x = ((src_w - 1) * 256) as i64;
    let max_y = ((src_h - 1) * 256) as i64;
    let y_step_num = (src_h as u64) * 256;
    let x_step_num = (src_w as u64) * 256;
    let y_step_q = y_step_num / (dst_h as u64);
    let y_step_r = y_step_num % (dst_h as u64);
    let x_step_q = x_step_num / (dst_w as u64);
    let x_step_r = x_step_num % (dst_w as u64);
    let base = buf.as_mut_ptr();

    let mut y_q = ((src_h as u64) * 128) / (dst_h as u64);
    let mut y_r = ((src_h as u64) * 128) % (dst_h as u64);
    for dy in 0..dst_h {
        let y_q8 = (y_q as i64 - 128).clamp(0, max_y) as usize;
        let sy0 = y_q8 >> 8;
        let sy1 = (sy0 + 1).min(src_h - 1);
        let wy = (y_q8 & 255) as u32;
        let mut x_q = ((src_w as u64) * 128) / (dst_w as u64);
        let mut x_r = ((src_w as u64) * 128) % (dst_w as u64);
        // SAFETY: For dst <= src, centered sampling yields sy0 >= dy and sx0 >= dx,
        // so row-major writes never clobber any still-needed source pixel.
        unsafe {
            let r0 = base.add(sy0 * src_stride);
            let r1 = base.add(sy1 * src_stride);
            let out_row = base.add(dy * dst_stride);
            for dx in 0..dst_w {
                let x_q8 = (x_q as i64 - 128).clamp(0, max_x) as usize;
                let sx0 = x_q8 >> 8;
                let sx1 = (sx0 + 1).min(src_w - 1);
                let wx = (x_q8 & 255) as u32;
                bilinear_pixel(r0, r1, sx0, sx1, wx, wy, out_row.add(dx * 4), swap_rb);
                x_q += x_step_q;
                x_r += x_step_r;
                if x_r >= dst_w as u64 {
                    x_r -= dst_w as u64;
                    x_q += 1;
                }
            }
        }
        y_q += y_step_q;
        y_r += y_step_r;
        if y_r >= dst_h as u64 {
            y_r -= dst_h as u64;
            y_q += 1;
        }
    }
}

fn bilinear_to(
    src: &[u8],
    src_w: usize,
    src_h: usize,
    dst: &mut [u8],
    dst_w: usize,
    dst_h: usize,
    swap_rb: bool,
) {
    let src_stride = src_w * 4;
    let dst_stride = dst_w * 4;
    let max_x = ((src_w - 1) * 256) as i64;
    let max_y = ((src_h - 1) * 256) as i64;
    let y_step_num = (src_h as u64) * 256;
    let x_step_num = (src_w as u64) * 256;
    let y_step_q = y_step_num / (dst_h as u64);
    let y_step_r = y_step_num % (dst_h as u64);
    let x_step_q = x_step_num / (dst_w as u64);
    let x_step_r = x_step_num % (dst_w as u64);
    let src_ptr = src.as_ptr();
    let dst_ptr = dst.as_mut_ptr();

    let mut y_q = ((src_h as u64) * 128) / (dst_h as u64);
    let mut y_r = ((src_h as u64) * 128) % (dst_h as u64);
    for dy in 0..dst_h {
        let y_q8 = (y_q as i64 - 128).clamp(0, max_y) as usize;
        let sy0 = y_q8 >> 8;
        let sy1 = (sy0 + 1).min(src_h - 1);
        let wy = (y_q8 & 255) as u32;
        let mut x_q = ((src_w as u64) * 128) / (dst_w as u64);
        let mut x_r = ((src_w as u64) * 128) % (dst_w as u64);
        // SAFETY: caller guarantees `src` and `dst` are disjoint and hold full planes.
        unsafe {
            let r0 = src_ptr.add(sy0 * src_stride);
            let r1 = src_ptr.add(sy1 * src_stride);
            let out_row = dst_ptr.add(dy * dst_stride);
            for dx in 0..dst_w {
                let x_q8 = (x_q as i64 - 128).clamp(0, max_x) as usize;
                let sx0 = x_q8 >> 8;
                let sx1 = (sx0 + 1).min(src_w - 1);
                let wx = (x_q8 & 255) as u32;
                bilinear_pixel(r0, r1, sx0, sx1, wx, wy, out_row.add(dx * 4), swap_rb);
                x_q += x_step_q;
                x_r += x_step_r;
                if x_r >= dst_w as u64 {
                    x_r -= dst_w as u64;
                    x_q += 1;
                }
            }
        }
        y_q += y_step_q;
        y_r += y_step_r;
        if y_r >= dst_h as u64 {
            y_r -= dst_h as u64;
            y_q += 1;
        }
    }
}

fn rotate_opaque_rgba(
    src: &[u8],
    src_w: usize,
    src_h: usize,
    dst: &mut [u8],
    rotation: u32,
    swap_rb: bool,
) {
    let src_px = src.as_chunks::<4>().0;
    let dst_px = dst.as_chunks_mut::<4>().0;
    match rotation {
        180 => {
            let total = src_w * src_h;
            for i in 0..total {
                let word = load_opaque_u32(&src_px[i], swap_rb).to_le_bytes();
                dst_px[total - 1 - i].copy_from_slice(&word);
            }
        }
        90 => {
            const TILE: usize = 16;
            let dst_w = src_h;
            let mut tile = [[0u8; 4]; TILE * TILE];
            for by in (0..src_h).step_by(TILE) {
                let th = (src_h - by).min(TILE);
                for bx in (0..src_w).step_by(TILE) {
                    let tw = (src_w - bx).min(TILE);
                    for ty in 0..th {
                        let srow = (by + ty) * src_w + bx;
                        for tx in 0..tw {
                            tile[tx * TILE + (th - 1 - ty)] =
                                load_opaque_u32(&src_px[srow + tx], swap_rb).to_le_bytes();
                        }
                    }
                    let base_dx = src_h - by - th;
                    for tx in 0..tw {
                        let drow = (bx + tx) * dst_w + base_dx;
                        dst_px[drow..drow + th].copy_from_slice(&tile[tx * TILE..tx * TILE + th]);
                    }
                }
            }
        }
        270 => {
            const TILE: usize = 16;
            let dst_w = src_h;
            let mut tile = [[0u8; 4]; TILE * TILE];
            for by in (0..src_h).step_by(TILE) {
                let th = (src_h - by).min(TILE);
                for bx in (0..src_w).step_by(TILE) {
                    let tw = (src_w - bx).min(TILE);
                    for ty in 0..th {
                        let srow = (by + ty) * src_w + bx;
                        for tx in 0..tw {
                            tile[(tw - 1 - tx) * TILE + ty] =
                                load_opaque_u32(&src_px[srow + tx], swap_rb).to_le_bytes();
                        }
                    }
                    for r in 0..tw {
                        let dy = src_w - bx - tw + r;
                        let drow = dy * dst_w + by;
                        dst_px[drow..drow + th].copy_from_slice(&tile[r * TILE..r * TILE + th]);
                    }
                }
            }
        }
        _ => {}
    }
}

#[cfg(target_feature = "simd128")]
fn prepare_bgrx_pixels(rgba: &mut [u8], width: usize, strength: u32) {
    use core::arch::wasm32::{
        i8x16, u32x4, u8x16_add_sat, u8x16_sub_sat, u8x16_swizzle, v128, v128_load, v128_store,
    };

    let swap_mask = i8x16(2, 1, 0, 3, 6, 5, 4, 7, 10, 9, 8, 11, 14, 13, 12, 15);
    if strength == 0 {
        let (blocks, tail) = rgba.as_chunks_mut::<16>();
        for block in blocks {
            // SAFETY: block holds 16 bytes; wasm32 v128_load/v128_store accept any alignment.
            unsafe {
                let ptr = block.as_mut_ptr();
                v128_store(ptr.cast(), u8x16_swizzle(v128_load(ptr.cast()), swap_mask));
            }
        }
        for px in tail.as_chunks_mut::<4>().0 {
            px.swap(0, 2);
        }
        return;
    }

    let pack_rgb = |v: u8| u32::from_le_bytes([v, v, v, 0]);
    let mut row_pos = [[u32x4(0, 0, 0, 0); 2]; 8];
    let mut row_neg = [[u32x4(0, 0, 0, 0); 2]; 8];
    let mut row_offsets = [[0i32; 8]; 8];
    for ry in 0..8 {
        let mut p = [0u8; 8];
        let mut n = [0u8; 8];
        for rx in 0..8 {
            let d = i32::from(BAYER_8X8[ry * 8 + rx] - 32) * strength as i32 / 64;
            row_offsets[ry][rx] = d;
            p[rx] = d.max(0) as u8;
            n[rx] = (-d).max(0) as u8;
        }
        row_pos[ry][0] = u32x4(
            pack_rgb(p[0]),
            pack_rgb(p[1]),
            pack_rgb(p[2]),
            pack_rgb(p[3]),
        );
        row_pos[ry][1] = u32x4(
            pack_rgb(p[4]),
            pack_rgb(p[5]),
            pack_rgb(p[6]),
            pack_rgb(p[7]),
        );
        row_neg[ry][0] = u32x4(
            pack_rgb(n[0]),
            pack_rgb(n[1]),
            pack_rgb(n[2]),
            pack_rgb(n[3]),
        );
        row_neg[ry][1] = u32x4(
            pack_rgb(n[4]),
            pack_rgb(n[5]),
            pack_rgb(n[6]),
            pack_rgb(n[7]),
        );
    }

    #[inline(always)]
    fn swizzle_dither(ptr: *mut u8, mask: v128, pos: v128, neg: v128) {
        // SAFETY: caller guarantees ptr points to at least 16 mutable bytes.
        unsafe {
            let swapped = u8x16_swizzle(v128_load(ptr.cast()), mask);
            v128_store(ptr.cast(), u8x16_sub_sat(u8x16_add_sat(swapped, pos), neg));
        }
    }

    for (y, row) in rgba.chunks_exact_mut(width * 4).enumerate() {
        let ry = y & 7;
        let [pos0, pos1] = row_pos[ry];
        let [neg0, neg1] = row_neg[ry];
        let (blocks, tail) = row.as_chunks_mut::<32>();
        for block in blocks {
            let ptr = block.as_mut_ptr();
            swizzle_dither(ptr, swap_mask, pos0, neg0);
            // SAFETY: block holds 32 bytes.
            unsafe {
                swizzle_dither(ptr.add(16), swap_mask, pos1, neg1);
            }
        }
        let offsets = &row_offsets[ry];
        let (scalar_tail, phase_start) =
            if let Some((first_half, rest)) = tail.split_at_mut_checked(16) {
                swizzle_dither(first_half.as_mut_ptr(), swap_mask, pos0, neg0);
                (rest, 4)
            } else {
                (tail, 0)
            };
        for (px, &d) in scalar_tail
            .as_chunks_mut::<4>()
            .0
            .iter_mut()
            .zip(&offsets[phase_start..])
        {
            px.swap(0, 2);
            if d != 0 {
                for c in &mut px[..3] {
                    *c = (i32::from(*c) + d).clamp(0, 255) as u8;
                }
            }
        }
    }
}

#[cfg(not(target_feature = "simd128"))]
fn prepare_bgrx_pixels(rgba: &mut [u8], width: usize, strength: u32) {
    if strength == 0 {
        for px in rgba.as_chunks_mut::<4>().0 {
            px.swap(0, 2);
        }
        return;
    }
    let clamp = core::array::from_fn::<_, 512, _>(|i| (i as i32 - 128).clamp(0, 255) as u8);
    let offsets = BAYER_8X8.map(|b| (128 + i32::from(b - 32) * strength as i32 / 64) as usize);
    for (y, row) in rgba.chunks_exact_mut(width * 4).enumerate() {
        let phases = &offsets[(y & 7) * 8..(y & 7) * 8 + 8];
        for block in row.chunks_mut(8 * 4) {
            for (px, &offset) in block.as_chunks_mut::<4>().0.iter_mut().zip(phases) {
                px.swap(0, 2);
                if offset != 128 {
                    for c in &mut px[..3] {
                        *c = clamp[usize::from(*c) + offset];
                    }
                }
            }
        }
    }
}

#[cfg(target_feature = "simd128")]
fn apply_bayer_dither(rgba: &mut [u8], width: usize, strength: u32) {
    use core::arch::wasm32::{u32x4, u8x16_add_sat, u8x16_sub_sat, v128, v128_load, v128_store};

    let pack_rgb = |v: u8| u32::from_le_bytes([v, v, v, 0]);
    let mut row_pos = [[v128_zero(); 2]; 8];
    let mut row_neg = [[v128_zero(); 2]; 8];
    let mut row_offsets = [[0i32; 8]; 8];
    for ry in 0..8 {
        let mut p = [0u8; 8];
        let mut n = [0u8; 8];
        for rx in 0..8 {
            let d = i32::from(BAYER_8X8[ry * 8 + rx] - 32) * strength as i32 / 64;
            row_offsets[ry][rx] = d;
            p[rx] = d.max(0) as u8;
            n[rx] = (-d).max(0) as u8;
        }
        row_pos[ry][0] = u32x4(
            pack_rgb(p[0]),
            pack_rgb(p[1]),
            pack_rgb(p[2]),
            pack_rgb(p[3]),
        );
        row_pos[ry][1] = u32x4(
            pack_rgb(p[4]),
            pack_rgb(p[5]),
            pack_rgb(p[6]),
            pack_rgb(p[7]),
        );
        row_neg[ry][0] = u32x4(
            pack_rgb(n[0]),
            pack_rgb(n[1]),
            pack_rgb(n[2]),
            pack_rgb(n[3]),
        );
        row_neg[ry][1] = u32x4(
            pack_rgb(n[4]),
            pack_rgb(n[5]),
            pack_rgb(n[6]),
            pack_rgb(n[7]),
        );
    }

    #[inline(always)]
    fn v128_zero() -> v128 {
        u32x4(0, 0, 0, 0)
    }

    for (y, row) in rgba.chunks_exact_mut(width * 4).enumerate() {
        let ry = y & 7;
        let [pos0, pos1] = row_pos[ry];
        let [neg0, neg1] = row_neg[ry];
        let (blocks, tail) = row.as_chunks_mut::<32>();
        for block in blocks {
            // SAFETY: block holds 32 bytes (two 16-byte v128 vectors). wasm32
            // v128_load / v128_store accept arbitrary byte alignment.
            unsafe {
                let ptr = block.as_mut_ptr();
                let v0 = v128_load(ptr.cast());
                let v1 = v128_load(ptr.add(16).cast());
                v128_store(ptr.cast(), u8x16_sub_sat(u8x16_add_sat(v0, pos0), neg0));
                v128_store(
                    ptr.add(16).cast(),
                    u8x16_sub_sat(u8x16_add_sat(v1, pos1), neg1),
                );
            }
        }
        let offsets = &row_offsets[ry];
        let (scalar_tail, phase_start) =
            if let Some((first_half, rest)) = tail.split_at_mut_checked(16) {
                // SAFETY: first_half is exactly 16 bytes.
                unsafe {
                    let ptr = first_half.as_mut_ptr();
                    let v0 = v128_load(ptr.cast());
                    v128_store(ptr.cast(), u8x16_sub_sat(u8x16_add_sat(v0, pos0), neg0));
                }
                (rest, 4)
            } else {
                (tail, 0)
            };
        for (px, &d) in scalar_tail
            .as_chunks_mut::<4>()
            .0
            .iter_mut()
            .zip(&offsets[phase_start..])
        {
            if d != 0 {
                for c in &mut px[..3] {
                    *c = (i32::from(*c) + d).clamp(0, 255) as u8;
                }
            }
        }
    }
}

#[cfg(not(target_feature = "simd128"))]
fn apply_bayer_dither(rgba: &mut [u8], width: usize, strength: u32) {
    // The largest signed offset is in -127..=123. Bias it once per
    // phase so all three channels use the same saturation table.
    let clamp = core::array::from_fn::<_, 512, _>(|i| (i as i32 - 128).clamp(0, 255) as u8);
    let offsets = BAYER_8X8.map(|b| (128 + i32::from(b - 32) * strength as i32 / 64) as usize);
    for (y, row) in rgba.chunks_exact_mut(width * 4).enumerate() {
        let phases = &offsets[(y & 7) * 8..(y & 7) * 8 + 8];
        for block in row.chunks_mut(8 * 4) {
            for (px, &offset) in block.as_chunks_mut::<4>().0.iter_mut().zip(phases) {
                if offset != 128 {
                    for c in &mut px[..3] {
                        *c = clamp[usize::from(*c) + offset];
                    }
                }
            }
        }
    }
}

#[no_mangle]
pub extern "C" fn quantize(input_len: u32, colors: u32) -> i32 {
    if input_len == 0 || (input_len & 3) != 0 || !(1..=256).contains(&colors) {
        return -1;
    }
    let state = unsafe { &mut *STATE.0.get() };
    if state.reserved_input_len != input_len || state.input_was_mapped {
        return -1;
    }
    let Some(end) = input_start().checked_add(input_len as usize) else {
        return -1;
    };
    if end > memory_size::<0>() * PAGE_BYTES {
        return -2;
    }
    // The caller owns the disjoint region [input_start(), end).
    let rgba =
        unsafe { core::slice::from_raw_parts(input_start() as *const u8, input_len as usize) };
    build_palette(
        rgba,
        colors as usize,
        &mut state.palette,
        &mut state.scratch,
        PaletteMethod::Variance,
    )
    .map_or(-1, |count| count as i32)
}

#[inline]
fn indexed_start() -> usize {
    input_start()
}

#[no_mangle]
pub extern "C" fn indices_ptr() -> u32 {
    indexed_start() as u32
}

// Both mapping routes consume a single prepared arena. Only the output
// palette and the reset RGB555 cache are needed by the mapper.
fn map_input<T>(
    state: &mut State,
    input_len: u32,
    colors: u32,
    map: impl FnOnce(&mut [u8], &[u8], &mut [u16; CELL_COUNT]) -> Option<T>,
) -> Result<T, i32> {
    if state.reserved_input_len != input_len
        || state.input_was_mapped
        || input_len == 0
        || (input_len & 3) != 0
        || !(1..=256).contains(&colors)
    {
        return Err(-1);
    }
    let start = indexed_start();
    let end = start.checked_add(input_len as usize).ok_or(-1)?;
    if input_len as usize > isize::MAX as usize || end > memory_size::<0>() * PAGE_BYTES {
        return Err(-2);
    }
    // SAFETY: The checked reservation starts above the static state. Its
    // unique slice cannot escape this synchronous mapper call.
    let rgba = unsafe { core::slice::from_raw_parts_mut(start as *mut u8, input_len as usize) };
    let mapped = map(
        rgba,
        &state.palette[..colors as usize * 3],
        &mut state.mapper,
    )
    .ok_or(-1)?;
    state.input_was_mapped = true;
    Ok(mapped)
}

#[no_mangle]
pub extern "C" fn set_global_palette(len: u32) -> i32 {
    let state = unsafe { &mut *STATE.0.get() };
    if len == 0 {
        state.global_len = 0;
        return 0;
    }
    if len > 256 {
        return -1;
    }
    let byte_len = len as usize * 3;
    state.global_palette[..byte_len].copy_from_slice(&state.palette[..byte_len]);
    state.global_len = len as u16;
    0
}

#[no_mangle]
pub extern "C" fn map_compact_and_remap_in_place(input_len: u32, colors: u32) -> i32 {
    let state = unsafe { &mut *STATE.0.get() };
    state.worker_hash = 0;
    state.worker_used_global = 0;
    let compact = match map_input(state, input_len, colors, map_compact_in_place) {
        Ok(compact) => compact,
        Err(status) => return status,
    };
    let local_len = compact.len as usize;
    let global_len = state.global_len as usize;
    let mut used_global = false;
    if global_len != 0 && palette_depth(local_len) == palette_depth(global_len) {
        let mut remap = [0u8; 256];
        let mut identity = true;
        let mut all_found = true;
        for (local, target) in remap.iter_mut().enumerate().take(local_len) {
            let color = compact.colors[local];
            if let Some(global) = (0..global_len)
                .find(|&index| state.global_palette[index * 3..index * 3 + 3] == color)
            {
                *target = global as u8;
                identity &= global == local;
            } else {
                all_found = false;
                break;
            }
        }
        if all_found {
            if !identity {
                let pixels = (input_len / 4) as usize;
                let slice =
                    unsafe { core::slice::from_raw_parts_mut(input_start() as *mut u8, pixels) };
                for old in slice {
                    *old = remap[usize::from(*old)];
                }
            }
            used_global = true;
        }
    }
    state.palette[..local_len * 3].copy_from_slice(&compact.colors.as_flattened()[..local_len * 3]);
    state.worker_hash = compact.hash as i32;
    state.worker_used_global = u32::from(used_global);
    local_len as i32
}

#[no_mangle]
pub extern "C" fn worker_hash() -> i32 {
    unsafe { (*STATE.0.get()).worker_hash }
}

#[no_mangle]
pub extern "C" fn worker_used_global() -> u32 {
    unsafe { (*STATE.0.get()).worker_used_global }
}

#[no_mangle]
pub extern "C" fn map_palette(input_len: u32, colors: u32) -> i32 {
    let state = unsafe { &mut *STATE.0.get() };
    map_input(state, input_len, colors, map_in_place).map_or_else(|status| status, |n| n as i32)
}

// The mapped indexes still occupy the first N bytes of the RGBA arena. Keep
// this transient candidate until the host either discards it or promotes it
// into one of two protected slots before admitting the next input frame.
#[no_mangle]
pub extern "C" fn map_retained(input_len: u32, colors: u32) -> i32 {
    let state = unsafe { &mut *STATE.0.get() };
    state.retained_result = RetainedResult::EMPTY;
    if !state.retained_enabled || state.retained_len != input_len || state.retained[0].live {
        return record_retained_result(state, -1, 0);
    }
    if state.generation >= MAX_RETAINED_GENERATION {
        return record_retained_result(state, -1, 0);
    }
    let compact = match map_input(state, input_len, colors, map_compact_in_place) {
        Ok(compact) => compact,
        Err(status) => return record_retained_result(state, status, 0),
    };
    state.retained[0]
        .palette
        .copy_from_slice(compact.colors.as_flattened());
    state.retained[0].palette_len = compact.len;
    state.retained[0].hash = compact.hash as i32;
    match fresh_handle(state, 0) {
        Some(handle) => record_retained_result(state, 0, handle),
        None => record_retained_result(state, -1, 0),
    }
}

#[no_mangle]
pub extern "C" fn promote_retained(handle: u32) -> i32 {
    let state = unsafe { &mut *STATE.0.get() };
    state.retained_result = RetainedResult::EMPTY;
    if checked_slot(state, handle) != Some(0) || !state.retained_enabled {
        return record_retained_result(state, -1, 0);
    }
    let Some(slot) = (1..=2).find(|&slot| !state.retained[slot].live) else {
        return record_retained_result(state, -2, 0);
    };
    if state.generation >= MAX_RETAINED_GENERATION {
        return record_retained_result(state, -1, 0);
    }
    let pixels = (state.retained_len / 4) as usize;
    let Some(end) = retained_ptr(slot, pixels).and_then(|start| start.checked_add(pixels)) else {
        return record_retained_result(state, -1, 0);
    };
    if end > memory_size::<0>() * PAGE_BYTES {
        return record_retained_result(state, -2, 0);
    }
    unsafe {
        core::ptr::copy_nonoverlapping(
            input_start() as *const u8,
            retained_ptr(slot, pixels).unwrap() as *mut u8,
            pixels,
        );
    }
    state.retained[slot] = state.retained[0];
    state.retained[0].live = false;
    match fresh_handle(state, slot) {
        Some(handle) => record_retained_result(state, 0, handle),
        None => record_retained_result(state, -1, 0),
    }
}

#[no_mangle]
pub extern "C" fn release_retained(handle: u32) -> i32 {
    let state = unsafe { &mut *STATE.0.get() };
    let Some(slot) = checked_slot(state, handle) else {
        return -1;
    };
    state.retained[slot].live = false;
    0
}

#[no_mangle]
pub extern "C" fn retained_palette_len(handle: u32) -> i32 {
    let state = unsafe { &*STATE.0.get() };
    checked_slot(state, handle)
        .map(|slot| state.retained[slot].palette_len as i32)
        .unwrap_or(-1)
}

#[no_mangle]
pub extern "C" fn retained_palette_ptr(handle: u32) -> u32 {
    let state = unsafe { &*STATE.0.get() };
    checked_slot(state, handle)
        .map(|slot| state.retained[slot].palette.as_ptr() as u32)
        .unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn retained_hash(handle: u32) -> i32 {
    let state = unsafe { &*STATE.0.get() };
    checked_slot(state, handle)
        .map(|slot| state.retained[slot].hash)
        .unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn same_retained_pixels(first: u32, second: u32) -> i32 {
    let state = unsafe { &*STATE.0.get() };
    let (Some(a), Some(b)) = (checked_slot(state, first), checked_slot(state, second)) else {
        return -1;
    };
    if state.retained[a].hash != state.retained[b].hash {
        return 0;
    }
    let pixels = (state.retained_len / 4) as usize;
    let (Some(a_ptr), Some(b_ptr)) = (retained_ptr(a, pixels), retained_ptr(b, pixels)) else {
        return -1;
    };
    let a_len = state.retained[a].palette_len as usize;
    let b_len = state.retained[b].palette_len as usize;
    let a_slice = unsafe { core::slice::from_raw_parts(a_ptr as *const u8, pixels) };
    let b_slice = unsafe { core::slice::from_raw_parts(b_ptr as *const u8, pixels) };
    if a_len == b_len
        && state.retained[a].palette[..a_len * 3] == state.retained[b].palette[..b_len * 3]
        && a_slice == b_slice
    {
        return if a_slice.iter().all(|&index| usize::from(index) < a_len) {
            1
        } else {
            -1
        };
    }
    for (&a_raw, &b_raw) in a_slice.iter().zip(b_slice) {
        let a_index = usize::from(a_raw);
        let b_index = usize::from(b_raw);
        if a_index >= a_len || b_index >= b_len {
            return -1;
        }
        if state.retained[a].palette[a_index * 3..a_index * 3 + 3]
            != state.retained[b].palette[b_index * 3..b_index * 3 + 3]
        {
            return 0;
        }
    }
    1
}

fn palette_depth(len: usize) -> u32 {
    (usize::BITS - (len.max(2) - 1).leading_zeros()).max(2)
}

#[no_mangle]
pub extern "C" fn capture_global_palette(handle: u32) -> i32 {
    let state = unsafe { &mut *STATE.0.get() };
    let Some(slot) = checked_slot(state, handle) else {
        return -1;
    };
    if state.global_len != 0 {
        return -1;
    }
    state.global_len = state.retained[slot].palette_len;
    state.global_palette = state.retained[slot].palette;
    0
}

#[no_mangle]
pub extern "C" fn remap_retained_global(handle: u32) -> i32 {
    let state = unsafe { &mut *STATE.0.get() };
    let Some(slot) = checked_slot(state, handle) else {
        return -1;
    };
    let local_len = state.retained[slot].palette_len as usize;
    let global_len = state.global_len as usize;
    if slot == 0 || global_len == 0 || palette_depth(local_len) != palette_depth(global_len) {
        return 0;
    }
    let mut remap = [0u8; 256];
    let mut identity = true;
    for (local, target) in remap.iter_mut().enumerate().take(local_len) {
        let color = &state.retained[slot].palette[local * 3..local * 3 + 3];
        let Some(global) =
            (0..global_len).find(|&index| state.global_palette[index * 3..index * 3 + 3] == *color)
        else {
            return 0;
        };
        *target = global as u8;
        identity &= global == local;
    }
    let pixels = (state.retained_len / 4) as usize;
    let Some(pointer) = retained_ptr(slot, pixels) else {
        return -1;
    };
    let slice = unsafe { core::slice::from_raw_parts_mut(pointer as *mut u8, pixels) };
    if identity {
        if slice.iter().any(|&old| usize::from(old) >= local_len) {
            return -1;
        }
    } else {
        for old in slice {
            let index = usize::from(*old);
            if index >= local_len {
                return -1;
            }
            *old = remap[index];
        }
    }
    // The frame now references the global palette. Its expanded colors and
    // pre-remap FNV hash remain identical.
    state.retained[slot].palette = state.global_palette;
    state.retained[slot].palette_len = state.global_len;
    1
}

fn image_data_bound(pixel_count: u32) -> Option<usize> {
    if pixel_count == 0 {
        return None;
    }
    let pixels = pixel_count as usize;
    // Every input pixel produces at most one ordinary code. A full table can
    // cause one extra clear only after at least 3838 misses (depth 8 is the
    // worst case). All codes fit in 12 bits. Count packet sizes separately.
    let clears = pixels.checked_add(3837)?.checked_div(3838)?;
    let codes = pixels.checked_add(clears)?.checked_add(3)?;
    let packed = codes.checked_mul(12)?.checked_add(7)?.checked_div(8)?;
    let blocks = packed.checked_add(253)?.checked_div(254)?;
    packed.checked_add(blocks)?.checked_add(2)
}

#[no_mangle]
pub extern "C" fn lzw_bound(pixel_count: u32) -> u32 {
    image_data_bound(pixel_count)
        .and_then(|bound| u32::try_from(bound).ok())
        .unwrap_or(0)
}

fn image_data_start(input_len: usize) -> Option<usize> {
    input_start().checked_add(input_len / 4)
}

#[no_mangle]
pub extern "C" fn lzw_output_ptr() -> u32 {
    let input_len = unsafe { (*STATE.0.get()).reserved_input_len as usize };
    image_data_start(input_len)
        .and_then(|start| u32::try_from(start).ok())
        .unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn lzw_encode(pixel_count: u32, depth: u32, output_capacity: u32) -> i32 {
    let state = unsafe { &*STATE.0.get() };
    let input_len = state.reserved_input_len as usize;
    if input_len == 0 || (input_len & 3) != 0 || pixel_count as usize != input_len / 4 {
        return -1;
    }
    lzw_encode_from(indexed_start(), pixel_count, depth, output_capacity)
}

#[no_mangle]
pub extern "C" fn lzw_encode_retained(handle: u32, depth: u32, output_capacity: u32) -> i32 {
    let state = unsafe { &*STATE.0.get() };
    let Some(slot) = checked_slot(state, handle) else {
        return -1;
    };
    if !state.retained_enabled || slot == 0 || state.reserved_input_len != state.retained_len {
        return -1;
    }
    let pixels = state.retained_len / 4;
    let bound = lzw_bound(pixels);
    if bound == 0 || output_capacity > bound {
        return -1;
    }
    let Some(pointer) = retained_ptr(slot, pixels as usize) else {
        return -1;
    };
    lzw_encode_from(pointer, pixels, depth, output_capacity)
}

fn lzw_encode_from(index_start: usize, pixel_count: u32, depth: u32, output_capacity: u32) -> i32 {
    if pixel_count == 0 || !(2..=8).contains(&depth) || output_capacity == 0 {
        return -1;
    }
    let state = unsafe { &mut *STATE.0.get() };
    let input_len = state.reserved_input_len as usize;
    let Some(index_end) = index_start.checked_add(pixel_count as usize) else {
        return -1;
    };
    let Some(output_start) = image_data_start(input_len) else {
        return -1;
    };
    let Some(output_end) = output_start.checked_add(output_capacity as usize) else {
        return -1;
    };
    if output_end > u32::MAX as usize || (output_start < index_end && output_end > index_start) {
        return -1;
    }
    if index_end > memory_size::<0>() * PAGE_BYTES || output_end > memory_size::<0>() * PAGE_BYTES {
        return -2;
    }
    // No reference to these disjoint ABI ranges escapes this synchronous call.
    let indices =
        unsafe { core::slice::from_raw_parts(index_start as *const u8, pixel_count as usize) };
    let output = unsafe {
        core::slice::from_raw_parts_mut(output_start as *mut u8, output_capacity as usize)
    };
    let (slots, entries) = state.scratch.lzw_tables();
    match encode_lzw(indices, depth as u8, output, slots, entries) {
        Ok(length) => length as i32,
        Err(LzwError::InvalidDepth | LzwError::InvalidIndex) => -1,
        Err(LzwError::OutputTooSmall) => -2,
    }
}
