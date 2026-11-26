// Ostra Tide week 3 (src/tide-score.ts readTideWeek with sdk TIDE_RULES_WEEK_3) on a fork of mainnet with Ostra's live
// deployment (version 5 vaults, the live ERC-8004 registry and OstraTide's week 3 pot). Four agents, each a USDG vault
// that registered itself, in a week of the fork's own (testStart):
//   X  policy with limits, agent key, agent transfers on days 1 to 3, and an order its agent key sets runs on day 3:
//      both tasks, 3 active days, x1.2: 240 points;
//   W  no agent key; an order the owner set runs on day 1: the order task only, 100 points;
//   Y  its agent key used on day 1, then the owner sets a new key it never uses: no task;
//   Z  an agent key used on day 1 under a policy with no daily budget: no task.
// The live agents have no v5 event in the fork's week: no points. X's agent spends are counted from the receipts here.
// Needs anvil on PATH.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { bytesToHex, createPublicClient, encodeFunctionData, getAddress, hexToBytes, http, keccak256, parseAbi, parseEventLogs, sha256, stringToHex, zeroAddress, type Address, type Hex, type PrivateKeyAccount, type PublicClient, type TransactionReceipt } from "viem";
import {
  ALLOW_KIND,
  EMPTY_POLICY,
  FileWotsStore,
  ORDER_KIND,
  OSTRA_TIDE,
  ROBINHOOD_CHAIN_ID,
  TIDE_DAY,
  TIDE_RULES_WEEK_3,
  TIDE_WEEK,
  USDG,
  VAULT_ACTION,
  WotsKeychain,
  agentActionMask,
  allowValue,
  cancelOrderParams,
  ostraVaultAbi,
  ostraVaultFactoryAbi,
  ostraVaultModuleV5Abi,
  padCidFromDigest,
  policyParams,
  readV5,
  readVault,
  registerAgentParams,
  robinhoodChain,
  setAgentKeyParams,
  setAllowParams,
  setOrderParams,
  signAgentSpend,
  signVaultSpend,
  spendAsAgentCall,
  transferParams,
  vaultAddress,
  type Deployment,
  type VaultAction,
} from "@orle-agent/sdk";
import { liveAtV5, startFork, vaultBeaconAtRecord, type Fork } from "@orle-agent/sdk/test/fork";
import { splitLogsClient } from "../../core/test/split-logs.ts";
import { readTideWeek } from "../src/tide-score.ts";

const LIVE_DEPLOYMENT = fileURLToPath(new URL("../../deployments/robinhood-mainnet.json", import.meta.url));
const MASTER = hexToBytes(keccak256(stringToHex("OSTRA/KEEPER/TIDE-WEEK3-FORK/master")));
const DEST = getAddress("0x00000000000000000000000000000000000C0D53");
const USDG_1 = 1_000_000n;
const tideAbi = parseAbi(["function potBalance(uint256 week) view returns (uint256)"]);

let fork: Fork;
let d: Deployment;
let relayer: PrivateKeyAccount;
let forkBlock: bigint;
const dirs: string[] = [];

before(async () => {
  fork = await startFork();
  forkBlock = await fork.client.getBlockNumber({ cacheTime: 0 });
  relayer = fork.accounts[0] as PrivateKeyAccount;
  d = await liveAtV5(fork, LIVE_DEPLOYMENT);
  await vaultBeaconAtRecord(fork, d);
});

