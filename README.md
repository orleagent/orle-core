# Orle Core

Core contracts and developer tools for Orle Agent on Robinhood Chain. This repository covers Winternitz one-time-key vaults, scoped agent keys, payment channels, the TypeScript SDK and the MCP server. It also includes the relayer, keeper, indexer, and Tide scoring code.

[Orle Swap](https://github.com/paidbeam/orle-swap) provides routing, token locks and private balances. [Orle Pad](https://github.com/paidbeam/orle-pad) handles job escrow and work reputation.

## Build from source

Install Foundry and Node.js 24. Clone the repos alongside each other so Core can resolve the Swap SDK.

```sh
git clone --recurse-submodules https://github.com/paidbeam/orle-core.git
git clone --recurse-submodules https://github.com/paidbeam/orle-swap.git
npm --prefix orle-swap/sdk ci
cd orle-core
forge build
forge test --no-match-path '**/*.fork.t.sol'
npm --prefix sdk ci
npm --prefix sdk run typecheck
npm --prefix core ci
npm --prefix core run typecheck
npm --prefix mcp ci
npm --prefix mcp run typecheck
```

## Configure an installation

The MCP server requires an operator's deployment record in `OSTRA_DEPLOYMENT` and RPC access in `OSTRA_RPC_URL` or `OSTRA_RPC_URL_FILE`. Set `OSTRA_SWAP_DEPLOYMENT` to enable Swap. Set the relayer, keeper, aggregator, AI and Pad index URLs for the services you operate. The package build carries only version and prover metadata. `OSTRA_*` configuration keys and signed message domains keep their protocol-compatible spelling.

The source is being prepared for an independent Orle deployment. The remaining chain-specific settings include the settlement token, registries, Pad and Tide addresses, and routing dependencies. Deployment files and secrets belong in operator-local configuration.

## Source and license

Adapted from [the MIT-licensed vault and agent protocol at commit `abd7cbd`](https://github.com/ostraagent/ostra-robinhood/tree/abd7cbd1642c33cbed05f9e44f0fbe1c073f006d). See [LICENSE](LICENSE) and the notices in `lib/`.
