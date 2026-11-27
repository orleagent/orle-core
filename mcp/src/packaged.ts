// Build metadata and WebAssembly checksums for the distributable MCP server.
// Operators supply deployments and service endpoints at runtime.

export type ProverHashes = { wasm: string; glue: string };

export type Packaged = {
  version: string;
  /** SHA-256 (0x hex) of dist/prover/ostra_prove_bg.wasm and of its glue ostra_prove.js, checked before either runs. */
  prover: ProverHashes;
};

declare const ORLE_PACKAGED: Packaged | undefined;

export const packaged: Packaged | null = typeof ORLE_PACKAGED === "undefined" ? null : ORLE_PACKAGED;
