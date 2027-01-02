// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP
// In-place SIMD128 downscale and cache-tiled 90/180/270 rotation for opaque RGBA/BGRX input.

/// Transform raw packed 4-byte source pixels inside `buf` into opaque RGBA at
/// `buf[..dst_w * dst_h * 4]` without resizing `buf`.
///
/// Memory layout contract:
/// - `rotation == 0`: caller writes source bytes into `buf[..src_len]`;
///   requires `buf.len() >= src_len` and `dst_w <= src_w && dst_h <= src_h`.
/// - `rotation != 0`: caller writes source bytes into
///   `buf[dst_len..dst_len + src_len]`; requires `buf.len() >= dst_len + src_len`
///   and orientation-adjusted `dst_w <= rot_src_w && dst_h <= rot_src_h`.
pub(crate) fn transform_input_buffer(
    buf: &mut [u8],
    src_w: usize,
    src_h: usize,
    dst_w: usize,
    dst_h: usize,
    rotation: u32,
    swap_rb: bool,
) -> bool {
    if src_w == 0 || src_h == 0 || dst_w == 0 || dst_h == 0 {
        return false;
    }
    let (rot_src_w, rot_src_h) = match rotation {
        0 | 180 => (src_w, src_h),
        90 | 270 => (src_h, src_w),
        _ => return false,
    };
    if dst_w > rot_src_w || dst_h > rot_src_h {
        return false;
    }
    let Some(src_len) = src_w.checked_mul(src_h).and_then(|p| p.checked_mul(4)) else {
        return false;
    };
    let Some(dst_len) = dst_w.checked_mul(dst_h).and_then(|p| p.checked_mul(4)) else {
        return false;
    };

    if rotation == 0 {
        if buf.len() < src_len {
            return false;
        }
        let work = &mut buf[..src_len];
        if dst_w == src_w && dst_h == src_h {
            normalize_opaque_in_place(work, swap_rb);
        } else {
            downscale_in_place(work, src_w, src_h, dst_w, dst_h, swap_rb);
        }
        return true;
    }

    let Some(needed) = dst_len.checked_add(src_len) else {
        return false;
    };
    if buf.len() < needed {
        return false;
    }
    let (dst_buf, src_rest) = buf.split_at_mut(dst_len);
    let src_buf = &mut src_rest[..src_len];
    let (mid_w, mid_h) = if rotation == 90 || rotation == 270 {
        (dst_h, dst_w)
    } else {
        (dst_w, dst_h)
    };
    let (rot_src, rot_swap) = if mid_w != src_w || mid_h != src_h {
        downscale_in_place(src_buf, src_w, src_h, mid_w, mid_h, swap_rb);
        (&src_buf[..mid_w * mid_h * 4], false)
    } else {
        (&src_buf[..src_len], swap_rb)
    };
    rotate_opaque_rgba(rot_src, mid_w, mid_h, dst_buf, rotation, rot_swap);
    true
}

#[inline(always)]
fn load_opaque_bytes(px: &[u8], swap_rb: bool) -> [u8; 4] {
    if swap_rb {
        [px[2], px[1], px[0], 255]
    } else {
        [px[0], px[1], px[2], 255]
    }
}

