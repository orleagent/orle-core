// Ostra Tide's shared rules (src/tide.ts): the link digests and view key, an OSTRA vault named as payee by its
// creation params, week 1's score (fees netted per pair and capped, Raeto credits, average balances under the combined
// cap, active days and multipliers), week 2's rows, week 3's vault v5 tasks, week 4's private pool tasks, the pot's
// shares under the 20% cap, and
// the Merkle tree's proofs. The leaf against
// the deployed OstraTide, and a payee's address against the live factory's createVault, are checked in keeper's fork
// test (test/tide-pay.fork.test.ts).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { getAddress, type Address, type Hex } from "viem";
import { OSTRA, USDG } from "../src/constants.ts";
import { parseDeployment } from "../src/deployment.ts";
import { vaultAddress } from "../src/messages.ts";
import {
  TIDE_RULES,
  TIDE_RULES_WEEK_1,
  TIDE_RULES_WEEK_2,
  TIDE_RULES_WEEK_3,
  TIDE_RULES_WEEK_4,
  TIDE_START,
  tideLeaf,
  tideFeePair,
  tideMemberDigest,
  tidePayeeCreation,
  tidePayeeVault,
  tideScore,
  tideSetDigest,
  tideShares,
  tideSortVaults,
  tideTree,
  tideVerify,
  tideViewKey,
  tideWeekAt,
  tideWeekSpan,
  type TideAgentInput,
  type TideDay,
  type TideShield,
  type TideV5Vault,
} from "../src/tide.ts";

const S1: Hex = `0x${"11".repeat(32)}`;
const S2: Hex = `0x${"22".repeat(32)}`;
const A: Address = getAddress("0x00000000000000000000000000000000000000a1");
const B: Address = getAddress("0x00000000000000000000000000000000000000b2");
const NVDA: Address = getAddress("0x00000000000000000000000000000000000000c3");
const day = (n: number, h = 12) => TIDE_START + (n - 1) * 86_400 + h * 3600;
const zeroDays: TideDay[] = Array.from({ length: 7 }, () => ({ cashE6: 0n, borroE6: 0n, idleE6: 0n }));

test("weeks: week 1 starts at START and lasts seven days", () => {
  assert.equal(tideWeekAt(TIDE_START - 1), 0);
  assert.equal(tideWeekAt(TIDE_START), 1);
  assert.equal(tideWeekAt(TIDE_START + 604_799), 1);
  assert.equal(tideWeekAt(TIDE_START + 604_800), 2);
  assert.deepEqual(tideWeekSpan(1), { start: TIDE_START, end: TIDE_START + 604_800 });
  assert.throws(() => tideWeekSpan(0));
});

