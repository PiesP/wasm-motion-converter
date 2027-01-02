// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP
// Prediction arithmetic follows RFC 6386 sections 12.2 and 12.3.

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub(crate) enum LargeMode {
    Dc = 0,
    Vertical = 1,
    Horizontal = 2,
    TrueMotion = 3,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub(crate) enum SmallMode {
    Dc = 0,
    TrueMotion = 1,
    VerticalEdge = 2,
    HorizontalEdge = 3,
    LeftDown = 4,
    RightDown = 5,
    VerticalRight = 6,
    VerticalLeft = 7,
    HorizontalDown = 8,
    HorizontalUp = 9,
}

fn predict_square<const N: usize, const LEN: usize>(
    top: &[u8],
    left: &[u8],
    top_left: u8,
    has_top: bool,
    has_left: bool,
    mode: LargeMode,
) -> [u8; LEN] {
    assert!(!has_top || top.len() >= N);
    assert!(!has_left || left.len() >= N);
    let mut result = [0; LEN];
    match mode {
        LargeMode::Dc => {
            let dc = if !has_top && !has_left {
                128
            } else {
                let mut sum = 0u32;
                if has_top {
                    sum += top[..N].iter().map(|&v| u32::from(v)).sum::<u32>();
                }
                if has_left {
                    sum += left[..N].iter().map(|&v| u32::from(v)).sum::<u32>();
                }
                let count = N * (usize::from(has_top) + usize::from(has_left));
                ((sum + (count / 2) as u32) / count as u32) as u8
            };
            result.fill(dc);
        }
        LargeMode::Vertical => {
            if has_top {
                let row = &top[..N];
                for dst in result.chunks_exact_mut(N) {
                    dst.copy_from_slice(row);
                }
            } else {
                result.fill(127);
            }
        }
        LargeMode::Horizontal => {
            if has_left {
                for (y, dst) in result.chunks_exact_mut(N).enumerate() {
                    dst.fill(left[y]);
                }
            } else {
                result.fill(129);
            }
        }
        LargeMode::TrueMotion => {
            #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
            {
                if N == 16 && LEN == 256 && has_top {
                    use core::arch::wasm32::{
                        i16x8_add, i16x8_splat, i16x8_sub, u16x8_extend_high_u8x16,
                        u16x8_extend_low_u8x16, u8x16_narrow_i16x8, v128_load, v128_store,
                    };
                    // SAFETY: `has_top` guarantees `top.len() >= 16`; `v128_load` allows unaligned addresses.
                    let top_v = unsafe { v128_load(top.as_ptr().cast()) };
                    let tl = i16::from(top_left);
                    let top_lo = i16x8_sub(u16x8_extend_low_u8x16(top_v), i16x8_splat(tl));
                    let top_hi = i16x8_sub(u16x8_extend_high_u8x16(top_v), i16x8_splat(tl));
                    for y in 0..16 {
                        let l = i16x8_splat(i16::from(if has_left { left[y] } else { 129 }));
                        let row = u8x16_narrow_i16x8(i16x8_add(l, top_lo), i16x8_add(l, top_hi));
                        // SAFETY: `y < 16` and `result.len() == 256`.
                        unsafe { v128_store(result.as_mut_ptr().add(y * 16).cast(), row) };
                    }
                    return result;
                }
            }
            let tl = i32::from(top_left);
            for y in 0..N {
                let l = i32::from(if has_left { left[y] } else { 129 }) - tl;
                let row = &mut result[y * N..y * N + N];
                if has_top {
                    for x in 0..N {
                        row[x] = (l + i32::from(top[x])).clamp(0, 255) as u8;
                    }
                } else {
                    row.fill((l + 127).clamp(0, 255) as u8);
                }
            }
        }
    }
    result
}

/// The caller supplies reconstructed edge pixels. A missing top or left edge
/// receives VP8's virtual value 127 or 129, respectively. `top_left` is the
/// decoder's corner value, including the virtual corner at a frame edge.
pub(crate) fn predict_large(
    top: &[u8],
    left: &[u8],
    top_left: u8,
    has_top: bool,
    has_left: bool,
    mode: LargeMode,
) -> [u8; 256] {
    predict_square::<16, 256>(top, left, top_left, has_top, has_left, mode)
}

pub(crate) fn predict_uv(
    top: &[u8],
    left: &[u8],
    top_left: u8,
    has_top: bool,
    has_left: bool,
    mode: LargeMode,
) -> [u8; 64] {
    predict_square::<8, 64>(top, left, top_left, has_top, has_left, mode)
}

#[inline]
fn avg3(a: u8, b: u8, c: u8) -> u8 {
    ((u16::from(a) + 2 * u16::from(b) + u16::from(c) + 2) >> 2) as u8
}

#[inline]
fn avg2(a: u8, b: u8) -> u8 {
    ((u16::from(a) + u16::from(b) + 1) >> 1) as u8
}

/// The caller supplies the eight reconstructed top samples, four left samples
/// and corner after applying macroblock-edge replication/virtual pixel rules.
pub(crate) fn predict_i4(top: &[u8; 8], left: &[u8; 4], top_left: u8, mode: SmallMode) -> [u8; 16] {
    // RFC 6386 section 12.3 constructs E from bottom-left through the
    // corner to top-right. The caller has already supplied virtual edges.
    let tf = |i: usize| avg3(top[i - 1], top[i], top[(i + 1).min(7)]);
    let th = |i: usize| avg2(top[i], top[i + 1]);
    let make_e = || {
        [
            left[3], left[2], left[1], left[0], top_left, top[0], top[1], top[2], top[3],
        ]
    };
    match mode {
        SmallMode::LeftDown => {
            return std::array::from_fn(|index| tf(index / 4 + index % 4 + 1));
        }
        SmallMode::RightDown => {
            let e = make_e();
            let ef = |i: usize| avg3(e[i - 1], e[i], e[i + 1]);
            return std::array::from_fn(|index| ef(4 + index % 4 - index / 4));
        }
        SmallMode::VerticalRight => {
            let e = make_e();
            let ef = |i: usize| avg3(e[i - 1], e[i], e[i + 1]);
            let eh = |i: usize| avg2(e[i], e[i + 1]);
            return [
                eh(4),
                eh(5),
                eh(6),
                eh(7),
                ef(4),
                ef(5),
                ef(6),
                ef(7),
                ef(3),
                eh(4),
                eh(5),
                eh(6),
                ef(2),
                ef(4),
                ef(5),
                ef(6),
            ];
        }
        SmallMode::VerticalLeft => {
            return [
                th(0),
                th(1),
                th(2),
                th(3),
                tf(1),
                tf(2),
                tf(3),
                tf(4),
                th(1),
                th(2),
                th(3),
                tf(5),
                tf(2),
                tf(3),
                tf(4),
                tf(6),
            ];
        }
        SmallMode::HorizontalDown => {
            let e = make_e();
            let ef = |i: usize| avg3(e[i - 1], e[i], e[i + 1]);
            let eh = |i: usize| avg2(e[i], e[i + 1]);
            return [
                eh(3),
                ef(4),
                ef(5),
                ef(6),
                eh(2),
                ef(3),
                eh(3),
                ef(4),
                eh(1),
                ef(2),
                eh(2),
                ef(3),
                eh(0),
                ef(1),
                eh(1),
                ef(2),
            ];
        }
        SmallMode::HorizontalUp => {
            let lf = |i: usize| avg3(left[i - 1], left[i], left[(i + 1).min(3)]);
            let lh = |i: usize| avg2(left[i], left[i + 1]);
            return [
                lh(0),
                lf(1),
                lh(1),
                lf(2),
                lh(1),
                lf(2),
                lh(2),
                lf(3),
                lh(2),
                lf(3),
                left[3],
                left[3],
                left[3],
                left[3],
                left[3],
                left[3],
            ];
        }
        SmallMode::Dc => {
            let dc = ((4u16
                + top[..4]
                    .iter()
                    .chain(left)
                    .map(|&v| u16::from(v))
                    .sum::<u16>())
                >> 3) as u8;
            return [dc; 16];
        }
        SmallMode::TrueMotion => {
            let mut result = [0u8; 16];
            let tl = i32::from(top_left);
            for y in 0..4 {
                let l = i32::from(left[y]) - tl;
                let row = y * 4;
                result[row] = (l + i32::from(top[0])).clamp(0, 255) as u8;
                result[row + 1] = (l + i32::from(top[1])).clamp(0, 255) as u8;
                result[row + 2] = (l + i32::from(top[2])).clamp(0, 255) as u8;
                result[row + 3] = (l + i32::from(top[3])).clamp(0, 255) as u8;
            }
            return result;
        }
        SmallMode::VerticalEdge => {
            let r = [
                avg3(top_left, top[0], top[1]),
                avg3(top[0], top[1], top[2]),
                avg3(top[1], top[2], top[3]),
                avg3(top[2], top[3], top[4]),
            ];
            return [
                r[0], r[1], r[2], r[3], r[0], r[1], r[2], r[3], r[0], r[1], r[2], r[3], r[0], r[1],
                r[2], r[3],
            ];
        }
        SmallMode::HorizontalEdge => {
            let c0 = avg3(top_left, left[0], left[1]);
            let c1 = avg3(left[0], left[1], left[2]);
            let c2 = avg3(left[1], left[2], left[3]);
            let c3 = avg3(left[2], left[3], left[3]);
            return [
                c0, c0, c0, c0, c1, c1, c1, c1, c2, c2, c2, c2, c3, c3, c3, c3,
            ];
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_macroblock_modes_and_edges() {
        let top: Vec<u8> = (0..16).map(|x| x * 9).collect();
        let left: Vec<u8> = (0..16).map(|y| 255 - y * 7).collect();
        let original_top = top.clone();
        let original_left = left.clone();
        let dc = predict_large(&top, &left, 53, true, true, LargeMode::Dc);
        let expected = ((top.iter().map(|&v| u32::from(v)).sum::<u32>()
            + left.iter().map(|&v| u32::from(v)).sum::<u32>()
            + 16)
            >> 5) as u8;
        assert_eq!(dc, [expected; 256]);
        assert_eq!(
            predict_large(&[], &[], 53, false, false, LargeMode::Dc),
            [128; 256]
        );
        assert_eq!(
            predict_large(&top, &left, 53, false, true, LargeMode::Dc)[0],
            ((left.iter().map(|&v| u32::from(v)).sum::<u32>() + 8) >> 4) as u8
        );
        assert_eq!(
            predict_large(&top, &left, 53, true, false, LargeMode::Dc)[0],
            ((top.iter().map(|&v| u32::from(v)).sum::<u32>() + 8) >> 4) as u8
        );
        let vertical = predict_large(&top, &left, 53, true, true, LargeMode::Vertical);
        let horizontal = predict_large(&top, &left, 53, true, true, LargeMode::Horizontal);
        assert_eq!(&vertical[0..16], top.as_slice());
        assert_eq!(&vertical[240..256], top.as_slice());
        assert_eq!(horizontal[0], 255);
        assert_eq!(&horizontal[16..32], &[248; 16]);
        let tm = predict_large(&top, &left, 53, true, true, LargeMode::TrueMotion);
        assert_eq!(tm[0], 202);
        assert_eq!(tm[15], 255);
        assert_eq!(tm[15 * 16], 97);
        assert_eq!(
            predict_large(&top, &left, 53, false, true, LargeMode::Vertical),
            [127; 256]
        );
        assert_eq!(
            predict_large(&top, &left, 53, true, false, LargeMode::Horizontal),
            [129; 256]
        );
        assert_eq!(top, original_top);
        assert_eq!(left, original_left);
    }

    #[test]
    fn chroma_modes_have_eight_sample_rounding() {
        let top = [1, 2, 3, 4, 5, 6, 7, 8];
        let left = [10, 20, 30, 40, 50, 60, 70, 80];
        assert_eq!(
            predict_uv(&top, &left, 0, true, true, LargeMode::Dc),
            [25; 64]
        );
        assert_eq!(
            predict_uv(&[], &[], 0, false, false, LargeMode::Dc),
            [128; 64]
        );
        assert_eq!(
            predict_uv(&top, &left, 255, true, true, LargeMode::TrueMotion),
            [0; 64]
        );
        assert_eq!(
            predict_uv(&top, &left, 0, true, true, LargeMode::TrueMotion)[63],
            88
        );
    }

    #[test]
    fn four_by_four_filtered_edges_and_clamps() {
        let top = [10, 20, 40, 80, 160, 200, 220, 240];
        let left = [5, 30, 90, 250];
        assert_eq!(predict_i4(&top, &left, 2, SmallMode::Dc), [66; 16]);
        let ve = predict_i4(&top, &left, 2, SmallMode::VerticalEdge);
        assert_eq!(&ve[..4], &[11, 23, 45, 90]);
        assert_eq!(&ve[12..], &[11, 23, 45, 90]);
        let he = predict_i4(&top, &left, 2, SmallMode::HorizontalEdge);
        assert_eq!([he[0], he[4], he[8], he[12]], [11, 39, 115, 210]);
        let tm = predict_i4(&top, &left, 2, SmallMode::TrueMotion);
        assert_eq!(tm[0], 13);
        assert_eq!(tm[3], 83);
        let high = predict_i4(&[255; 8], &[255; 4], 0, SmallMode::TrueMotion);
        let low = predict_i4(&[0; 8], &[0; 4], 255, SmallMode::TrueMotion);
        assert_eq!(high, [255; 16]);
        assert_eq!(low, [0; 16]);
    }
}
