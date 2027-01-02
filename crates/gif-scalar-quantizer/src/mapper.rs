//! In-place mapping of prepared RGB pixels to GIF palette indices.

use crate::palette::nearest_index;
#[cfg(target_feature = "simd128")]
use core::arch::wasm32::{
    i16x8, i16x8_sub, i32x4, i32x4_add, i32x4_dot_i16x8, i32x4_extract_lane, i32x4_min, i32x4_shl,
    i32x4_splat, i32x4_sub, v128, v128_or,
};

struct PaletteSearch<'a> {
    packed: &'a [u8],
    #[cfg(target_feature = "simd128")]
    groups: [[v128; 2]; 64],
}

impl<'a> PaletteSearch<'a> {
    #[cfg(not(target_feature = "simd128"))]
    fn new(packed: &'a [u8]) -> Self {
        Self { packed }
    }

    #[cfg(not(target_feature = "simd128"))]
    fn nearest(&self, rgb: [u8; 3]) -> u8 {
        nearest_index(rgb, self.packed)
    }

    #[cfg(target_feature = "simd128")]
    fn new(packed: &'a [u8]) -> Self {
        // Pack four colors into two i16x8 vectors: (r, g) pairs and (b, 0) pairs.
        // Missing lanes use 1024 so their squared distance exceeds every valid color.
        let mut groups = [[i32x4_splat(0); 2]; 64];
        for (entry, colors) in groups.iter_mut().zip(packed.chunks(12)) {
            let lane =
                |at: usize, ch: usize| colors.get(at * 3 + ch).map_or(1024, |&n| i16::from(n));
            entry[0] = i16x8(
                lane(0, 0),
                lane(0, 1),
                lane(1, 0),
                lane(1, 1),
                lane(2, 0),
                lane(2, 1),
                lane(3, 0),
                lane(3, 1),
            );
            entry[1] = i16x8(lane(0, 2), 0, lane(1, 2), 0, lane(2, 2), 0, lane(3, 2), 0);
        }
        Self { packed, groups }
    }

    #[cfg(target_feature = "simd128")]
    fn nearest(&self, rgb: [u8; 3]) -> u8 {
        if self.packed.len() <= 24 {
            return nearest_index(rgb, self.packed);
        }
        let q_rg = i32x4_splat(i32::from(rgb[0]) | (i32::from(rgb[1]) << 16));
        let q_b = i32x4_splat(i32::from(rgb[2]));
        // The low byte ranks equal distances in reverse palette order.
        // Even the padded maximum (3 * 1024²) fits a signed lane after the shift.
        let mut best = i32x4_splat(i32::MAX);
        let mut tie = i32x4(255, 254, 253, 252);
        for &[rg, b] in &self.groups[..self.packed.len().div_ceil(12)] {
            let drg = i16x8_sub(q_rg, rg);
            let db = i16x8_sub(q_b, b);
            let dist = i32x4_add(i32x4_dot_i16x8(drg, drg), i32x4_dot_i16x8(db, db));
            best = i32x4_min(best, v128_or(i32x4_shl(dist, 8), tie));
            tie = i32x4_sub(tie, i32x4_splat(4));
        }
        let ab = i32x4_extract_lane::<0>(best).min(i32x4_extract_lane::<1>(best));
        let cd = i32x4_extract_lane::<2>(best).min(i32x4_extract_lane::<3>(best));
        255 - ab.min(cd) as u8
    }
}

pub(crate) const CELL_COUNT: usize = 32 * 32 * 32;
const MAX_PALETTE_BYTES: usize = 256 * 3;
const HASH_OFFSET: u32 = 0x811c_9dc5;
const HASH_PRIME: u32 = 0x0100_0193;

pub struct CompactPalette {
    pub colors: [[u8; 3]; 256],
    pub len: u16,
    pub hash: u32,
}

fn valid_input(rgba: &[u8], palette: &[u8]) -> bool {
    !rgba.is_empty()
        && rgba.len().is_multiple_of(4)
        && !palette.is_empty()
        && palette.len() <= MAX_PALETTE_BYTES
        && palette.len().is_multiple_of(3)
}

#[cold]
#[inline(never)]
fn resolve_cache_miss(
    rgb: [u8; 3],
    palette: &PaletteSearch,
    cell: &mut u16,
    assign: impl FnOnce(u8) -> u8,
) -> u8 {
    let idx = assign(palette.nearest(rgb));
    *cell = u16::from(idx) + 1;
    idx
}

#[inline(always)]
fn read_rgb_and_cell(rgba_ptr: *const u8, pixel: usize) -> ([u8; 3], usize) {
    // SAFETY: caller guarantees pixel < rgba.len() / 4 and dst_ptr <= src_ptr.
    let px = unsafe { rgba_ptr.cast::<u32>().add(pixel).read_unaligned() }.to_le();
    let r = px as u8;
    let g = (px >> 8) as u8;
    let b = (px >> 16) as u8;
    let cell_id = (((px & 0xf8) << 7) | ((px & 0xf800) >> 6) | ((px & 0xf8_0000) >> 19)) as usize;
    ([r, g, b], cell_id)
}