test("link digests: fixed, distinct per secret, vault and order-free list; the payee must be listed", () => {
  const m = tideMemberDigest({ chainId: 4663, agentId: "19802", vault: A, secret: S1 });
  assert.equal(m, tideMemberDigest({ chainId: 4663, agentId: 19802n, vault: A.toLowerCase() as Address, secret: S1 }));
  assert.notEqual(m, tideMemberDigest({ chainId: 4663, agentId: "19802", vault: A, secret: S2 }));
  assert.notEqual(m, tideMemberDigest({ chainId: 4663, agentId: "19802", vault: B, secret: S1 }));
  assert.notEqual(m, tideMemberDigest({ chainId: 4663, agentId: "19803", vault: A, secret: S1 }));
  assert.notEqual(m, tideMemberDigest({ chainId: 1, agentId: "19802", vault: A, secret: S1 }));
  const s = tideSetDigest({ chainId: 4663, agentId: "19802", vaults: [B, A, A], payee: null, secret: S1 });
  assert.equal(s, tideSetDigest({ chainId: 4663, agentId: "19802", vaults: [A, B], payee: null, secret: S1 }));
  assert.notEqual(s, tideSetDigest({ chainId: 4663, agentId: "19802", vaults: [A, B], payee: B, secret: S1 }));
  assert.notEqual(s, tideSetDigest({ chainId: 4663, agentId: "19802", vaults: [A], payee: null, secret: S1 }));
  assert.throws(() => tideSetDigest({ chainId: 4663, agentId: "19802", vaults: [A], payee: B, secret: S1 }), /payee/);
  // A payee outside the list (an OSTRA vault created at payout) only when said so, and then never one of the list.
  const outside = tideSetDigest({ chainId: 4663, agentId: "19802", vaults: [A], payee: B, secret: S1, outsidePayee: true });
  assert.notEqual(outside, tideSetDigest({ chainId: 4663, agentId: "19802", vaults: [A], payee: null, secret: S1 }));
  assert.notEqual(outside, tideSetDigest({ chainId: 4663, agentId: "19802", vaults: [A, B], payee: B, secret: S1 }));
  assert.throws(() => tideSetDigest({ chainId: 4663, agentId: "19802", vaults: [A, B], payee: B, secret: S1, outsidePayee: true }), /not one of the linked vaults/);
  assert.throws(() => tideSetDigest({ chainId: 4663, agentId: "19802", vaults: [A], payee: null, secret: S1, outsidePayee: true }), /not one of the linked vaults/);
  assert.throws(() => tideMemberDigest({ chainId: 4663, agentId: "19802", vault: A, secret: `0x${"00".repeat(32)}` }), /secret/);
  assert.throws(() => tideMemberDigest({ chainId: 4663, agentId: "-1", vault: A, secret: S1 }), /agent id/);
  assert.deepEqual(tideSortVaults([B, A.toLowerCase()]), [A, B]);
  assert.notEqual(tideViewKey(S1), tideViewKey(S2));
  assert.notEqual(tideViewKey(S1), S1);
});

test("payee created at payout: its creation params name exactly the vault the deployment's factory creates, in OSTRA only", () => {
  const d = parseDeployment(JSON.parse(readFileSync(new URL("../../deployments/robinhood-mainnet.json", import.meta.url), "utf8")));
  const root: Hex = `0x${"5a".repeat(32)}`;
  const c = tidePayeeCreation({ token: OSTRA.toLowerCase(), initialKeyRoot: root.toUpperCase().replace("0X", "0x"), initialCrank: "0x0000000000000000000000000000000000000000" });
  assert.deepEqual(c, { token: OSTRA, initialKeyRoot: root, initialCrank: getAddress("0x0000000000000000000000000000000000000000") });
  assert.equal(tidePayeeVault(d, c), vaultAddress({ factory: d.vaultFactory, beacon: d.vaultBeacon, token: OSTRA, initialKeyRoot: root, initialCrank: c.initialCrank }));
  assert.notEqual(tidePayeeVault(d, c), tidePayeeVault(d, { ...c, initialKeyRoot: `0x${"5b".repeat(32)}` }));
  assert.throws(() => tidePayeeVault(d, { ...c, token: USDG }), /OSTRA vault/);
  for (const bad of [null, [], "x", { ...c, token: USDG }, { ...c, initialKeyRoot: `0x${"00".repeat(32)}` }, { ...c, initialKeyRoot: "0x12" }, { ...c, initialCrank: "nope" }, { token: OSTRA, initialKeyRoot: root }]) {
    assert.throws(() => tidePayeeCreation(bad), RangeError, JSON.stringify(bad));
  }
});

const agent = (over: Partial<TideAgentInput>): TideAgentInput => ({ agentId: "1", registeredAt: TIDE_START + 10, fees: [], raeto: [], days: zeroDays, ...over });

