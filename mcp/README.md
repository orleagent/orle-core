# Orle Agent MCP server

Run from the Core checkout with Node.js 24. The MCP server exposes vault, scoped agent-key, payment, swap, Pad, recovery and Tide tools against the contracts and services supplied by the operator.

Install the sibling Swap SDK and the Core packages as described in [Orle Core](../README.md). Then set the deployment and RPC variables in your MCP client environment and run the server from this directory with `npm start`. An Orle deployment and service configuration are required to use transaction tools.

| Variable | Purpose |
|---|---|
| `ORLE_DEPLOYMENT` | Required Core deployment record |
| `ORLE_RPC_URL` or `ORLE_RPC_URL_FILE` | Required RPC endpoint or a private file containing it |
| `ORLE_SWAP_DEPLOYMENT` | Optional Swap deployment record |
| `ORLE_HOME` | Local data directory, defaults to `~/.orle-agent` |
| `ORLE_RELAYER_URL` and `ORLE_KEEPER_URL` | Operator's relayer and keeper endpoints |
| `ORLE_AGGREGATOR_URL` and `ORLE_AI_URL` | Operator's shield aggregation and AI endpoints |
| `ORLE_PAD_INDEXER_URL` and `ORLE_TIDE_URL` | Operator's Pad index and Tide page |
| `ORLE_PROVER_WASM` | Optional path to the local WASM prover |

Keep credentials and deployment files outside Git. `npm run bundle` packages the server after you build the Swap WASM prover.