after(async () => {
  await fork?.stop();
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function keychain(name: string): Promise<WotsKeychain> {
  const dir = await mkdtemp(join(tmpdir(), "ostra-tide-w3-"));
  dirs.push(dir);
  return new WotsKeychain(MASTER, hexToBytes(keccak256(stringToHex(`OSTRA/KEEPER/TIDE-WEEK3-FORK/${name}`))), new FileWotsStore(dir));
}

async function send(to: Address, data: Hex): Promise<TransactionReceipt> {
  const hash = await fork.wallet(relayer).sendTransaction({ to, data, account: relayer, chain: fork.client.chain });
  const r = await fork.client.waitForTransactionReceipt({ hash });
  assert.equal(r.status, "success", `call to ${to}`);
  return r;
}

/** A USDG vault with 50 USDG that registered its own ERC-8004 identity, and its owner's and agent's keys. */
async function agent(name: string) {
  const owner = await keychain(`${name}/owner`);
  const agentKeys = await keychain(`${name}/agent`);
  const root = bytesToHex(owner.keyRoot(0n));
  const vault = vaultAddress({ factory: d.vaultFactory, beacon: d.vaultBeacon, token: USDG, initialKeyRoot: root, initialCrank: zeroAddress });
  await send(d.vaultFactory, encodeFunctionData({ abi: ostraVaultFactoryAbi, functionName: "createVault", args: [USDG, root, zeroAddress] }));
  await fork.dealUsdg(vault, 50n * USDG_1);
  let agentIndex = 0n;
  const ownerSpend = async (action: number, params: Hex) => {
    const s = await readVault(fork.client, d, vault);
    assert.ok(s !== null);
    const signed = await signVaultSpend(owner, { vault, nonce: s.nonce, keyRoot: s.keyRoot }, { chainId: ROBINHOOD_CHAIN_ID, action: action as VaultAction, params });
    return send(vault, encodeFunctionData({ abi: ostraVaultAbi, functionName: "spend", args: [signed.action, signed.nextKeyRoot, signed.params, signed.signature] }));
  };
  const agentSpend = async (action: number, params: Hex) => {
    const s = await readV5(fork.client, vault);
    const v = await readVault(fork.client, d, vault);
    assert.ok(s !== null && v !== null);
    const signed = await signAgentSpend(agentKeys, { vault, agentNonce: s.agentKey.agentNonce, keyRoot: s.agentKey.root, vaultKeyRoot: v.keyRoot, index: agentIndex, nextIndex: agentIndex + 1n }, { chainId: ROBINHOOD_CHAIN_ID, action: action as VaultAction, params });
    const call = spendAsAgentCall(vault, signed);
    agentIndex += 1n;
    return send(call.to, call.data);
  };
  const reg = await ownerSpend(VAULT_ACTION.REGISTER_AGENT, registerAgentParams(padCidFromDigest(sha256(stringToHex(`{"name":"tide week 3 ${name}"}`)))));
  const ids = parseEventLogs({ abi: ostraVaultAbi, logs: reg.logs, eventName: "AgentRegistered" }).filter((l) => getAddress(l.address) === vault);
  assert.equal(ids.length, 1);
  const setKey = async (index: bigint) => {
    agentIndex = index;
    const now = (await fork.client.getBlock()).timestamp;
    await ownerSpend(VAULT_ACTION.SET_AGENT_KEY, setAgentKeyParams({ root: bytesToHex(agentKeys.keyRoot(index)), expiry: now + 20n * 86_400n }));
  };
  return { vault, agentId: ids[0]!.args.agentId.toString(), ownerSpend, agentSpend, setKey };
}

const limits = (actions: number[], daily = 20n * USDG_1) => policyParams({ ...EMPTY_POLICY, actions: agentActionMask(actions), perTx: 5n * USDG_1, daily });
const payOrder = setOrderParams({ kind: ORDER_KIND.PAY, venueKind: 0, target: DEST, amount: USDG_1, threshold: 0n, interval: 3_600, runs: 2, endAt: 0n });
const allowDest = setAllowParams({ kind: ALLOW_KIND.RECIPIENT, value: allowValue(ALLOW_KIND.RECIPIENT, DEST), allowed: true });
const agentSpends = (r: TransactionReceipt, vault: Address) => parseEventLogs({ abi: ostraVaultModuleV5Abi, logs: r.logs, eventName: "AgentSpent" }).filter((l) => getAddress(l.address) === vault).length;
const runOrder = (vault: Address, id: bigint) => send(vault, encodeFunctionData({ abi: ostraVaultAbi, functionName: "runOrder", args: [id] }));

test("week 3: the agent key and standing order tasks, read from the chain, scored and shared", { timeout: 3_600_000 }, async () => {
  const x = await agent("X");
  const w = await agent("W");
  const y = await agent("Y");
  const z = await agent("Z");
  for (const a of [x, w, y]) {
    await a.ownerSpend(VAULT_ACTION.SET_POLICY, limits([VAULT_ACTION.TRANSFER, VAULT_ACTION.SET_ORDER]));
    await a.ownerSpend(VAULT_ACTION.SET_ALLOW, allowDest);
  }
  await z.ownerSpend(VAULT_ACTION.SET_POLICY, limits([VAULT_ACTION.CANCEL_ORDER], 0n));
  for (const a of [x, y, z]) await a.setKey(0n);
  await w.ownerSpend(VAULT_ACTION.SET_ORDER, payOrder);

  // The week starts after the setup.
  await fork.increaseTime(5);
  const start = Number((await fork.client.getBlock({ blockTag: "latest" })).timestamp) + 1;
  await fork.increaseTime(5);

  // Day 1.
  let xSpends = agentSpends(await x.agentSpend(VAULT_ACTION.TRANSFER, transferParams({ to: DEST, amount: USDG_1 })), x.vault);
  await y.agentSpend(VAULT_ACTION.TRANSFER, transferParams({ to: DEST, amount: USDG_1 }));
  await y.setKey(50n);
  await z.agentSpend(VAULT_ACTION.CANCEL_ORDER, cancelOrderParams(7n));
  await runOrder(w.vault, 1n);
  // Day 2.
  await fork.increaseTime(TIDE_DAY);
  xSpends += agentSpends(await x.agentSpend(VAULT_ACTION.TRANSFER, transferParams({ to: DEST, amount: USDG_1 })), x.vault);
  // Day 3: X's agent key sets a PAY order, which runs.
  await fork.increaseTime(TIDE_DAY);
  xSpends += agentSpends(await x.agentSpend(VAULT_ACTION.SET_ORDER, payOrder), x.vault);
  const xOrder = (await readV5(fork.client, x.vault))!.orderCount;
  await runOrder(x.vault, xOrder);
  assert.equal(xSpends, 3);
  const z5 = await readV5(fork.client, z.vault);
  assert.equal(z5?.policy.daily, 0n);
  assert.equal(z5?.agentKey.inForce, true);

  // After the link deadline.
  await fork.increaseTime(TIDE_WEEK + 23 * 3_600 + 60);
  const r = await readTideWeek({
    client: createPublicClient({ chain: robinhoodChain, transport: http(fork.url, { timeout: 180_000 }) }) as PublicClient,
    logsClient: splitLogsClient(fork.url, forkBlock),
    factory: d.vaultFactory,
    beacon: d.vaultBeacon,
    router: zeroAddress,
    fromBlock: BigInt(d.fromBlock),
    week: 3,
    links: [],
    own: new Set(),
    linkDeadline: start + TIDE_WEEK + 23 * 3_600,
    chainId: d.chainId,
    testStart: start,
  });
  assert.equal(r.final, true);
  const of = (id: string) => {
    const a = r.agents.find((g) => g.agentId === id);
    assert.ok(a !== undefined, `agent ${id} takes part`);
    return a;
  };

  const rx = of(x.agentId);
  assert.equal(rx.identityVault, x.vault);
  assert.deepEqual(rx.breakdown.tasks?.agentKey, { met: true, vaults: [x.vault], points: TIDE_RULES_WEEK_3.agentKeyPoints.toString() });
  assert.deepEqual(rx.breakdown.tasks?.order, { met: true, runs: 1, vaults: [x.vault], points: TIDE_RULES_WEEK_3.orderRunPoints.toString() });
  assert.deepEqual(rx.breakdown.tasks?.vaults, [{ vault: x.vault, agentSpends: xSpends, keyUsedSinceChange: true, keyInForce: true, perTx: (5n * USDG_1).toString(), daily: (20n * USDG_1).toString(), orderRuns: 1 }]);
  assert.deepEqual(rx.breakdown.activeDays, [1, 2, 3]);
  assert.equal(rx.breakdown.multiplierBps, "12000");
  assert.equal(rx.breakdown.points, "240000000");
  for (const k of ["fee", "raeto", "pad", "balances"] as const) assert.equal(rx.breakdown[k].points, "0", k);

  const rw = of(w.agentId);
  assert.equal(rw.breakdown.tasks?.agentKey.met, false);
  assert.equal(rw.breakdown.tasks?.order.met, true);
  assert.deepEqual(rw.breakdown.activeDays, [1]);
  assert.equal(rw.breakdown.points, "100000000");

  const ry = of(y.agentId);
  assert.deepEqual(ry.breakdown.tasks?.vaults.map((v) => [v.agentSpends, v.keyUsedSinceChange, v.keyInForce]), [[1, false, true]], "a new key, never used");
  assert.equal(ry.breakdown.points, "0");

  const rz = of(z.agentId);
  assert.deepEqual(rz.breakdown.tasks?.vaults.map((v) => [v.agentSpends, v.keyInForce, v.daily]), [[1, true, "0"]], "no daily budget");
  assert.equal(rz.breakdown.points, "0");

  // Nobody else has points: the live agents did nothing in the fork's week.
  const ours = new Set([x.agentId, w.agentId, y.agentId, z.agentId]);
  for (const a of r.agents.filter((g) => !ours.has(g.agentId))) {
    assert.equal(a.breakdown.points, "0", `agent ${a.agentId}`);
    assert.equal(a.breakdown.tasks?.vaults.length, 0, `agent ${a.agentId}`);
  }
  assert.equal(r.totalPoints, "340000000");

  // Shares of the live week 3 pot: X and W each get the 20% cap (or nothing from an empty pot).
  const pot = (await fork.client.readContract({ address: OSTRA_TIDE, abi: tideAbi, functionName: "potBalance", args: [3n] })) as bigint;
  assert.equal(r.pot, pot.toString());
  const cap = (pot * TIDE_RULES_WEEK_3.shareCapBps) / 10_000n;
  assert.equal(rx.share, cap.toString());
  assert.equal(rw.share, cap.toString());
  if (pot > 0n) {
    assert.ok(r.tree !== null);
    assert.deepEqual(r.tree.leaves.map((l) => l.agentId).sort(), [w.agentId, x.agentId].sort());
  }
});
