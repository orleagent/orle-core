// V5Service.fromBlock against Robinhood Chain mainnet itself (no fork, nothing sent): with the deployment record's
// vaultV5FromBlock it reads that one block of the vault beacon's logs, and it comes to the same block as the scan of the
// beacon's history, which it falls back to when the record has no such block or names a block without the upgrade.
//
//   OSTRA_RPC_URL   the RPC to read through (default: the public Robinhood Chain RPC; never printed)

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseDeployment, robinhoodClient } from "@orle-agent/sdk";
import { V5Service, type V5Parts } from "../src/index.ts";

const url = process.env.OSTRA_RPC_URL || "https://rpc.mainnet.chain.robinhood.com";
const live = parseDeployment(JSON.parse(readFileSync(new URL("../../deployments/robinhood-mainnet.json", import.meta.url), "utf8")));

/** A V5Service over the live chain whose logs client counts its eth_getLogs requests. */
function service(deployment: typeof live): { v5: V5Service; getLogsCalls: () => number } {
  const client = robinhoodClient(url);
  const logsClient = robinhoodClient(url);
  let calls = 0;
  const target = logsClient as unknown as { getLogs: (args: unknown) => Promise<unknown> };
  const getLogs = target.getLogs.bind(logsClient);
  target.getLogs = (args: unknown) => {
    calls++;
    return getLogs(args);
  };
  const parts = { client, logsClient, config: { deployment } } as unknown as V5Parts;
  return { v5: new V5Service(parts), getLogsCalls: () => calls };
}

test("the live record names the version 5 upgrade block", () => {
  assert.equal(live.vaultV5FromBlock, "109873787");
});

test("vaultV5FromBlock: one eth_getLogs, the same block as the scan", async () => {
  const known = service(live);
  const a = await known.v5.fromBlock();
  assert.equal(known.getLogsCalls(), 1);
  assert.equal(await known.v5.fromBlock(), a); // kept
  assert.equal(known.getLogsCalls(), 1);

  const { vaultV5FromBlock: _, ...withoutIt } = live;
  const scan = service(withoutIt);
  const b = await scan.v5.fromBlock();
  assert.ok(scan.getLogsCalls() > 1);
  assert.equal(a, b);
  assert.equal(a, BigInt(live.vaultV5FromBlock as string));
});

test("a vaultV5FromBlock without the upgrade falls back to the scan", async () => {
  const wrong = service({ ...live, vaultV5FromBlock: (BigInt(live.vaultV5FromBlock as string) - 1n).toString() });
  assert.equal(await wrong.v5.fromBlock(), BigInt(live.vaultV5FromBlock as string));
  assert.ok(wrong.getLogsCalls() > 1);
});

test("parseDeployment checks vaultV5FromBlock", () => {
  const raw = JSON.parse(readFileSync(new URL("../../deployments/robinhood-mainnet.json", import.meta.url), "utf8"));
  assert.throws(() => parseDeployment({ ...raw, vaultV5FromBlock: 109873787 }), /vaultV5FromBlock must be a block number/);
  assert.throws(() => parseDeployment({ ...raw, vaultV5FromBlock: "0x1" }), /vaultV5FromBlock must be a block number/);
  const { vaultModuleV5: _m, ...noV5 } = raw;
  assert.throws(() => parseDeployment(noV5), /a deployment with a vaultV5FromBlock has a vaultModuleV5/);
  assert.throws(() => parseDeployment({ ...raw, vaultV5FromBlock: "1" }), /vaultV5FromBlock is before its fromBlock/);
  const { vaultV5FromBlock: _f, ...without } = raw;
  assert.equal(parseDeployment(without).vaultV5FromBlock, undefined);
});