test("score: fees netted per pair, capped at $20, 100 points a dollar; fees outside the week ignored", () => {
  // NVDA bought for $1,000 and sold for $600: 400/1600 of its $8 of fees count, $2.
  const r = tideScore(
    agent({
      fees: [
        { time: day(1), feeE6: 5_000_000n, pair: "P", side: "buy", volumeE6: 1_000_000_000n },
        { time: day(2), feeE6: 3_000_000n, pair: "P", side: "sell", volumeE6: 600_000_000n },
        { time: TIDE_START - 1, feeE6: 9_000_000n, pair: "P", side: "buy", volumeE6: 1n },
      ],
    }),
    1,
  );
  assert.equal(r.fee.paidE6, "8000000");
  assert.equal(r.fee.countedE6, "2000000");
  assert.equal(r.fee.nettedOutE6, "6000000");
  assert.equal(r.fee.points, "200000000"); // 200 points
  const big = tideScore(agent({ fees: [{ time: day(3), feeE6: 50_000_000n, pair: "P", side: "buy", volumeE6: 10n ** 12n }] }), 1);
  assert.equal(big.fee.cappedE6, "20000000");
  assert.equal(big.fee.points, "2000000000"); // 2,000 points
  // A swap and its way back are one pair, opposite sides.
  const USDG = getAddress("0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168");
  const there = tideFeePair(USDG, NVDA);
  const back = tideFeePair(NVDA, USDG);
  assert.equal(there.pair, back.pair);
  assert.notEqual(there.side, back.side);
});

test("score: Raeto credits 10 points a dollar; balances averaged over seven days under the $1,000 cap, 2-point ones first", () => {
  const days: TideDay[] = Array.from({ length: 7 }, (_, i) => ({ cashE6: 700_000_000n, borroE6: 0n, idleE6: i === 0 ? 2_100_000_000n : 0n }));
  const r = tideScore(agent({ raeto: [{ time: day(4), usdE6: 2_500_000n }], days }), 1);
  assert.equal(r.raeto.points, "25000000");
  assert.equal(r.balances.cashAvgE6, "700000000");
  assert.equal(r.balances.idleAvgE6, "300000000");
  assert.equal(r.balances.countedCashE6, "700000000");
  assert.equal(r.balances.countedIdleE6, "300000000");
  assert.equal(r.balances.points, "1700000000"); // 700 x 2 + 300 x 1
  const over = tideScore(agent({ days: Array.from({ length: 7 }, () => ({ cashE6: 0n, borroE6: 900_000_000n, idleE6: 900_000_000n })) }), 1);
  assert.equal(over.balances.countedBorroE6, "900000000");
  assert.equal(over.balances.countedIdleE6, "100000000");
  assert.equal(over.balances.points, "1900000000");
});

test("score: active days from $0.10 a UTC day; x1.2 from 3 days, x1.3 at 7, x1.5 when registered before week 1", () => {
  const spendOn = (ds: number[]) => ds.map((d) => ({ time: day(d), usdE6: 100_000n }));
  const two = tideScore(agent({ raeto: [...spendOn([1, 2]), { time: day(3), usdE6: 99_999n }] }), 1);
  assert.deepEqual(two.activeDays, [1, 2]);
  assert.equal(two.multiplierBps, "10000");
  const three = tideScore(agent({ raeto: spendOn([1, 4, 7]) }), 1);
  assert.deepEqual(three.activeDays, [1, 4, 7]);
  assert.equal(three.multiplierBps, "12000");
  assert.equal(three.points, ((3_000_000n * 12_000n) / 10_000n).toString());
  const seven = tideScore(agent({ registeredAt: TIDE_START - 1, raeto: spendOn([1, 2, 3, 4, 5, 6, 7]) }), 1);
  assert.equal(seven.early, true);
  assert.equal(seven.multiplierBps, "19500");
  // The last second of the week is day 7; the first of the next is not counted.
  const edge = tideScore(agent({ raeto: [{ time: TIDE_START + 604_799, usdE6: 1_000_000n }, { time: TIDE_START + 604_800, usdE6: 1_000_000n }] }), 1);
  assert.deepEqual(edge.activeDays, [7]);
  assert.equal(edge.raeto.paidE6, "1000000");
  assert.throws(() => tideScore(agent({ days: zeroDays.slice(1) }), 1), /seven days/);
});