/// Maps a nonempty slice of complete RGBA pixels to 1 through 256 packed RGB
/// palette entries. Alpha is ignored. Each RGB555 cell uses the palette index
/// selected for the first prepared RGB pixel observed in that cell.
///
/// Success returns the pixel count. The first count bytes hold the mapped
/// indices, and the rest of the input buffer is untouched. Invalid RGBA or
/// palette length returns None before any bytes are written.
pub fn map_in_place(
    rgba: &mut [u8],
    packed_palette: &[u8],
    cells: &mut [u16; CELL_COUNT],
) -> Option<usize> {
    if !valid_input(rgba, packed_palette) {
        return None;
    }
    let pixels = rgba.len() / 4;
    if packed_palette.len() == 3 {
        rgba[..pixels].fill(0);
        return Some(pixels);
    }
    cells.fill(0);
    let search = PaletteSearch::new(packed_palette);
    let base = rgba.as_mut_ptr();
    for index in 0..pixels {
        // The output index is at or before this pixel's RGBA start, so all
        // subsequent pixels are read from the original bytes.
        let (rgb, cell_id) = read_rgb_and_cell(base, index);
        let cell = unsafe { cells.get_unchecked_mut(cell_id) };
        let mapped = if *cell != 0 {
            (*cell - 1) as u8
        } else {
            resolve_cache_miss(rgb, &search, cell, core::convert::identity)
        };
        unsafe { *base.add(index) = mapped };
    }
    Some(pixels)
}

/// Maps an admitted RGBA arena and compacts the winning colors in encounter order.
/// The first pixel in each RGB555 cell still selects that cell's winner.
pub fn map_compact_in_place(
    rgba: &mut [u8],
    palette: &[u8],
    cells: &mut [u16; CELL_COUNT],
) -> Option<CompactPalette> {
    if !valid_input(rgba, palette) {
        return None;
    }
    if let [r, g, b] = *palette {
        // The only palette entry wins for every pixel, including when
        // quantization merged distinct source colors. Preserve the full hash.
        let count = rgba.len() / 4;
        rgba[..count].fill(0);
        let mut colors = [[0; 3]; 256];
        colors[0] = [r, g, b];
        let packed = u32::from_be_bytes([0, r, g, b]);
        let hash = (0..count).fold(HASH_OFFSET, |h, _| (h ^ packed).wrapping_mul(HASH_PRIME));
        return Some(CompactPalette {
            colors,
            len: 1,
            hash,
        });
    }
    let search = PaletteSearch::new(palette);
    let colors = palette.as_chunks::<3>().0;
    let mut compact = [0u32; 256];
    let mut len = 0;
    let mut remap = [u16::MAX; 256];
    let mut hash = HASH_OFFSET;
    cells.fill(0);
    let pixels = rgba.len() / 4;
    let base = rgba.as_mut_ptr();
    for pixel in 0..pixels {
        let (rgb, cell_id) = read_rgb_and_cell(base, pixel);
        let cell = unsafe { cells.get_unchecked_mut(cell_id) };
        let index = if *cell != 0 {
            (*cell - 1) as u8
        } else {
            resolve_cache_miss(rgb, &search, cell, |winner| {
                let winner = usize::from(winner);
                if remap[winner] == u16::MAX {
                    let [r, g, b] = colors[winner];
                    let packed = u32::from_be_bytes([0, r, g, b]);
                    let index = compact[..len]
                        .iter()
                        .position(|&c| c == packed)
                        .unwrap_or_else(|| {
                            compact[len] = packed;
                            len += 1;
                            len - 1
                        });
                    remap[winner] = index as u16;
                }
                remap[winner] as u8
            })
        };
        unsafe { *base.add(pixel) = index };
        hash = (hash ^ compact[usize::from(index)]).wrapping_mul(HASH_PRIME);
    }
    Some(CompactPalette {
        colors: compact.map(|p| {
            let [_, r, g, b] = p.to_be_bytes();
            [r, g, b]
        }),
        len: len as u16,
        hash,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_uses_first_pixel_per_cell_and_resets_between_calls() {
        let palette = [0, 0, 0, 7, 7, 7, 255, 255, 255, 8, 0, 0];
        let first = [
            [0, 0, 0, 4],
            [7, 7, 7, 251],
            [8, 0, 0, 96],
            [255, 255, 255, 0],
            [248, 248, 248, 255],
        ];
        let second = [first[1], first[0], first[2], first[4], first[3]];
        let mut scratch = [0u16; CELL_COUNT];
        let mut output = first;

        assert_eq!(
            map_in_place(output.as_flattened_mut(), &palette, &mut scratch),
            Some(5)
        );
        assert_eq!(&output.as_flattened()[..5], &[0, 0, 3, 2, 2]);
        assert_eq!(&output.as_flattened()[5..], &first.as_flattened()[5..]);

        output = second;
        assert_eq!(
            map_in_place(output.as_flattened_mut(), &palette, &mut scratch),
            Some(5)
        );
        assert_eq!(&output.as_flattened()[..5], &[1, 1, 3, 2, 2]);
        assert_eq!(&output.as_flattened()[5..], &second.as_flattened()[5..]);
    }

    #[test]
    fn greatest_tied_index_including_255_is_cacheable() {
        let mut input = [5, 7, 9, 0, 6, 7, 8, 255];
        let palette = [0; MAX_PALETTE_BYTES];
        let mut scratch = [0u16; CELL_COUNT];
        assert_eq!(map_in_place(&mut input, &palette, &mut scratch), Some(2));
        assert_eq!(input, [255, 255, 9, 0, 6, 7, 8, 255]);
    }

    #[test]
    fn invalid_dimensions_and_palettes_leave_input_untouched() {
        let mut scratch = [0u16; CELL_COUNT];
        let mut input = [170; 5];
        assert_eq!(map_in_place(&mut input, &[1, 2, 3], &mut scratch), None);
        assert_eq!(
            map_in_place(&mut input[..0], &[1, 2, 3], &mut scratch),
            None
        );
        for palette in [&[][..], &[1, 2][..], &[0; 257 * 3][..]] {
            assert_eq!(map_in_place(&mut input[..4], palette, &mut scratch), None);
        }
        assert_eq!(input, [170; 5]);
    }
}
