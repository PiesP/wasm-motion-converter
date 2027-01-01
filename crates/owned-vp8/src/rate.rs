// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP
// Fixed-point estimated Boolean costs for bounded VP8 mode decisions.

use crate::{BoolWriter, EncodeError};

pub(crate) trait BoolSink {
    fn write(&mut self, probability_of_zero: u8, bit: bool) -> Result<(), EncodeError>;

    /// Only the default rate estimator can combine these decisions. Context
    /// zero excludes the EOB node, which the first token still needs.
    fn price_small_token(&mut self, _group: usize, _magnitude: usize) -> bool {
        false
    }

    fn write_coeff(
        &mut self,
        _index: usize,
        probability: u8,
        bit: bool,
    ) -> Result<(), EncodeError> {
        self.write(probability, bit)
    }

    fn bit(&mut self, bit: bool) -> Result<(), EncodeError> {
        self.write(128, bit)
    }

    fn literal(&mut self, value: u32, bits: u32) -> Result<(), EncodeError> {
        for shift in (0..bits).rev() {
            self.bit(value & (1 << shift) != 0)?;
        }
        Ok(())
    }
}

impl BoolSink for BoolWriter {
    fn write(&mut self, probability_of_zero: u8, bit: bool) -> Result<(), EncodeError> {
        BoolWriter::write(self, probability_of_zero, bit)
    }
}

pub(crate) const MAX_BUFFERED_OPS: usize = 8192;

#[derive(Clone, Copy)]
pub(crate) struct BoolOp {
    pub(crate) probability: u8,
    pub(crate) bit: bool,
}

const _: () = assert!(std::mem::size_of::<BoolOp>() == 2);
const _: () = assert!(2 * MAX_BUFFERED_OPS * std::mem::size_of::<BoolOp>() <= 32 * 1024);

/// One bounded header or coefficient work unit, never a frame-wide bit list.
pub(crate) struct OpBuffer {
    ops: Vec<BoolOp>,
    cursor: usize,
}

impl OpBuffer {
    pub(crate) fn new() -> Result<Self, EncodeError> {
        let mut ops = Vec::new();
        ops.try_reserve_exact(MAX_BUFFERED_OPS)
            .map_err(|_| EncodeError::OutputLimit)?;
        Ok(Self { ops, cursor: 0 })
    }

    pub(crate) fn pending(&self) -> bool {
        self.cursor < self.ops.len()
    }

    #[cfg(test)]
    pub(crate) fn next(&self) -> Option<(u8, bool)> {
        self.ops.get(self.cursor).map(|op| (op.probability, op.bit))
    }

    #[cfg(test)]
    pub(crate) fn advance(&mut self) {
        self.advance_by(1);
    }

    pub(crate) fn pending_slice(&self) -> &[BoolOp] {
        &self.ops[self.cursor..]
    }

    pub(crate) fn advance_by(&mut self, count: usize) {
        self.cursor += count;
        if self.cursor == self.ops.len() {
            self.ops.clear();
            self.cursor = 0;
        }
    }
}

impl BoolSink for OpBuffer {
    fn write(&mut self, probability_of_zero: u8, bit: bool) -> Result<(), EncodeError> {
        if self.ops.len() == MAX_BUFFERED_OPS {
            return Err(EncodeError::OutputLimit);
        }
        self.ops.push(BoolOp {
            probability: probability_of_zero,
            bit,
        });
        Ok(())
    }
}

/// Cost is measured in 1/256 bit. No floating point or mutable statistics are
/// involved in selection. Small token prices are checked against the writer's bit path.
#[derive(Default)]
pub(crate) struct RateCounter {
    pub cost: u64,
}

impl BoolSink for RateCounter {
    fn price_small_token(&mut self, group: usize, magnitude: usize) -> bool {
        if magnitude > 4 {
            return false;
        }
        self.cost += u64::from(SMALL_TOKEN_COSTS[group][magnitude]);
        true
    }

    fn write(&mut self, probability_of_zero: u8, bit: bool) -> Result<(), EncodeError> {
        self.cost += u64::from(probability_cost(probability_of_zero, bit));
        Ok(())
    }
}

/// An arithmetic write renormalizes at most eight times, so it can emit at
/// most one byte. The finalizer contributes at most four additional bytes.
#[derive(Default)]
pub(crate) struct SymbolCounter {
    pub count: usize,
}

impl BoolSink for SymbolCounter {
    fn write(&mut self, _probability_of_zero: u8, _bit: bool) -> Result<(), EncodeError> {
        self.count = self.count.checked_add(1).ok_or(EncodeError::OutputLimit)?;
        Ok(())
    }
}

/// Mirrors byte emission and termination without storing encoded bytes. Carry
/// changes earlier byte values but never the number of bytes emitted.
pub(crate) struct CountingBoolSink {
    range: u32,
    shifts: u64,
}

impl Default for CountingBoolSink {
    fn default() -> Self {
        Self {
            range: 255,
            shifts: 0,
        }
    }
}

impl CountingBoolSink {
    pub(crate) fn finish_size(&self) -> Result<usize, EncodeError> {
        // The writer emits its first byte after 24 shifts, then one per eight.
        // Finalization always appends four bytes.
        usize::try_from((self.shifts / 8).saturating_sub(2) + 4)
            .map_err(|_| EncodeError::OutputLimit)
    }
}