fn normalize_opaque_in_place(buf: &mut [u8], swap_rb: bool) {
    #[cfg(target_feature = "simd128")]
    {
        use core::arch::wasm32::{
            i8x16, u32x4_splat, u8x16_swizzle, v128_load, v128_or, v128_store,
        };
        let swap_mask = i8x16(2, 1, 0, 3, 6, 5, 4, 7, 10, 9, 8, 11, 14, 13, 12, 15);
        let alpha_mask = u32x4_splat(0xff00_0000);
        let (blocks, tail) = buf.as_chunks_mut::<16>();
        for block in blocks {
            // SAFETY: block holds 16 bytes; wasm32 v128_load/v128_store accept any alignment.
            unsafe {
                let ptr = block.as_mut_ptr();
                let mut v = v128_load(ptr.cast());
                if swap_rb {
                    v = u8x16_swizzle(v, swap_mask);
                }
                v128_store(ptr.cast(), v128_or(v, alpha_mask));
            }
        }
        for px in tail.as_chunks_mut::<4>().0 {
            if swap_rb {
                px.swap(0, 2);
            }
            px[3] = 255;
        }
    }
    #[cfg(not(target_feature = "simd128"))]
    {
        for px in buf.as_chunks_mut::<4>().0 {
            if swap_rb {
                px.swap(0, 2);
            }
            px[3] = 255;
        }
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

#[inline(always)]
#[allow(clippy::too_many_arguments)]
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
    let src_w_u32 = src_w as u32;
    let src_h_u32 = src_h as u32;
    let dst_w_u32 = dst_w as u32;
    let dst_h_u32 = dst_h as u32;
    let max_x = ((src_w - 1) * 256) as i32;
    let max_y = ((src_h - 1) * 256) as i32;
    let y_step_num = src_h_u32 * 256;
    let x_step_num = src_w_u32 * 256;
    let y_step_q = y_step_num / dst_h_u32;
    let y_step_r = y_step_num % dst_h_u32;
    let x_step_q = x_step_num / dst_w_u32;
    let x_step_r = x_step_num % dst_w_u32;
    let base = buf.as_mut_ptr();

    let mut y_q = (src_h_u32 * 128) / dst_h_u32;
    let mut y_r = (src_h_u32 * 128) % dst_h_u32;
    for dy in 0..dst_h {
        let y_q8 = (y_q as i32 - 128).clamp(0, max_y) as usize;
        let sy0 = y_q8 >> 8;
        let sy1 = (sy0 + 1).min(src_h - 1);
        let wy = (y_q8 & 255) as u32;
        let mut x_q = (src_w_u32 * 128) / dst_w_u32;
        let mut x_r = (src_w_u32 * 128) % dst_w_u32;
        // SAFETY: For dst <= src, centered sampling yields sy0 >= dy and sx0 >= dx,
        // so row-major writes never clobber any still-needed source pixel.
        unsafe {
            let r0 = base.add(sy0 * src_stride);
            let r1 = base.add(sy1 * src_stride);
            let out_row = base.add(dy * dst_stride);
            for dx in 0..dst_w {
                let x_q8 = (x_q as i32 - 128).clamp(0, max_x) as usize;
                let sx0 = x_q8 >> 8;
                let sx1 = (sx0 + 1).min(src_w - 1);
                let wx = (x_q8 & 255) as u32;
                bilinear_pixel(r0, r1, sx0, sx1, wx, wy, out_row.add(dx * 4), swap_rb);
                x_q += x_step_q;
                x_r += x_step_r;
                if x_r >= dst_w_u32 {
                    x_r -= dst_w_u32;
                    x_q += 1;
                }
            }
        }
        y_q += y_step_q;
        y_r += y_step_r;
        if y_r >= dst_h_u32 {
            y_r -= dst_h_u32;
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
                dst_px[total - 1 - i] = load_opaque_bytes(&src_px[i], swap_rb);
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
                                load_opaque_bytes(&src_px[srow + tx], swap_rb);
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
                                load_opaque_bytes(&src_px[srow + tx], swap_rb);
                        }
                    }
                    for (r, row) in tile.as_chunks::<TILE>().0.iter().take(tw).enumerate() {
                        let dy = src_w - bx - tw + r;
                        let drow = dy * dst_w + by;
                        dst_px[drow..drow + th].copy_from_slice(&row[..th]);
                    }
                }
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::transform_input_buffer;

    fn make_bgrx(w: usize, h: usize) -> Vec<u8> {
        let mut buf = Vec::with_capacity(w * h * 4);
        for y in 0..h {
            for x in 0..w {
                let r = ((x * 19 + y * 37 + 5) & 255) as u8;
                let g = ((x * 11 + y * 53 + 17) & 255) as u8;
                let b = ((x * 29 + y * 13 + 91) & 255) as u8;
                buf.extend_from_slice(&[b, g, r, 180]);
            }
        }
        buf
    }

    #[test]
    fn box2x_in_place_matches_reference_and_swaps_bgrx() {
        let (src_w, src_h, dst_w, dst_h) = (18, 12, 9, 6);
        let src = make_bgrx(src_w, src_h);
        let mut buf = src.clone();
        assert!(transform_input_buffer(
            &mut buf, src_w, src_h, dst_w, dst_h, 0, true
        ));
        for dy in 0..dst_h {
            for dx in 0..dst_w {
                let avg = |ch: usize| -> u8 {
                    ((u16::from(src[((dy * 2) * src_w + dx * 2) * 4 + ch])
                        + u16::from(src[((dy * 2) * src_w + dx * 2 + 1) * 4 + ch])
                        + u16::from(src[((dy * 2 + 1) * src_w + dx * 2) * 4 + ch])
                        + u16::from(src[((dy * 2 + 1) * src_w + dx * 2 + 1) * 4 + ch])
                        + 2)
                        >> 2) as u8
                };
                let di = (dy * dst_w + dx) * 4;
                assert_eq!(&buf[di..di + 4], &[avg(2), avg(1), avg(0), 255]);
            }
        }
    }

    #[test]
    fn bilinear_in_place_matches_reference() {
        let (src_w, src_h, dst_w, dst_h) = (15, 9, 10, 6);
        let src = make_bgrx(src_w, src_h);
        let mut buf = src.clone();
        assert!(transform_input_buffer(
            &mut buf, src_w, src_h, dst_w, dst_h, 0, true
        ));
        for dy in 0..dst_h {
            let y_q8 = (((2 * dy + 1) * src_h * 256) / (2 * dst_h)) as i32 - 128;
            let y_q8 = y_q8.clamp(0, ((src_h - 1) * 256) as i32) as usize;
            let sy0 = y_q8 >> 8;
            let sy1 = (sy0 + 1).min(src_h - 1);
            let wy = (y_q8 & 255) as u32;
            for dx in 0..dst_w {
                let x_q8 = (((2 * dx + 1) * src_w * 256) / (2 * dst_w)) as i32 - 128;
                let x_q8 = x_q8.clamp(0, ((src_w - 1) * 256) as i32) as usize;
                let sx0 = x_q8 >> 8;
                let sx1 = (sx0 + 1).min(src_w - 1);
                let wx = (x_q8 & 255) as u32;
                let interp = |ch: usize| -> u8 {
                    let w00 = (256 - wx) * (256 - wy);
                    let w01 = wx * (256 - wy);
                    let w10 = (256 - wx) * wy;
                    let w11 = wx * wy;
                    ((w00 * u32::from(src[(sy0 * src_w + sx0) * 4 + ch])
                        + w01 * u32::from(src[(sy0 * src_w + sx1) * 4 + ch])
                        + w10 * u32::from(src[(sy1 * src_w + sx0) * 4 + ch])
                        + w11 * u32::from(src[(sy1 * src_w + sx1) * 4 + ch])
                        + 32_768)
                        >> 16) as u8
                };
                let di = (dy * dst_w + dx) * 4;
                assert_eq!(&buf[di..di + 4], &[interp(2), interp(1), interp(0), 255]);
            }
        }
    }

    #[test]
    fn rotations_match_canvas_coordinates_and_support_scaled_rotation() {
        let (src_w, src_h) = (20, 12);
        let src = make_bgrx(src_w, src_h);
        for rot in [90u32, 180, 270] {
            let (dst_w, dst_h) = if rot == 180 {
                (src_w, src_h)
            } else {
                (src_h, src_w)
            };
            let dst_len = dst_w * dst_h * 4;
            let mut buf = vec![0u8; dst_len + src.len()];
            buf[dst_len..].copy_from_slice(&src);
            assert!(transform_input_buffer(
                &mut buf, src_w, src_h, dst_w, dst_h, rot, true
            ));
            for sy in 0..src_h {
                for sx in 0..src_w {
                    let (dx, dy) = match rot {
                        90 => (src_h - 1 - sy, sx),
                        180 => (src_w - 1 - sx, src_h - 1 - sy),
                        270 => (sy, src_w - 1 - sx),
                        _ => unreachable!(),
                    };
                    let si = (sy * src_w + sx) * 4;
                    let di = (dy * dst_w + dx) * 4;
                    assert_eq!(&buf[di..di + 4], &[src[si + 2], src[si + 1], src[si], 255]);
                }
            }
        }

        // Scaled + rotated (20x12 -> 10x6 -> rot90 -> 6x10).
        let (dst_w, dst_h) = (6, 10);
        let dst_len = dst_w * dst_h * 4;
        let mut buf = vec![0u8; dst_len + src.len()];
        buf[dst_len..].copy_from_slice(&src);
        assert!(transform_input_buffer(
            &mut buf, src_w, src_h, dst_w, dst_h, 90, true
        ));
        assert_eq!(buf[3], 255);

        // Reject upscale, invalid rotation, and short buffers.
        assert!(!transform_input_buffer(
            &mut [0u8; 64],
            2,
            2,
            4,
            4,
            0,
            false
        ));
        assert!(!transform_input_buffer(
            &mut [0u8; 64],
            2,
            2,
            2,
            2,
            45,
            false
        ));
        assert!(!transform_input_buffer(
            &mut [0u8; 16],
            2,
            2,
            2,
            2,
            90,
            false
        ));
    }
}
