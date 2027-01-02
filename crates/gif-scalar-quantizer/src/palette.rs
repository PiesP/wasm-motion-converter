//! Palette selection over the already prepared RGB pixels of one GIF frame.

const RED_DIM: usize = 33;
const GREEN_DIM: usize = 65;
const BLUE_DIM: usize = 33;
const STRIDES: [usize; 3] = [GREEN_DIM * BLUE_DIM, BLUE_DIM, 1];
const PREFIX_LEN: usize = RED_DIM * GREEN_DIM * BLUE_DIM;
const MAX_COLORS: usize = 256;
const MAPPER_CELLS: usize = 32 * 32 * 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PaletteMethod {
    Variance,
    WeightedMedian,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PaletteError {
    InvalidLimit,
    InvalidInput,
    PixelCountOverflow,
    OutputTooSmall,
}

/// Caller-owned, reusable storage. Initialize directly in static storage with
/// `PaletteScratch::EMPTY` to keep the histogram off the stack.
pub struct PaletteScratch {
    prefix: Prefix,
    leaves: [Leaf; MAX_COLORS],
}

pub(crate) const MOTION_SCRATCH_BYTES: usize = core::mem::size_of::<[[u64; 2]; PREFIX_LEN]>();
pub(crate) const MOTION_SCRATCH_ALIGN: usize = core::mem::align_of::<u64>();

impl PaletteScratch {
    // The palette has been copied out before LZW starts. The next
    // histogram clears sums and clears high whenever it will read it.
    pub(crate) fn lzw_tables<const N: usize>(&mut self) -> (&mut [u32; N], &mut [u16]) {
        const { assert!(N > 0 && N <= PREFIX_LEN) };
        let slots = &mut self.prefix.high.as_flattened_mut().as_chunks_mut::<N>().0[0];
        // SAFETY: u64 storage is aligned for u16. Both integer types accept
        // every bit pattern and this borrow exclusively owns the sum array.
        let (_, entries, _) = unsafe { self.prefix.sums.as_flattened_mut().align_to_mut::<u16>() };
        (slots, entries)
    }

    pub(crate) fn motion_output_ptr(&mut self) -> *mut u8 {
        self.prefix.sums.as_mut_ptr().cast::<u8>()
    }

    pub const EMPTY: Self = Self {
        prefix: Prefix {
            wide: false,
            high: [[0; 3]; PREFIX_LEN],
            sums: [[0; 2]; PREFIX_LEN],
        },
        leaves: [Leaf::EMPTY; MAX_COLORS],
    };
}

/// Builds up to `limit` packed RGB entries and returns the number written.
///
/// The input must contain 1 through u32::MAX complete RGBA pixels. The caller
/// checks frame dimensions and prepares the pixels. Alpha is ignored. The
/// limit is 1 through 256 and output must hold at least limit * 3 bytes. Only
/// the returned number of entries is written. Errors leave output untouched.
///
/// Each RGB565 bin is indivisible, even when it contains several distinct
/// prepared colors. Each palette entry is the RGB888 mean of its leaf's
/// pixels, rounded to nearest with halves rounded up.
///
/// Variance first returns RGB888 means in lexicographic mapper-cell order
/// when all occupied RGB555 cells fit the limit. Otherwise, it selects the
/// RGB565 split with the highest population-weighted gain.
/// Scores use f64 arithmetic from integer moments. Equal computed scores
/// prefer red, green, then blue, and the lowest cut on the chosen axis.
/// Weighted median selects the longest occupied axis in RGB units and the cut
/// closest to a 50/50 population split. Axis and cut ties use the same order.
/// The most populous splittable leaf is selected for weighted median.
///
/// In both methods, the lowest leaf index wins equal selection priority. A
/// split replaces that slot with the lower child and appends the upper child.
/// Leaves are emitted in slot order.
pub fn build_palette(
    prepared_rgba: &[u8],
    limit: usize,
    output: &mut [u8],
    scratch: &mut PaletteScratch,
    method: PaletteMethod,
) -> Result<usize, PaletteError> {
    if !(1..=MAX_COLORS).contains(&limit) {
        return Err(PaletteError::InvalidLimit);
    }
    if prepared_rgba.is_empty() || !prepared_rgba.len().is_multiple_of(4) {
        return Err(PaletteError::InvalidInput);
    }
    let pixel_count = prepared_rgba.len() / 4;
    if pixel_count > u32::MAX as usize {
        return Err(PaletteError::PixelCountOverflow);
    }
    if output.len() < limit * 3 {
        return Err(PaletteError::OutputTooSmall);
    }

    let PaletteScratch { prefix, leaves } = scratch;
    if method == PaletteMethod::Variance && pixel_count <= MAPPER_CELLS {
        if let Some(count) = prefix.populate_small_variance(prepared_rgba, limit, output) {
            return Ok(count);
        }
    } else {
        let wide = pixel_count > (u32::MAX / 255) as usize;
        // Count the leading run once. A late outlier must not force the
        // histogram to visit the same prefix again. Keep wide sums unchanged.
        let pixels = prepared_rgba.as_chunks::<4>().0;
        let first = pixels[0];
        let same = if wide {
            0
        } else {
            pixels.iter().take_while(|&&pixel| pixel == first).count()
        };
        if same == pixel_count {
            output[..3].copy_from_slice(&first[..3]);
            return Ok(1);
        }
        prefix.populate(&prepared_rgba[same * 4..], wide);
        if same != 0 {
            prefix.add_repeated(first, same);
        }
        if method == PaletteMethod::Variance {
            if let Some(count) = prefix.mapper_centroids(limit, output) {
                return Ok(count);
            }
        }
    }

    let (bounds, total) = prefix.accumulate();
    leaves[0] = Leaf::new(prefix, bounds, total, method, limit > 1);

    let mut count = 1;
    while count < limit {
        let Some((index, cut)) = next_split(&leaves[..count]) else {
            break;
        };

        let leaf = leaves[index];
        let mut lower_bounds = leaf.bounds;
        let mut upper_bounds = leaf.bounds;
        lower_bounds.high[cut.axis] = cut.boundary;
        upper_bounds.low[cut.axis] = cut.boundary;
        let search_children = count + 1 < limit;
        leaves[index] = Leaf::new(prefix, lower_bounds, cut.lower, method, search_children);
        leaves[count] = Leaf::new(
            prefix,
            upper_bounds,
            leaf.total.minus(cut.lower),
            method,
            search_children,
        );
        count += 1;
    }

    for (entry, leaf) in output
        .as_chunks_mut::<3>()
        .0
        .iter_mut()
        .zip(&leaves[..count])
    {
        *entry = leaf.total.rounded_mean();
    }
    Ok(count)
}

/// Returns the nearest entry in a palette of 1 through 256 packed RGB colors.
/// The greatest index wins ties in squared Euclidean RGB distance.
pub fn nearest_index(rgb: [u8; 3], palette: &[u8]) -> u8 {
    debug_assert!(!palette.is_empty() && palette.len().is_multiple_of(3));
    debug_assert!(palette.len() <= MAX_COLORS * 3);

    let [red, green, blue] = rgb.map(i32::from);
    let mut best_distance = i32::MAX;
    let mut best_index = 0;

    for (index, entry) in palette.as_chunks::<3>().0.iter().enumerate().rev() {
        let dr = red - i32::from(entry[0]);
        let dg = green - i32::from(entry[1]);
        let db = blue - i32::from(entry[2]);
        let distance = dr * dr + dg * dg + db * db;
        if distance == 0 {
            return index as u8;
        }
        if distance < best_distance {
            best_distance = distance;
            best_index = index as u8;
        }
    }
    best_index
}

#[derive(Clone, Copy)]
struct Moments {
    sums: [u64; 3],
    count: u32,
}

impl Moments {
    fn unpack([cr, gb]: [u64; 2]) -> Self {
        Self {
            count: cr as u32,
            sums: [cr >> 32, gb & 0xffff_ffff, gb >> 32],
        }
    }

    const ZERO: Self = Self {
        sums: [0; 3],
        count: 0,
    };

    fn plus(self, other: Self) -> Self {
        Self {
            sums: core::array::from_fn(|channel| self.sums[channel] + other.sums[channel]),
            count: self.count + other.count,
        }
    }

    fn minus(self, other: Self) -> Self {
        Self {
            sums: core::array::from_fn(|channel| self.sums[channel] - other.sums[channel]),
            count: self.count - other.count,
        }
    }

    fn rounded_mean(self) -> [u8; 3] {
        let count = u64::from(self.count);
        self.sums.map(|sum| ((sum + count / 2) / count) as u8)
    }
}

/// Coordinates are inclusive upper endpoints in the zero-padded prefix table.
/// A leaf contains bins after its lower endpoints through its upper endpoints.
#[derive(Clone, Copy)]
struct Bounds {
    low: [u8; 3],
    high: [u8; 3],
}

impl Bounds {
    const EMPTY: Self = Self {
        low: [0; 3],
        high: [0; 3],
    };
}

// Store count and red, then green and blue as pairs of 32-bit lanes.
// For up to floor(u32::MAX / 255) pixels even a full white prefix fits,
// so ordinary frame histograms and prefix sums need only two additions.
// Larger inputs retain the upper eight bits of each sum in a side array.
struct Prefix {
    wide: bool,
    // Keep the original scratch extent and lend these words to LZW between frames.
    high: [[u32; 3]; PREFIX_LEN],
    sums: [[u64; 2]; PREFIX_LEN],
}

fn bin_index(red: usize, green: usize, blue: usize) -> usize {
    (red + 1) * STRIDES[0] + (green + 1) * STRIDES[1] + blue + 1
}

fn add_packed_pixel(cell: &mut [u64; 2], red: u8, green: u8, blue: u8) {
    cell[0] += 1 + (u64::from(red) << 32);
    cell[1] += u64::from(green) + (u64::from(blue) << 32);
}

impl Prefix {
    fn get(&self, index: usize) -> Moments {
        let mut moments = Moments::unpack(self.sums[index]);
        if self.wide {
            for (sum, upper) in moments.sums.iter_mut().zip(self.high[index]) {
                *sum |= u64::from(upper) << 32;
            }
        }
        moments
    }

    fn put(&mut self, index: usize, moments: Moments) {
        let [r, g, b] = moments.sums;
        self.sums[index] = [
            u64::from(moments.count) | (r << 32),
            (g & 0xffff_ffff) | (b << 32),
        ];
        self.high[index] = moments.sums.map(|value| (value >> 32) as u32);
    }

    // Each lane including the final sum fits u32 for a non-wide input.
    fn add_repeated(&mut self, [r, g, b, _]: [u8; 4], count: usize) {
        let index = bin_index(
            usize::from(r >> 3),
            usize::from(g >> 2),
            usize::from(b >> 3),
        );
        let mut pixel = [0; 2];
        add_packed_pixel(&mut pixel, r, g, b);
        self.sums[index][0] += pixel[0] * count as u64;
        self.sums[index][1] += pixel[1] * count as u64;
    }

    fn populate(&mut self, prepared_rgba: &[u8], wide: bool) {
        self.wide = wide;
        if wide {
            self.high.fill([0; 3]);
        }
        self.sums.fill([0; 2]);
        for &[r, g, b, _] in prepared_rgba.as_chunks::<4>().0 {
            let index = bin_index(
                usize::from(r >> 3),
                usize::from(g >> 2),
                usize::from(b >> 3),
            );
            if wide {
                let pixel = Moments {
                    count: 1,
                    sums: [r, g, b].map(u64::from),
                };
                self.put(index, self.get(index).plus(pixel));
            } else {
                add_packed_pixel(&mut self.sums[index], r, g, b);
            }
        }
    }

    // Populate RGB565 bins even when tracking RGB555 occupancy, so an
    // overflowing palette can continue from the next pixel.
    fn populate_small_variance(
        &mut self,
        prepared_rgba: &[u8],
        limit: usize,
        output: &mut [u8],
    ) -> Option<usize> {
        self.wide = false;
        self.sums.fill([0; 2]);
        let mut seen = [0u64; MAPPER_CELLS / 64];
        let mut occupied = 0;
        let mut pixels = prepared_rgba.as_chunks::<4>().0.iter();
        for &[r, g, b, _] in pixels.by_ref() {
            let red = usize::from(r >> 3);
            let green = usize::from(g >> 2);
            let blue = usize::from(b >> 3);
            let cell = &mut self.sums[bin_index(red, green, blue)];
            let first_visit = cell[0] == 0;
            add_packed_pixel(cell, r, g, b);
            if !first_visit {
                continue;
            }

            let id = (red << 10) | ((green >> 1) << 5) | blue;
            let word = &mut seen[id / 64];
            let bit = 1u64 << (id % 64);
            if *word & bit == 0 {
                if occupied == limit {
                    for &[r, g, b, _] in pixels {
                        let index = bin_index(
                            usize::from(r >> 3),
                            usize::from(g >> 2),
                            usize::from(b >> 3),
                        );
                        add_packed_pixel(&mut self.sums[index], r, g, b);
                    }
                    return None;
                }
                *word |= bit;
                occupied += 1;
            }
        }

        let mut next = 0;
        let entries = output.as_chunks_mut::<3>().0;
        for (block, mut word) in seen.into_iter().enumerate() {
            while word != 0 {
                let id = block * 64 + word.trailing_zeros() as usize;
                let lower = bin_index(id >> 10, ((id >> 5) & 31) * 2, id & 31);
                entries[next] = self
                    .get(lower)
                    .plus(self.get(lower + STRIDES[1]))
                    .rounded_mean();
                next += 1;
                word &= word - 1;
            }
        }
        Some(occupied)
    }

    fn mapper_centroids(&self, limit: usize, output: &mut [u8]) -> Option<usize> {
        let mut occupied_bins = [0; MAX_COLORS];
        let mut occupied = 0;
        for red in 1..RED_DIM {
            // Each five-bit green cell covers two adjacent RGB565 green bins.
            for green in (1..GREEN_DIM).step_by(2) {
                let row = red * STRIDES[0] + green * STRIDES[1];
                for blue in 1..BLUE_DIM {
                    let lower = row + blue;
                    let upper = lower + STRIDES[1];
                    if self.sums[lower][0] | self.sums[upper][0] == 0 {
                        continue;
                    }
                    if occupied == limit {
                        return None;
                    }
                    occupied_bins[occupied] = lower;
                    occupied += 1;
                }
            }
        }
        for (entry, &lower) in output
            .as_chunks_mut::<3>()
            .0
            .iter_mut()
            .zip(&occupied_bins[..occupied])
        {
            *entry = self
                .get(lower)
                .plus(self.get(lower + STRIDES[1]))
                .rounded_mean();
        }
        Some(occupied)
    }

    fn accumulate(&mut self) -> (Bounds, Moments) {
        if self.wide {
            self.accumulate_wide()
        } else {
            self.accumulate_packed()
        }
    }

    fn accumulate_packed(&mut self) -> (Bounds, Moments) {
        let mut min = [RED_DIM as u8, GREEN_DIM as u8, BLUE_DIM as u8];
        let mut max = [0; 3];
        #[cfg(target_feature = "simd128")]
        {
            use core::arch::wasm32::{i32x4_add, u32x4_splat, v128_load, v128_store};
            for red in 1..RED_DIM {
                let mut plane = [u32x4_splat(0); BLUE_DIM];
                for green in 1..GREEN_DIM {
                    let mut row = u32x4_splat(0);
                    let start = red * STRIDES[0] + green * STRIDES[1];
                    for (blue, plane_sum) in plane.iter_mut().enumerate().skip(1) {
                        let index = start + blue;
                        if self.sums[index][0] != 0 {
                            let position = [red as u8, green as u8, blue as u8];
                            for axis in 0..3 {
                                min[axis] = min[axis].min(position[axis]);
                                max[axis] = max[axis].max(position[axis]);
                            }
                        }
                        // SAFETY: sums[index] is [u64; 2] (16 bytes); wasm32 v128 load/store
                        // accept arbitrary byte alignment and each non-wide lane fits u32.
                        unsafe {
                            let vbin = v128_load(self.sums[index].as_ptr().cast());
                            row = i32x4_add(row, vbin);
                            *plane_sum = i32x4_add(*plane_sum, row);
                            let prev = v128_load(self.sums[index - STRIDES[0]].as_ptr().cast());
                            v128_store(
                                self.sums[index].as_mut_ptr().cast(),
                                i32x4_add(*plane_sum, prev),
                            );
                        }
                    }
                }
            }
        }
        #[cfg(not(target_feature = "simd128"))]
        {
            for red in 1..RED_DIM {
                let mut plane = [[0u64; 2]; BLUE_DIM];
                for green in 1..GREEN_DIM {
                    let mut row = [0u64; 2];
                    let start = red * STRIDES[0] + green * STRIDES[1];
                    for (blue, plane_sum) in plane.iter_mut().enumerate().skip(1) {
                        let index = start + blue;
                        let bin = self.sums[index];
                        if bin[0] != 0 {
                            let position = [red as u8, green as u8, blue as u8];
                            for axis in 0..3 {
                                min[axis] = min[axis].min(position[axis]);
                                max[axis] = max[axis].max(position[axis]);
                            }
                        }
                        for k in 0..2 {
                            row[k] += bin[k];
                            plane_sum[k] += row[k];
                            self.sums[index][k] = plane_sum[k] + self.sums[index - STRIDES[0]][k];
                        }
                    }
                }
            }
        }

        let bounds = Bounds {
            low: min.map(|value| value - 1),
            high: max,
        };
        (bounds, self.get(PREFIX_LEN - 1))
    }

    #[cold]
    fn accumulate_wide(&mut self) -> (Bounds, Moments) {
        let mut min = [RED_DIM as u8, GREEN_DIM as u8, BLUE_DIM as u8];
        let mut max = [0; 3];
        for red in 1..RED_DIM {
            let mut full_plane = [Moments::ZERO; BLUE_DIM];
            for green in 1..GREEN_DIM {
                let mut full_row = Moments::ZERO;
                let start = red * STRIDES[0] + green * STRIDES[1];
                for blue in 1..BLUE_DIM {
                    let index = start + blue;
                    if self.sums[index][0] != 0 {
                        let position = [red as u8, green as u8, blue as u8];
                        for axis in 0..3 {
                            min[axis] = min[axis].min(position[axis]);
                            max[axis] = max[axis].max(position[axis]);
                        }
                    }
                    full_row = full_row.plus(self.get(index));
                    full_plane[blue] = full_plane[blue].plus(full_row);
                    self.put(index, full_plane[blue].plus(self.get(index - STRIDES[0])));
                }
            }
        }

        let bounds = Bounds {
            low: min.map(|value| value - 1),
            high: max,
        };
        (bounds, self.get(PREFIX_LEN - 1))
    }
}

/// Area at a fixed axis boundary, before subtracting the leaf's lower face.
/// The subtraction order keeps each count and channel sum nonnegative.
struct Plane {
    stride: usize,
    high_high: usize,
    low_high: usize,
    high_low: usize,
    low_low: usize,
}

impl Plane {
    fn new(bounds: Bounds, axis: usize) -> Self {
        let first = (axis + 1) % 3;
        let second = (axis + 2) % 3;
        let first_high = usize::from(bounds.high[first]) * STRIDES[first];
        let first_low = usize::from(bounds.low[first]) * STRIDES[first];
        let second_high = usize::from(bounds.high[second]) * STRIDES[second];
        let second_low = usize::from(bounds.low[second]) * STRIDES[second];

        Self {
            stride: STRIDES[axis],
            high_high: first_high + second_high,
            low_high: first_low + second_high,
            high_low: first_high + second_low,
            low_low: first_low + second_low,
        }
    }

    fn at(&self, prefix: &Prefix, boundary: u8) -> Moments {
        let base = usize::from(boundary) * self.stride;
        // Each difference subtracts a subset. Neither low lane (count
        // or green) can borrow from its neighbor, so unpack only once.
        if !prefix.wide {
            #[cfg(target_feature = "simd128")]
            {
                use core::arch::wasm32::{i32x4_sub, v128_load, v128_store};
                // SAFETY: each sums entry is [u64; 2] (16 bytes); wasm32 v128
                // accepts arbitrary alignment and non-wide lanes never borrow.
                let diff = unsafe {
                    let hh = v128_load(prefix.sums[base + self.high_high].as_ptr().cast());
                    let lh = v128_load(prefix.sums[base + self.low_high].as_ptr().cast());
                    let hl = v128_load(prefix.sums[base + self.high_low].as_ptr().cast());
                    let ll = v128_load(prefix.sums[base + self.low_low].as_ptr().cast());
                    i32x4_sub(i32x4_sub(hh, lh), i32x4_sub(hl, ll))
                };
                let mut packed = [0u64; 2];
                unsafe { v128_store(packed.as_mut_ptr().cast(), diff) };
                return Moments::unpack(packed);
            }
            #[cfg(not(target_feature = "simd128"))]
            {
                let hh = prefix.sums[base + self.high_high];
                let lh = prefix.sums[base + self.low_high];
                let hl = prefix.sums[base + self.high_low];
                let ll = prefix.sums[base + self.low_low];
                return Moments::unpack(core::array::from_fn(|k| (hh[k] - lh[k]) - (hl[k] - ll[k])));
            }
        }
        self.wide_area(prefix, base)
    }

    #[inline]
    fn count_at(&self, prefix: &Prefix, boundary: u8) -> u32 {
        let base = usize::from(boundary) * self.stride;
        if !prefix.wide {
            let hh = prefix.sums[base + self.high_high][0] as u32;
            let lh = prefix.sums[base + self.low_high][0] as u32;
            let hl = prefix.sums[base + self.high_low][0] as u32;
            let ll = prefix.sums[base + self.low_low][0] as u32;
            return (hh - lh) - (hl - ll);
        }
        self.wide_area(prefix, base).count
    }

    #[cold]
    fn wide_area(&self, prefix: &Prefix, base: usize) -> Moments {
        prefix
            .get(base + self.high_high)
            .minus(prefix.get(base + self.low_high))
            .minus(
                prefix
                    .get(base + self.high_low)
                    .minus(prefix.get(base + self.low_low)),
            )
    }
}

#[derive(Clone, Copy)]
struct Cut {
    lower: Moments,
    priority: f64,
    axis: usize,
    boundary: u8,
}

#[derive(Clone, Copy)]
struct Leaf {
    bounds: Bounds,
    total: Moments,
    cut: Option<Cut>,
}

impl Leaf {
    const EMPTY: Self = Self {
        bounds: Bounds::EMPTY,
        total: Moments::ZERO,
        cut: None,
    };

    fn new(
        prefix: &Prefix,
        mut bounds: Bounds,
        total: Moments,
        method: PaletteMethod,
        search: bool,
    ) -> Self {
        let cut = if search && total.count > 1 {
            best_cut(prefix, &mut bounds, total, method)
        } else {
            None
        };
        Self { bounds, total, cut }
    }
}

fn next_split(leaves: &[Leaf]) -> Option<(usize, Cut)> {
    let mut best: Option<(usize, Cut)> = None;
    for (index, leaf) in leaves.iter().enumerate() {
        if let Some(cut) = leaf.cut {
            if best
                .as_ref()
                .is_none_or(|(_, current)| cut.priority > current.priority)
            {
                best = Some((index, cut));
            }
        }
    }
    best
}

fn best_cut(
    prefix: &Prefix,
    bounds: &mut Bounds,
    total: Moments,
    method: PaletteMethod,
) -> Option<Cut> {
    let mut best: Option<Cut> = None;
    let mut longest_span = 0;

    for (axis, bin_width) in [8, 4, 8].into_iter().enumerate() {
        let plane = Plane::new(*bounds, axis);
        let base = plane.at(prefix, bounds.low[axis]);
        let base_count = base.count;
        let mut first_valid = 0;
        let mut last_valid = 0;
        let mut smallest_imbalance = u32::MAX;
        let mut median = None;
        let mut prev_count = 0u32;
        let mut new_low = bounds.low[axis];
        let mut new_high = bounds.high[axis];

        for boundary in bounds.low[axis] + 1..bounds.high[axis] {
            let count = plane.count_at(prefix, boundary) - base_count;
            if count == 0 {
                new_low = boundary;
                continue;
            }
            if count == total.count {
                new_high = boundary;
                break;
            }
            if method == PaletteMethod::Variance && count == prev_count {
                continue;
            }
            prev_count = count;
            let lower = plane.at(prefix, boundary).minus(base);

            match method {
                PaletteMethod::Variance => {
                    let priority = variance_gain(lower, total.minus(lower));
                    if best
                        .as_ref()
                        .is_none_or(|current| priority > current.priority)
                    {
                        best = Some(Cut {
                            lower,
                            priority,
                            axis,
                            boundary,
                        });
                    }
                }
                PaletteMethod::WeightedMedian => {
                    if first_valid == 0 {
                        first_valid = boundary;
                    }
                    last_valid = boundary;
                    let imbalance = lower.count.abs_diff(total.count - lower.count);
                    if imbalance < smallest_imbalance {
                        smallest_imbalance = imbalance;
                        median = Some(Cut {
                            lower,
                            priority: f64::from(total.count),
                            axis,
                            boundary,
                        });
                    }
                }
            }
        }
        bounds.low[axis] = new_low;
        bounds.high[axis] = new_high;

        if first_valid != 0 {
            let span = (usize::from(last_valid - first_valid) + 1) * bin_width;
            if span > longest_span {
                longest_span = span;
                best = median;
            }
        }
    }

    best
}

fn variance_gain(lower: Moments, upper: Moments) -> f64 {
    let a = f64::from(lower.count);
    let b = f64::from(upper.count);

    // The distance between means is obtained by cross multiplication. Each
    // channel sum fits in 40 bits, and the denominator remains finite at
    // the maximum admitted population.
    let [dr, dg, db] = core::array::from_fn(|channel| {
        lower.sums[channel] as f64 * b - upper.sums[channel] as f64 * a
    });
    (dr * dr + dg * dg + db * db) / (a * b * (a + b))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    static SCRATCH: Mutex<PaletteScratch> = Mutex::new(PaletteScratch::EMPTY);

    fn palette(input: &[[u8; 4]], limit: usize, method: PaletteMethod) -> Vec<[u8; 3]> {
        let mut output = vec![0; limit * 3];
        let count = build_palette(
            input.as_flattened(),
            limit,
            &mut output,
            &mut SCRATCH.lock().unwrap(),
            method,
        )
        .unwrap();
        output.as_chunks::<3>().0[..count].to_vec()
    }

    #[test]
    fn packed_planes_match_wide_subtraction_on_all_axes() {
        let mut scratch = SCRATCH.lock().unwrap();
        let prefix = &mut scratch.prefix;
        let bounds = Bounds {
            low: [1, 2, 3],
            high: [32, 64, 32],
        };
        let pixels: Vec<_> = (0..=255u8)
            .map(|v| [v, v.wrapping_mul(31), v.wrapping_mul(17), 0])
            .collect();
        let mut planes = |wide| {
            prefix.populate(pixels.as_flattened(), wide);
            prefix.accumulate();
            let mut values = Vec::new();
            for axis in 0..3 {
                let plane = Plane::new(bounds, axis);
                for boundary in 0..=bounds.high[axis] {
                    let moments = plane.at(prefix, boundary);
                    values.push((moments.count, moments.sums));
                }
            }
            values
        };
        assert_eq!(planes(false), planes(true));
    }

    #[test]
    fn wide_prefix_preserves_carries_and_resets_between_frames() {
        let mut scratch = SCRATCH.lock().unwrap();
        let prefix = &mut scratch.prefix;
        let index = STRIDES[0] + STRIDES[1] + 1;
        let count = u32::MAX / 255;
        prefix.populate(&[255, 255, 255, 0], true);
        let full = Moments {
            count,
            sums: [u64::from(u32::MAX); 3],
        };
        prefix.put(index, full);
        let (_, total) = prefix.accumulate();
        assert_eq!(total.count, count + 1);
        assert_eq!(total.sums, [u64::from(u32::MAX) + 255; 3]);
        prefix.high.fill([u32::MAX; 3]);
        prefix.populate(&[1, 2, 3, 0], false);
        let (_, total) = prefix.accumulate();
        assert_eq!(total.count, 1);
        assert_eq!(total.sums, [1, 2, 3]);
    }

    #[test]
    fn rejects_invalid_inputs_without_touching_output() {
        let rgba = [12, 34, 56, 78];
        let mut output = [194; 5];
        let mut scratch = SCRATCH.lock().unwrap();

        for (input, limit, expected) in [
            (&rgba[..], 0, PaletteError::InvalidLimit),
            (&rgba[..], 257, PaletteError::InvalidLimit),
            (&rgba[..0], 1, PaletteError::InvalidInput),
            (&rgba[..3], 1, PaletteError::InvalidInput),
            (&rgba[..], 2, PaletteError::OutputTooSmall),
        ] {
            assert_eq!(
                build_palette(
                    input,
                    limit,
                    &mut output,
                    &mut scratch,
                    PaletteMethod::Variance
                ),
                Err(expected)
            );
            assert_eq!(output, [194; 5]);
        }
        assert_eq!(
            build_palette(&rgba, 1, &mut output, &mut scratch, PaletteMethod::Variance),
            Ok(1)
        );
        assert_eq!(output, [12, 34, 56, 194, 194]);
    }

    #[test]
    fn rgb565_collision_uses_actual_bytes_and_rounds_half_up() {
        let pixels = [[144, 196, 8, 0], [151, 199, 15, 255]];
        for method in [PaletteMethod::Variance, PaletteMethod::WeightedMedian] {
            assert_eq!(palette(&pixels, 256, method), [[148, 198, 12]]);
            assert_eq!(palette(&[[255, 255, 255, 0]; 9], 256, method), [[255; 3]]);
            assert_eq!(palette(&[[0, 0, 0, 255]; 7], 256, method), [[0; 3]]);
        }
    }

    #[test]
    fn variance_and_median_make_different_population_tradeoffs() {
        let pixels = [
            [[0, 0, 0, 255]; 4].as_slice(),
            [[16, 0, 0, 255]; 10].as_slice(),
            [[255, 0, 0, 255]].as_slice(),
        ]
        .concat();

        assert_eq!(
            palette(&pixels, 2, PaletteMethod::Variance),
            [[11, 0, 0], [255, 0, 0]]
        );
        assert_eq!(
            palette(&pixels, 2, PaletteMethod::WeightedMedian),
            [[0, 0, 0], [38, 0, 0]]
        );
    }

    #[test]
    fn variance_prioritizes_gain_while_median_prioritizes_population() {
        let pixels = [
            [[0, 0, 0, 255]].as_slice(),
            [[24, 0, 0, 255]; 9].as_slice(),
            [[160, 0, 0, 255]; 6].as_slice(),
            [[252, 0, 0, 255]].as_slice(),
        ]
        .concat();

        assert_eq!(
            palette(&pixels, 3, PaletteMethod::Variance),
            [[22, 0, 0], [160, 0, 0], [252, 0, 0]]
        );
        assert_eq!(
            palette(&pixels, 3, PaletteMethod::WeightedMedian),
            [[0, 0, 0], [173, 0, 0], [24, 0, 0]]
        );
    }

    #[test]
    fn equal_gains_prefer_axis_cut_and_leaf_in_order() {
        let corners = [
            [0, 0, 0, 255],
            [0, 255, 0, 255],
            [255, 0, 0, 255],
            [255, 255, 0, 255],
        ];
        assert_eq!(
            palette(&corners, 2, PaletteMethod::Variance),
            [[0, 128, 0], [255, 128, 0]]
        );
        assert_eq!(
            palette(&corners, 3, PaletteMethod::Variance),
            [[0, 0, 0], [255, 128, 0], [0, 255, 0]]
        );

        let equally_spaced = [[0, 0, 0, 255], [16, 0, 0, 255], [32, 0, 0, 255]];
        for method in [PaletteMethod::Variance, PaletteMethod::WeightedMedian] {
            assert_eq!(palette(&equally_spaced, 2, method), [[0, 0, 0], [24, 0, 0]]);
        }
    }

    #[test]
    fn equivalent_rgb565_spans_prefer_red_for_weighted_median() {
        let corners = [
            [0, 0, 0, 255],
            [0, 248, 0, 255],
            [248, 0, 0, 255],
            [248, 248, 0, 255],
        ];
        assert_eq!(
            palette(&corners, 2, PaletteMethod::WeightedMedian),
            [[0, 124, 0], [248, 124, 0]]
        );
    }

    #[test]
    fn preserves_256_distinct_bins_and_is_independent_of_pixel_order() {
        let pixels: Vec<_> = (0..256)
            .map(|index| {
                [
                    ((index % 32) * 8 + 7) as u8,
                    (((index / 32) * 8 + index % 8) * 4 + 1) as u8,
                    ((index * 13 % 32) * 8 + 3) as u8,
                    255,
                ]
            })
            .collect();
        let mut expected: Vec<_> = pixels.iter().map(|&[r, g, b, _]| [r, g, b]).collect();
        expected.sort_unstable();
        let reversed: Vec<_> = pixels.iter().copied().rev().collect();

        for method in [PaletteMethod::Variance, PaletteMethod::WeightedMedian] {
            let mut output = palette(&pixels, 256, method);
            assert_eq!(output, palette(&reversed, 256, method));
            output.sort_unstable();
            assert_eq!(output, expected);
        }
    }

    #[test]
    fn sparse_variance_combines_adjacent_green_bins_and_orders_mapper_cells() {
        let pixels = [
            [32, 0, 224, 255],
            [32, 7, 231, 255],
            [32, 7, 231, 255],
            [0, 8, 0, 255],
            [0, 8, 7, 255],
            [0, 8, 0, 255],
            [0, 7, 24, 255],
        ];
        assert_eq!(
            palette(&pixels, 3, PaletteMethod::Variance),
            [[0, 7, 24], [0, 8, 2], [32, 5, 229]]
        );
        assert_eq!(
            palette(&pixels, 3, PaletteMethod::WeightedMedian),
            [[0, 8, 2], [0, 7, 24], [32, 5, 229]]
        );
    }

    #[test]
    fn moments_cover_maximum_population_and_channel_values() {
        let lower_count = u32::MAX / 2;
        let upper_count = u32::MAX - lower_count;
        let lower = Moments {
            sums: [0; 3],
            count: lower_count,
        };
        let upper = Moments {
            sums: [u64::from(upper_count) * 255; 3],
            count: upper_count,
        };
        let total = lower.plus(upper);

        assert_eq!(total.count, u32::MAX);
        assert_eq!(total.rounded_mean(), [128; 3]);
        assert_eq!(total.minus(lower).sums, upper.sums);
        let expected = (f64::from(lower_count) * f64::from(upper_count) / f64::from(u32::MAX))
            * (3.0 * 255.0 * 255.0);
        let relative_error = (variance_gain(lower, upper) - expected).abs() / expected;
        assert!(relative_error < 1e-15);
    }

    #[test]
    fn nearest_index_uses_all_channels_and_prefers_the_greatest_index_on_ties() {
        assert_eq!(nearest_index([10, 10, 10], &[8, 10, 10, 9, 9, 9]), 1);
        assert_eq!(
            nearest_index([10, 10, 10], &[10, 10, 9, 10, 11, 10, 12, 10, 10]),
            1
        );
        assert_eq!(nearest_index([255, 255, 255], &[0, 0, 0]), 0);
        assert_eq!(nearest_index([7, 8, 9], &[7, 8, 9, 0, 0, 0, 7, 8, 9]), 2);
        assert_eq!(nearest_index([0, 0, 0], &[0; 256 * 3]), 255);
    }
}