test("shares: by points, at most 20% of the pot each, the rest shared again; what nobody can take stays", () => {
  const pot = 5_000_000n * 10n ** 18n;
  const s = tideShares(
    [
      { agentId: "a", points: 900n },
      { agentId: "b", points: 50n },
      { agentId: "c", points: 50n },
      { agentId: "z", points: 0n },
    ],
    pot,
  );
  assert.equal(s.get("a"), pot / 5n);
  assert.equal(s.has("z"), false);
  // b and c take 20% each too (each would get half of the 80% left), so 40% stays.
  assert.equal(s.get("b"), pot / 5n);
  assert.equal(s.get("c"), pot / 5n);
  const many = tideShares(Array.from({ length: 10 }, (_, i) => ({ agentId: String(i), points: i === 0 ? 1_000n : 10n })), 1_000_000n);
  assert.equal(many.get("0"), 200_000n);
  for (let i = 1; i < 10; i++) assert.equal(many.get(String(i)), 800_000n / 9n);
  const total = [...many.values()].reduce((a, b) => a + b, 0n);
  assert.ok(total <= 1_000_000n && total > 999_990n);
});

test("tree: every share's proof verifies against the root, for 1 to 9 shares; a changed share does not", () => {
  for (let n = 1; n <= 9; n++) {
    const shares = Array.from({ length: n }, (_, i) => ({ week: 1, agentId: String(19800 + i), payee: getAddress(`0x${(i + 1).toString(16).padStart(40, "0")}`), amount: BigInt(i + 1) * 10n ** 18n }));
    const t = tideTree(shares);
    for (const s of shares) {
      assert.ok(tideVerify(t.root, tideLeaf(s), t.proofs.get(s.agentId)!), `${n} shares: agent ${s.agentId}`);
      assert.equal(tideVerify(t.root, tideLeaf({ ...s, amount: s.amount + 1n }), t.proofs.get(s.agentId)!), false);
    }
    if (n === 1) assert.equal(t.root, tideLeaf(shares[0]!));
  }
  assert.throws(() => tideTree([]), /at least one/);
});

// Week 2 (the table announced on 2 Nov 2026; the hire fee and the active days decided on 11 Nov).
const W2 = TIDE_START + 604_800;
const day2 = (n: number, h = 12) => W2 + (n - 1) * 86_400 + h * 3600;
const agent2 = (over: Partial<TideAgentInput>): TideAgentInput => ({ agentId: "2", registeredAt: W2 + 10, fees: [], raeto: [], pad: [], days: zeroDays, ...over });

test("week 2: Ostrapad completing 300, hiring 100, judging 100 a dollar, one $20 cap filled by completing first", () => {
  assert.equal(TIDE_RULES_WEEK_2.week, 2);
  const r = tideScore(
    agent2({
      pad: [
        { time: day2(1), kind: "complete", feeE6: 1_000_000n },
        { time: day2(2), kind: "hire", feeE6: 1_500_000n },
        { time: day2(3), kind: "judge", feeE6: 500_000n },
        { time: W2 - 1, kind: "complete", feeE6: 9_000_000n },
      ],
    }),
    2,
  );
  assert.equal(r.pad.completeE6, "1000000");
  assert.equal(r.pad.points, (1_000_000n * 300n + 1_500_000n * 100n + 500_000n * 100n).toString());
  const capped = tideScore(
    agent2({
      pad: [
        { time: day2(1), kind: "judge", feeE6: 15_000_000n },
        { time: day2(1), kind: "complete", feeE6: 12_000_000n },
        { time: day2(2), kind: "hire", feeE6: 5_000_000n },
      ],
    }),
    2,
  );
  assert.equal(capped.pad.countedCompleteE6, "12000000");
  assert.equal(capped.pad.countedHireE6, "5000000");
  assert.equal(capped.pad.countedJudgeE6, "3000000");
  assert.equal(capped.pad.points, (12_000_000n * 300n + 5_000_000n * 100n + 3_000_000n * 100n).toString());
  // Swap fees keep their own $20 cap beside it.
  const both = tideScore(agent2({ fees: [{ time: day2(1), feeE6: 30_000_000n, pair: "P", side: "buy", volumeE6: 10n ** 12n }], pad: [{ time: day2(1), kind: "complete", feeE6: 30_000_000n }] }), 2);
  assert.equal(both.fee.cappedE6, "20000000");
  assert.equal(both.pad.countedCompleteE6, "20000000");
});

