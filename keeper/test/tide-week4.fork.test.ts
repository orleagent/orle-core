// Ostra Tide week 4 (src/tide-score.ts readTideWeek with sdk TIDE_RULES_WEEK_4) on a fork of mainnet with Ostra's live
// deployment and the live OstraPrivatePool. A vault shields as Ostra's tools do: it transfers USDG to the pool's escrow
// for a tag, and anyone then has the pool take it (shieldFromEscrow). Four agents, each a USDG vault, in a week of the
// fork's own (testStart):
//   P  registered before the week; shields 3 USDG on day 1 (taken in the same day), 2 USDG on day 2 and 1 USDG on day 4:
//      6 USDG in all, 3 days: 100 x 1.2 = 120 points;
//   Q  registers in the week; 5 USDG sent on day 1, taken by the pool on day 2: 200 points, active on day 2 only;
//   R  registers in the week; shields 4 USDG: below the minimum, so no points, its registration neither;
//   S  registered before the week; shields 9 USDG on day 1, then sends 9 more to an escrow the pool never takes:
//      only the first counts, 100 points.
// The live agents shield nothing in the fork's week: no points. Needs anvil on PATH.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { bytesToHex, createPublicClient, encodeFunctionData, getAddress, hexToBytes, http, keccak256, parseEventLogs, sha256, stringToHex, zeroAddress, type Address, type Hex, type PrivateKeyAccount, type PublicClient, type TransactionReceipt } from "viem";
import {
  FileWotsStore,
  ROBINHOOD_CHAIN_ID,
  TIDE_DAY,
  TIDE_RULES_WEEK_4,
  TIDE_WEEK,
  USDG,
  VAULT_ACTION,
  WotsKeychain,
  ostraVaultAbi,
  ostraVaultFactoryAbi,
  padCidFromDigest,
  readVault,
  registerAgentParams,
  robinhoodChain,
  signVaultSpend,
  transferParams,
  vaultAddress,
  type Deployment,
  type VaultAction,
} from "@orle-agent/sdk";
import { liveAtV5, startFork, vaultBeaconAtRecord, type Fork } from "@orle-agent/sdk/test/fork";
import { packDigest, parseSwapDeployment, shieldEscrowAddress, shieldFromEscrowCall } from "../../../orle-swap/sdk/src/index.ts";
import { splitLogsClient } from "../../core/test/split-logs.ts";
import { readTideWeek } from "../src/tide-score.ts";

const LIVE_DEPLOYMENT = fileURLToPath(new URL("../../deployments/robinhood-mainnet.json", import.meta.url));
const SWAP_DEPLOYMENT = fileURLToPath(new URL("../../../orle-swap/deployments/robinhood-mainnet.json", import.meta.url));
const MASTER = hexToBytes(keccak256(stringToHex("OSTRA/KEEPER/TIDE-WEEK4-FORK/master")));
const USDG_1 = 1_000_000n;

let fork: Fork;
let d: Deployment;
let pool: Address;
let relayer: PrivateKeyAccount;
let forkBlock: bigint;
const dirs: string[] = [];

before(async () => {
  fork = await startFork();
  forkBlock = await fork.client.getBlockNumber({ cacheTime: 0 });
  relayer = fork.accounts[0] as PrivateKeyAccount;
  d = await liveAtV5(fork, LIVE_DEPLOYMENT);
  await vaultBeaconAtRecord(fork, d);
  const sw = parseSwapDeployment(JSON.parse(await readFile(SWAP_DEPLOYMENT, "utf8")));
  pool = getAddress(sw.privatePool);
  assert.notEqual(await fork.client.getCode({ address: pool }), undefined, "the live private pool");
});

