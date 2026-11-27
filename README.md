# Orle Core

Core contracts and developer tools for Orle Agent on Robinhood Chain. This repository covers Winternitz one-time-key vaults, scoped agent keys, payment channels, the TypeScript SDK and the MCP server. It also includes the relayer, keeper, indexer, and Tide scoring code.

[Website](https://orleagent.xyz) · [Documentation](https://orleagent.xyz/docs/)

[Orle Swap](https://github.com/orleagent/orle-swap) provides routing, token locks and private balances. [Orle Pad](https://github.com/orleagent/orle-pad) handles job escrow and work reputation.

## Robinhood Chain mainnet

The Core deployment on chain ID 4663 includes 11 contracts for the registry, vaults, pool and splits. The deployment record lists each address, creation transaction, block number and runtime bytecode hash. [Core mainnet deployment](docs/deployments/robinhood-mainnet.json)

## Build from source

Install Foundry and Node.js 24. Clone the repos alongside each other so Core can resolve the Swap SDK.

```sh
git clone --recurse-submodules https://github.com/orleagent/orle-core.git
git clone --recurse-submodules https://github.com/orleagent/orle-swap.git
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

The MCP server reads your deployment record from `ORLE_DEPLOYMENT` and connects using `ORLE_RPC_URL` or `ORLE_RPC_URL_FILE`. Set `ORLE_SWAP_DEPLOYMENT` to enable Swap. See the [MCP setup guide](mcp/README.md) for the service URLs.

Set the settlement token, registries, Pad and Tide addresses, and routing dependencies for your installation. Keep operator settings and secrets in local configuration.

## Source and license

Adapted from [the MIT-licensed vault and agent protocol at commit `abd7cbd`](https://github.com/ostraagent/ostra-robinhood/tree/abd7cbd1642c33cbed05f9e44f0fbe1c073f006d). See [LICENSE](LICENSE) and the notices in `lib/`.