test("week 2: Raeto vaults 3 a dollar fill the $1,000 cap first; Ostrapad fees count toward active days; x1.5 before 4 Nov", () => {
  const days: TideDay[] = Array.from({ length: 7 }, () => ({ raetoE6: 600_000_000n, cashE6: 300_000_000n, borroE6: 0n, idleE6: 500_000_000n }));
  const r = tideScore(agent2({ days }), 2);
  assert.equal(r.balances.countedRaetoVaultE6, "600000000");
  assert.equal(r.balances.countedCashE6, "300000000");
  assert.equal(r.balances.countedIdleE6, "100000000");
  assert.equal(r.balances.points, (600_000_000n * 3n + 300_000_000n * 2n + 100_000_000n).toString());
  const active = tideScore(agent2({ pad: [1, 2, 3].map((d) => ({ time: day2(d), kind: "judge" as const, feeE6: 100_000n })) }), 2);
  assert.deepEqual(active.activeDays, [1, 2, 3]);
  assert.equal(active.multiplierBps, "12000");
  assert.equal(tideScore(agent2({ registeredAt: W2 - 1 }), 2).early, true);
  assert.equal(tideScore(agent2({ registeredAt: W2 }), 2).early, false);
  assert.equal(TIDE_RULES_WEEK_2.earlyBefore, W2);
});

test("week 1 is scored as it was paid: no Ostrapad, no Raeto vault row, x1.5 only before 28 Oct", () => {
  const days: TideDay[] = Array.from({ length: 7 }, () => ({ raetoE6: 600_000_000n, cashE6: 300_000_000n, borroE6: 0n, idleE6: 0n }));
  const r = tideScore(agent({ days, pad: [{ time: day(1), kind: "complete", feeE6: 5_000_000n }] }), 1);
  assert.equal(r.pad.points, "0");
  assert.equal(r.balances.countedRaetoVaultE6, "0");
  assert.equal(r.balances.points, (300_000_000n * 2n).toString());
  assert.equal(TIDE_RULES_WEEK_1.earlyBefore, TIDE_START);
  assert.throws(() => tideScore(agent({}), 1, TIDE_RULES_WEEK_2), /week 1 scored with week 2/);
  assert.throws(() => tideScore(agent({}), 5), /no Tide rules/);
});

test("week 2: a job counts once toward an active day, whichever sides of it the agent's vaults took", () => {
  const job = (d: number, id: string) => [
    { time: day2(d), kind: "complete" as const, feeE6: 25_000n, jobId: id },
    { time: day2(d), kind: "hire" as const, feeE6: 75_000n, jobId: id },
  ];
  const self = tideScore(agent2({ pad: [...job(1, "a"), ...job(2, "b"), ...job(3, "c")] }), 2);
  assert.deepEqual(self.activeDays, []);
  assert.equal(self.pad.points, (3n * (25_000n * 300n + 75_000n * 100n)).toString());
  const two = tideScore(agent2({ pad: [...job(1, "a"), { time: day2(1), kind: "judge", feeE6: 50_000n, jobId: "d" }] }), 2);
  assert.deepEqual(two.activeDays, [1]);
});

// Week 3 (decided on 10 Nov 2026): two vault v5 tasks, 100 points each, x1.2 for 3 active days, nothing else.
const W3 = TIDE_START + 2 * 604_800;
const day3 = (n: number, h = 12) => W3 + (n - 1) * 86_400 + h * 3600;
const agent3 = (over: Partial<TideAgentInput>): TideAgentInput => ({ agentId: "3", registeredAt: TIDE_START - 1, fees: [], raeto: [], pad: [], days: zeroDays, ...over });
const v5 = (over: Partial<TideV5Vault>): TideV5Vault => ({ vault: A, agentSpends: [], keyUsedSinceChange: true, keyInForce: true, perTx: 5_000_000n, daily: 20_000_000n, orderRuns: [], ...over });