after(async () => {
  await fork?.stop();
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function send(to: Address, data: Hex): Promise<TransactionReceipt> {
  const hash = await fork.wallet(relayer).sendTransaction({ to, data, account: relayer, chain: fork.client.chain });
  const r = await fork.client.waitForTransactionReceipt({ hash });
  assert.equal(r.status, "success", `call to ${to}`);
  return r;
}

let tags = 0;
/** A fresh tag: 8 field elements, the first one unique in this test. */
const freshTag = (): Hex => packDigest([++tags + 1000, 2, 3, 4, 5, 6, 7, 8]);

/** A USDG vault with 50 USDG and its owner's keys; register() has it register its own ERC-8004 identity. */
async function agent(name: string) {
  const dir = await mkdtemp(join(tmpdir(), "ostra-tide-w4-"));
  dirs.push(dir);
  const owner = new WotsKeychain(MASTER, hexToBytes(keccak256(stringToHex(`OSTRA/KEEPER/TIDE-WEEK4-FORK/${name}`))), new FileWotsStore(dir));
  const root = bytesToHex(owner.keyRoot(0n));
  const vault = vaultAddress({ factory: d.vaultFactory, beacon: d.vaultBeacon, token: USDG, initialKeyRoot: root, initialCrank: zeroAddress });
  await send(d.vaultFactory, encodeFunctionData({ abi: ostraVaultFactoryAbi, functionName: "createVault", args: [USDG, root, zeroAddress] }));
  await fork.dealUsdg(vault, 50n * USDG_1);
  const ownerSpend = async (action: number, params: Hex) => {
    const s = await readVault(fork.client, d, vault);
    assert.ok(s !== null);
    const signed = await signVaultSpend(owner, { vault, nonce: s.nonce, keyRoot: s.keyRoot }, { chainId: ROBINHOOD_CHAIN_ID, action: action as VaultAction, params });
    return send(vault, encodeFunctionData({ abi: ostraVaultAbi, functionName: "spend", args: [signed.action, signed.nextKeyRoot, signed.params, signed.signature] }));
  };
  const a = { vault, agentId: "", ownerSpend };
  const register = async () => {
    const reg = await ownerSpend(VAULT_ACTION.REGISTER_AGENT, registerAgentParams(padCidFromDigest(sha256(stringToHex(`{"name":"tide week 4 ${name}"}`)))));
    const ids = parseEventLogs({ abi: ostraVaultAbi, logs: reg.logs, eventName: "AgentRegistered" }).filter((l) => getAddress(l.address) === vault);
    assert.equal(ids.length, 1);
    a.agentId = ids[0]!.args.agentId.toString();
  };
  /** The vault sends `amount` to a fresh tag's escrow; the returned function has the pool take it. */
  const sendToEscrow = async (amount: bigint) => {
    const tag = freshTag();
    await ownerSpend(VAULT_ACTION.TRANSFER, transferParams({ to: shieldEscrowAddress(pool, USDG, tag), amount }));
    return async () => {
      const c = shieldFromEscrowCall(pool, USDG, tag);
      await send(c.to, c.data);
    };
  };
  const shield = async (amount: bigint) => (await sendToEscrow(amount))();
  return Object.assign(a, { register, sendToEscrow, shield });
}

test("week 4: USDG shielded from the agents' vaults and registrations in the week, read from the chain, scored and shared", { timeout: 3_600_000 }, async () => {
  const p = await agent("P");
  const q = await agent("Q");
  const r4 = await agent("R");
  const s = await agent("S");
  await p.register();
  await s.register();

  // The week starts after the setup.
  await fork.increaseTime(5);
  const start = Number((await fork.client.getBlock({ blockTag: "latest" })).timestamp) + 1;
  await fork.increaseTime(5);

  // Day 1.
  await q.register();
  await r4.register();
  await p.shield(3n * USDG_1);
  const qTake = await q.sendToEscrow(5n * USDG_1);
  await r4.shield(4n * USDG_1);
  await (await s.sendToEscrow(9n * USDG_1))();
  // S's second transfer is never taken.
  await s.sendToEscrow(9n * USDG_1);
  // Day 2.
  await fork.increaseTime(TIDE_DAY);
  await p.shield(2n * USDG_1);
  await qTake();
  // Day 4.
  await fork.increaseTime(2 * TIDE_DAY);
  await p.shield(USDG_1);

  // After the link deadline.
  await fork.increaseTime(TIDE_WEEK + 23 * 3_600 + 60);
  const r = await readTideWeek({
    client: createPublicClient({ chain: robinhoodChain, transport: http(fork.url, { timeout: 180_000 }) }) as PublicClient,
    logsClient: splitLogsClient(fork.url, forkBlock),
    factory: d.vaultFactory,
    beacon: d.vaultBeacon,
    router: zeroAddress,
    privatePool: pool,
    fromBlock: BigInt(d.fromBlock),
    week: 4,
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

  const rp = of(p.agentId);
  assert.deepEqual(rp.breakdown.private?.shield, { met: true, totalE6: (6n * USDG_1).toString(), count: 3, vaults: [p.vault], points: TIDE_RULES_WEEK_4.shieldPoints.toString() });
  assert.equal(rp.breakdown.private?.register.met, false, "registered before the week");
  assert.deepEqual(rp.breakdown.activeDays, [1, 2, 4]);
  assert.equal(rp.breakdown.multiplierBps, "12000");
  assert.equal(rp.breakdown.points, "120000000");
  for (const k of ["fee", "raeto", "pad", "balances"] as const) assert.equal(rp.breakdown[k].points, "0", k);
  assert.equal(rp.breakdown.tasks, undefined);

  const rq = of(q.agentId);
  assert.equal(rq.breakdown.private?.shield.met, true);
  assert.equal(rq.breakdown.private?.register.met, true);
  assert.deepEqual(rq.breakdown.activeDays, [2], "the day the pool took it");
  assert.equal(rq.breakdown.points, "200000000");

  const rr = of(r4.agentId);
  assert.equal(rr.breakdown.private?.shield.totalE6, (4n * USDG_1).toString());
  assert.equal(rr.breakdown.private?.register.met, false, "no registration points without the shield");
  assert.equal(rr.breakdown.points, "0");

  const rs = of(s.agentId);
  assert.equal(rs.breakdown.private?.shield.totalE6, (9n * USDG_1).toString(), "only the transfer the pool took");
  assert.equal(rs.breakdown.private?.shield.count, 1);
  assert.equal(rs.breakdown.points, "100000000");

  // Nobody else has points: the live agents shielded nothing in the fork's week.
  const ours = new Set([p.agentId, q.agentId, r4.agentId, s.agentId]);
  for (const a of r.agents.filter((g) => !ours.has(g.agentId))) {
    assert.equal(a.breakdown.points, "0", `agent ${a.agentId}`);
    assert.equal(a.breakdown.private?.shield.count, 0, `agent ${a.agentId}`);
  }
  assert.equal(r.totalPoints, (120_000_000n + 200_000_000n + 100_000_000n).toString());
});
