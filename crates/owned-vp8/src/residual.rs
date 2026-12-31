// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP
// Original token encoder; tree, scan and band constants: RFC 6386 section 13.

use crate::{default_coeff_probs::DEFAULT_COEFF_PROBS, rate::BoolSink, EncodeError};

pub(crate) const SCAN: [usize; 16] = [0, 1, 4, 8, 5, 2, 3, 6, 9, 12, 13, 10, 7, 11, 14, 15];
const BANDS: [usize; 16] = [0, 1, 2, 3, 6, 4, 5, 6, 6, 6, 6, 6, 6, 6, 6, 7];

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
fn scan_end(values: &[i16; 16], start: usize) -> usize {
    (start..16)
        .rfind(|&i| values[SCAN[i]] != 0)
        .map_or(start, |i| i + 1)
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
fn scan_end(values: &[i16; 16], start: usize) -> usize {
    use core::arch::wasm32::{
        i16x8, i8x16_bitmask, i8x16_narrow_i16x8, i8x16_ne, i8x16_splat, i8x16_swizzle, u8x16,
    };
    let lanes = |[a, b, c, d, e, f, g, h]: [i16; 8]| i16x8(a, b, c, d, e, f, g, h);
    let halves = values.as_chunks::<8>().0;
    // Signed saturation preserves zero and nonzero, including both i16 extremes.
    let levels = i8x16_narrow_i16x8(lanes(halves[0]), lanes(halves[1]));
    let [a, b, c, d, e, f, g, h, i, j, k, l, m, n, o, p] = SCAN.map(|index| index as u8);
    let order = u8x16(a, b, c, d, e, f, g, h, i, j, k, l, m, n, o, p);
    let nonzero = i8x16_ne(i8x16_swizzle(levels, order), i8x16_splat(0));
    let mask = i8x16_bitmask(nonzero);
    (16 - mask.leading_zeros() as usize).max(start)
}

/// Coefficients are in raster order. `plane=0` omits DC (supplied by Y2).
/// A zero token guarantees a later nonzero, so its successor omits the EOB node.
pub(crate) fn encode_block(
    writer: &mut impl BoolSink,
    values: &[i16; 16],
    plane: usize,
    mut context: usize,
) -> Result<bool, EncodeError> {
    let start = usize::from(plane == 0);
    let end = scan_end(values, start);
    if end == start {
        let base = (plane * 8 + BANDS[start]) * 33 + context * 11;
        writer.write_coeff(base, DEFAULT_COEFF_PROBS[base], false)?;
        return Ok(false);
    }
    let mut previous_zero = false;
    for position in start..16 {
        let group = (plane * 8 + BANDS[position]) * 3 + context;
        let base = group * 11;
        let probs = &DEFAULT_COEFF_PROBS[base..][..11];
        // The last nonzero cannot leave EOB suppressed.
        if position == end {
            writer.write_coeff(base, probs[0], false)?;
            break;
        }
        let value = values[SCAN[position]];
        let abs = i32::from(value).unsigned_abs() as usize;
        if writer.price_small_token(group, abs) {
            if position == start && context == 0 {
                writer.write_coeff(base, probs[0], true)?;
            }
            context = abs.min(2);
            previous_zero = abs == 0;
            continue;
        }
        if !previous_zero {
            writer.write_coeff(base, probs[0], true)?;
        }
        writer.write_coeff(base + 1, probs[1], abs != 0)?;
        if abs == 0 {
            context = 0;
            previous_zero = true;
            continue;
        }
        previous_zero = false;
        writer.write_coeff(base + 2, probs[2], abs != 1)?;
        if abs > 1 {
            writer.write_coeff(base + 3, probs[3], abs > 4)?;
            if abs <= 4 {
                writer.write_coeff(base + 4, probs[4], abs != 2)?;
                if abs != 2 {
                    writer.write_coeff(base + 5, probs[5], abs == 4)?;
                }
            } else {
                let (category, value_base, extra): (usize, usize, &[u8]) = match abs {
                    5..=6 => (0, 5, &[159]),
                    7..=10 => (1, 7, &[165, 145]),
                    11..=18 => (2, 11, &[173, 148, 140]),
                    19..=34 => (3, 19, &[176, 155, 140, 135]),
                    35..=66 => (4, 35, &[180, 157, 141, 134, 130]),
                    67..=2114 => (
                        5,
                        67,
                        &[254, 254, 243, 230, 196, 177, 153, 140, 133, 130, 129],
                    ),
                    _ => return Err(EncodeError::InvalidInput),
                };
                writer.write_coeff(base + 6, probs[6], category >= 2)?;
                if category < 2 {
                    writer.write_coeff(base + 7, probs[7], category == 1)?;
                } else {
                    writer.write_coeff(base + 8, probs[8], category >= 4)?;
                    let branch = if category < 4 { 9 } else { 10 };
                    writer.write_coeff(base + branch, probs[branch], category & 1 != 0)?;
                }
                let offset = abs - value_base;
                let mut shift = extra.len();
                for &probability in extra {
                    shift -= 1;
                    writer.write(probability, (offset >> shift) & 1 != 0)?;
                }
            }
        }
        writer.bit(value < 0)?;
        context = abs.min(2);
    }
    Ok(end > start)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rate::RateCounter;

    #[derive(Default)]
    struct BitRate(RateCounter);

    impl BoolSink for BitRate {
        fn write(&mut self, p: u8, bit: bool) -> Result<(), EncodeError> {
            self.0.write(p, bit)
        }
    }

    #[test]
    fn small_token_rates_match_bit_walk() {
        for plane in 0..4 {
            for context in 0..3 {
                for index in SCAN {
                    for level in [
                        -2115, -2114, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 2114, 2115,
                    ] {
                        for fill in [0, 1, 2] {
                            let mut block = [fill; 16];
                            block[index] = level;
                            let mut direct = RateCounter::default();
                            let mut bits = BitRate::default();
                            assert_eq!(
                                encode_block(&mut direct, &block, plane, context),
                                encode_block(&mut bits, &block, plane, context)
                            );
                            assert_eq!(direct.cost, bits.0.cost);
                        }
                    }
                }
            }
        }
    }
}