test("week 3: the agent key used with limits and an order run, 100 points each; x1.2 from 3 active days; at most 240", () => {
  const both = tideScore(agent3({ v5: [v5({ agentSpends: [day3(1)] }), v5({ vault: B, orderRuns: [day3(2)] })] }), 3);
  assert.ok(both.tasks !== undefined);
  assert.deepEqual(both.tasks.agentKey, { met: true, vaults: [A], points: "100000000" });
  assert.deepEqual(both.tasks.order, { met: true, runs: 1, vaults: [B], points: "100000000" });
  assert.equal(both.basePoints, "200000000");
  assert.deepEqual(both.activeDays, [1, 2]);
  assert.equal(both.multiplierBps, "10000");
  assert.equal(both.early, false, "no x1.5 in week 3");
  const all = tideScore(agent3({ v5: [v5({ agentSpends: [1, 2, 3, 4, 5, 6, 7].map((d) => day3(d)), orderRuns: [day3(7)] })] }), 3);
  assert.deepEqual(all.activeDays, [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(all.multiplierBps, "12000", "7 days is x1.2 too");
  assert.equal(all.points, "240000000");
  // A task counts once, however many vaults or runs.
  const many = tideScore(agent3({ v5: [v5({ agentSpends: [day3(1), day3(1)], orderRuns: [day3(1), day3(2)] }), v5({ vault: B, agentSpends: [day3(3)], orderRuns: [day3(3)] })] }), 3);
  assert.equal(many.basePoints, "200000000");
  assert.equal(many.tasks?.order.runs, 3);
  assert.equal(many.points, "240000000");
});

test("week 3: the agent key counts only in force at the week's end, with a perTx and a daily limit, used after it last changed", () => {
  const key = (over: Partial<TideV5Vault>) => tideScore(agent3({ v5: [v5({ agentSpends: [day3(2)], ...over })] }), 3);
  assert.equal(key({}).basePoints, "100000000");
  assert.equal(key({ keyInForce: false }).basePoints, "0", "revoked or expired by the end");
  assert.equal(key({ perTx: 0n }).basePoints, "0", "no per-transaction limit");
  assert.equal(key({ daily: 0n }).basePoints, "0", "no daily budget");
  assert.equal(key({ keyUsedSinceChange: false }).basePoints, "0", "a key set or revoked after its last use");
  assert.equal(key({ agentSpends: [] }).basePoints, "0", "never used");
  assert.equal(key({ agentSpends: [W3 - 1, W3 + 604_800] }).basePoints, "0", "used only outside the week");
  // An agent spend still makes its day active.
  assert.deepEqual(key({ keyInForce: false, agentSpends: [day3(1), day3(4), day3(6)] }).activeDays, [1, 4, 6]);
});

test("week 3: no earlier row counts; weeks 1 and 2 are scored as before and show no tasks", () => {
  const days: TideDay[] = Array.from({ length: 7 }, () => ({ cashE6: 500_000_000n, borroE6: 0n, idleE6: 500_000_000n }));
  const old = { fees: [{ time: day3(1), feeE6: 5_000_000n, pair: "P", side: "buy" as const, volumeE6: 10n ** 9n }], raeto: [1, 2, 3].map((d) => ({ time: day3(d), usdE6: 1_000_000n })), pad: [{ time: day3(1), kind: "complete" as const, feeE6: 1_000_000n }], days };
  const r = tideScore(agent3(old), 3);
  assert.equal(r.points, "0");
  assert.deepEqual(r.activeDays, [], "fees and credits make no day active");
  assert.equal(r.tasks?.agentKey.met, false);
  assert.equal(TIDE_RULES_WEEK_3.earlyBps, 10_000n);
  // Vault v5 facts change nothing in weeks 1 and 2.
  const w2 = tideScore(agent2({ v5: [v5({ agentSpends: [day2(1), day2(2), day2(3)], orderRuns: [day2(1)] })] }), 2);
  assert.equal(w2.tasks, undefined);
  assert.equal(w2.points, "0");
  assert.deepEqual(w2.activeDays, []);
});

// Week 4 (decided on 18 Nov 2026): at least 5 USDG shielded in the week in all, 100 points; registered through Ostra in
// the week, 100 more with the shield; x1.2 for 3 days with a shield; nothing else.
const W4 = TIDE_START + 3 * 604_800;
const day4 = (n: number, h = 12) => W4 + (n - 1) * 86_400 + h * 3600;
const agent4 = (over: Partial<TideAgentInput>): TideAgentInput => ({ agentId: "4", registeredAt: TIDE_START - 1, fees: [], raeto: [], pad: [], days: zeroDays, ...over });
const sh = (time: number, amountE6: bigint, vault: string = A): TideShield => ({ time, vault, amountE6, tx: "0x01" });

test("week 4: 5 USDG shielded in the week in all, 100 points; registered in the week, 100 more; x1.2 from 3 days; at most 240", () => {
  assert.equal(TIDE_RULES.week, 4);
  const one = tideScore(agent4({ shields: [sh(day4(2), 5_000_000n)] }), 4);
  assert.deepEqual(one.private?.shield, { met: true, totalE6: "5000000", count: 1, vaults: [A], points: "100000000" });
  assert.equal(one.private?.register.met, false, "registered before the week");
  assert.equal(one.points, "100000000");
  assert.deepEqual(one.activeDays, [2]);
  // Small shields from two vaults add up to the minimum.
  const sum = tideScore(agent4({ shields: [sh(day4(1), 2_000_000n), sh(day4(1), 1_000_000n, B), sh(day4(3), 2_000_000n)] }), 4);
  assert.equal(sum.private?.shield.met, true);
  assert.deepEqual(sum.private?.shield.vaults, [A, B]);
  assert.equal(sum.basePoints, "100000000");
  assert.equal(tideScore(agent4({ shields: [sh(day4(1), 4_999_999n)] }), 4).points, "0", "below 5 USDG");
  // Registered through Ostra in the week, with the shield; three shield days: (100 + 100) x 1.2.
  const all = tideScore(agent4({ registeredAt: day4(1, 1), shields: [1, 4, 7].map((d) => sh(day4(d), 2_000_000n)) }), 4);
  assert.equal(all.private?.register.met, true);
  assert.deepEqual(all.activeDays, [1, 4, 7]);
  assert.equal(all.multiplierBps, "12000");
  assert.equal(all.points, "240000000");
});

test("week 4: the registration counts only with the shield and in the week; shields outside the week count nothing", () => {
  const noShield = tideScore(agent4({ registeredAt: day4(2) }), 4);
  assert.equal(noShield.private?.register.met, false);
  assert.equal(noShield.points, "0");
  assert.equal(tideScore(agent4({ registeredAt: W4 + 604_800, shields: [sh(day4(1), 9_000_000n)] }), 4).points, "100000000", "registered after the week");
  const outside = tideScore(agent4({ shields: [sh(W4 - 1, 50_000_000n), sh(W4 + 604_800, 50_000_000n)] }), 4);
  assert.equal(outside.private?.shield.totalE6, "0");
  assert.deepEqual(outside.activeDays, []);
});

test("week 4: no earlier row counts; agent keys and orders make no points or active day; weeks 1 to 3 show no private tasks", () => {
  const days: TideDay[] = Array.from({ length: 7 }, () => ({ cashE6: 500_000_000n, borroE6: 0n, idleE6: 500_000_000n }));
  const r = tideScore(agent4({ fees: [{ time: day4(1), feeE6: 5_000_000n, pair: "P", side: "buy", volumeE6: 10n ** 9n }], days, v5: [v5({ agentSpends: [day4(1), day4(2), day4(3)], orderRuns: [day4(4)] })] }), 4);
  assert.equal(r.points, "0");
  assert.deepEqual(r.activeDays, []);
  assert.equal(r.tasks, undefined);
  assert.equal(TIDE_RULES_WEEK_4.shareCapBps, 2_000n);
  assert.equal(TIDE_RULES_WEEK_4.earlyBps, 10_000n);
  const w3 = tideScore(agent3({ shields: [sh(day3(1), 9_000_000n), sh(day3(2), 9_000_000n), sh(day3(3), 9_000_000n)] }), 3);
  assert.equal(w3.private, undefined);
  assert.equal(w3.points, "0");
  assert.deepEqual(w3.activeDays, []);
});
