// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

/** Leaf state holder so lightweight callers can forward a compiled module without importing owned-demux-core. */
let compiledDemuxModule: WebAssembly.Module | undefined;

export function getCompiledOwnedDemuxModule(): WebAssembly.Module | undefined {
  return compiledDemuxModule;
}

export function setCompiledOwnedDemuxModule(module: WebAssembly.Module | undefined): void {
  compiledDemuxModule = module;
}