impl BoolSink for CountingBoolSink {
    #[inline(always)]
    fn write(&mut self, probability_of_zero: u8, bit: bool) -> Result<(), EncodeError> {
        let split = 1 + (((self.range - 1) * u32::from(probability_of_zero)) >> 8);
        let range = if bit { self.range - split } else { split };
        // Both partitions are nonempty. Normalize directly into 128..=255.
        let shifts = (range as u8).leading_zeros();
        self.range = range << shifts;
        self.shifts += u64::from(shifts);
        Ok(())
    }
}

const fn calculate_cost(probability: u32) -> u32 {
    if probability == 0 {
        return 4096;
    }
    if probability == 256 {
        return 0;
    }
    let exponent = 31 - probability.leading_zeros();
    let mut normalized = ((probability as u64) << (8 - exponent)) << 16;
    let mut fractional = 0u32;
    let mut shift = 8;
    while shift > 0 {
        shift -= 1;
        normalized = (normalized * normalized) >> 24;
        if normalized >= (512 << 16) {
            normalized >>= 1;
            fractional |= 1 << shift;
        }
    }
    (8 - exponent) * 256 - fractional
}

const COSTS: [u16; 257] = {
    let mut result = [0; 257];
    let mut probability = 0;
    while probability <= 256 {
        result[probability] = calculate_cost(probability as u32) as u16;
        probability += 1;
    }
    result
};

// A zero predecessor omits the EOB bit. The first token may have context
// zero from its neighbours instead, so the caller handles that case.
// The sign bit has equal cost for either sign.
const COEFF_GROUPS: usize = crate::default_coeff_probs::DEFAULT_COEFF_PROBS.len() / 11;
static SMALL_TOKEN_COSTS: [[u16; 5]; COEFF_GROUPS] = {
    let p = &crate::default_coeff_probs::DEFAULT_COEFF_PROBS;
    let mut table = [[0; 5]; COEFF_GROUPS];
    let mut group = 0;
    while group < table.len() {
        let i = group * 11;
        let more = if group % 3 == 0 {
            0
        } else {
            probability_cost(p[i], true)
        };
        let signed = more + probability_cost(p[i + 1], true) + probability_cost(128, false);
        let many = signed + probability_cost(p[i + 2], true) + probability_cost(p[i + 3], false);
        let last = many + probability_cost(p[i + 4], true);
        // At most seven costs, each bounded by 4096.
        table[group] = [
            (more + probability_cost(p[i + 1], false)) as u16,
            (signed + probability_cost(p[i + 2], false)) as u16,
            (many + probability_cost(p[i + 4], false)) as u16,
            (last + probability_cost(p[i + 5], false)) as u16,
            (last + probability_cost(p[i + 5], true)) as u16,
        ];
        group += 1;
    }
    table
};

const fn bit_cost(probability: u32) -> u32 {
    COSTS[probability as usize] as u32
}

pub(crate) const fn probability_cost(probability_of_zero: u8, bit: bool) -> u32 {
    bit_cost(if bit {
        256 - probability_of_zero as u32
    } else {
        probability_of_zero as u32
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn operation_buffer_has_a_fixed_reusable_limit() {
        let mut ops = OpBuffer::new().unwrap();
        for _ in 0..MAX_BUFFERED_OPS {
            ops.write(128, false).unwrap();
        }
        assert_eq!(ops.write(128, true), Err(EncodeError::OutputLimit));
        for _ in 0..MAX_BUFFERED_OPS {
            assert_eq!(ops.next(), Some((128, false)));
            ops.advance();
        }
        assert!(!ops.pending());
        ops.write(128, true).unwrap();
        assert_eq!(ops.next(), Some((128, true)));
    }

    #[test]
    fn fixed_point_cost_orders_probabilities() {
        assert_eq!(bit_cost(256), 0);
        assert_eq!(bit_cost(128), 256);
        assert_eq!(bit_cost(64), 512);
        assert!(bit_cost(1) > bit_cost(16));
        assert!(bit_cost(16) > bit_cost(64));
        let mut counter = RateCounter::default();
        counter.write(192, false).unwrap();
        let likely = counter.cost;
        counter.cost = 0;
        counter.write(192, true).unwrap();
        assert!(counter.cost > likely);
    }

    #[test]
    fn counter_matches_writer_for_every_partition_and_byte_boundary() {
        for range in 128..=255 {
            for probability in 0..=255 {
                for bit in [false, true] {
                    let mut counted = CountingBoolSink { range, shifts: 0 };
                    let mut writer = BoolWriter::new();
                    writer.range = range;
                    counted.write(probability, bit).unwrap();
                    writer.write(probability, bit).unwrap();
                    assert_eq!(counted.range, writer.range);
                    assert_eq!(counted.shifts, u64::from(24 - writer.bit_count));
                }
            }
        }
        // At probability 128, a zero bit takes exactly one shift from range 128.
        let mut counted = CountingBoolSink {
            range: 128,
            shifts: 0,
        };
        let mut writer = BoolWriter::new();
        writer.range = 128;
        for _ in 0..64 {
            assert_eq!(counted.finish_size().unwrap(), writer.bytes.len() + 4);
            counted.write(128, false).unwrap();
            writer.write(128, false).unwrap();
        }
    }

    #[test]
    fn counted_arithmetic_length_matches_finalized_writer() {
        let mut counted = CountingBoolSink::default();
        let mut actual = BoolWriter::new();
        let mut seed = 0x501u32;
        for i in 0..100_000 {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let probability = if i % 7 == 0 { 1 } else { (seed >> 16) as u8 };
            let bit = seed & 1 != 0;
            counted.write(probability, bit).unwrap();
            actual.write(probability, bit).unwrap();
        }
        assert_eq!(
            counted.finish_size().unwrap(),
            actual.finish().unwrap().len()
        );
    }
}
