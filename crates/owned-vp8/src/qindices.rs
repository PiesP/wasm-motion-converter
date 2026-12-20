// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP
//! Segment quantizer indices and adjustments shared by allocation and preset selection.

const BASE: [usize; 3] = [40, 22, 8];
const CHROMATIC_FLAT: [usize; 3] = [18, 19, 15];
const CHROMATIC_RAMP: [usize; 3] = [32, 27, 15];
const TEXTURED: [usize; 3] = [32, 28, 14];
const TEXTURED_MONO: [usize; 3] = [34, 27, 14];

pub(crate) const SMOOTH: usize = 6;
pub(crate) const MEDIUM_LUMA_REDUCTION: usize = 2;
pub(crate) const MIXED_Y1_AC_QINDEX_INCREASE: usize = 4;
pub(crate) const HIGH_CHROMA_LOSS_QINDEX_REDUCTION: usize = 4;

pub(crate) fn preset_index(quality: u32) -> usize {
    match quality {
        60 => 0,
        75 => 1,
        _ => 2,
    }
}

pub(crate) fn base(quality: u32) -> usize {
    BASE[preset_index(quality)]
}

pub(crate) fn chromatic_flat(quality: u32) -> usize {
    CHROMATIC_FLAT[preset_index(quality)]
}

pub(crate) fn chromatic_ramp(quality: u32) -> usize {
    CHROMATIC_RAMP[preset_index(quality)]
}

pub(crate) fn textured(quality: u32, neutral_chroma: bool) -> usize {
    let table = if neutral_chroma {
        TEXTURED_MONO
    } else {
        TEXTURED
    };
    table[preset_index(quality)]
}
