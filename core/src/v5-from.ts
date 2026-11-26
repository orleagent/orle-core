// The block the vault beacon was upgraded to version 5 in: where every version 5 event starts.

import { getAbiItem, type AbiEvent, type Address, type Log, type PublicClient } from "viem";
import { getLogsChunked, ostraVaultAbi, upgradeableBeaconAbi, VAULT_V5, type Deployment } from "@orle-agent/sdk";

/**
 * The block of the vault beacon's first Upgraded to a version 5 implementation, or null while it has not been
 * upgraded. With the deployment record's vaultV5FromBlock, that one block is read (one eth_getLogs) and used when it
 * holds such an upgrade; otherwise, or without it, the beacon's history is scanned from the deployment's fromBlock.
 */
export async function v5UpgradeBlock(client: PublicClient, logsClient: PublicClient, d: Deployment): Promise<bigint | null> {
  const upgraded = getAbiItem({ abi: upgradeableBeaconAbi, name: "Upgraded" }) as AbiEvent;
  const firstV5 = async (logs: Log[]): Promise<bigint | null> => {
    for (const log of logs) {
      const impl = (log as unknown as { args: { implementation: Address } }).args.implementation;
      const version = Number(await client.readContract({ address: impl, abi: ostraVaultAbi, functionName: "VERSION" }).catch(() => 0));
      if (version >= VAULT_V5) return log.blockNumber as bigint;
    }
    return null;
  };
  if (d.vaultV5FromBlock !== undefined) {
    const at = BigInt(d.vaultV5FromBlock);
    const known = await firstV5((await logsClient.getLogs({ address: d.vaultBeacon, event: upgraded, fromBlock: at, toBlock: at, strict: true } as never)) as unknown as Log[]);
    if (known !== null) return known;
  }
  const head = await logsClient.getBlockNumber();
  return firstV5((await getLogsChunked(logsClient, { address: d.vaultBeacon, event: upgraded, fromBlock: BigInt(d.fromBlock), toBlock: head })) as unknown as Log[]);
}
