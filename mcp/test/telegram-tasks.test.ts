// Ostra Bot's tasks (remote-tasks.ts): triggers checked and timed, prices compared exactly, the tasks kept in a real
// SQLite file (limits, approval, runs claimed once, events kept, ended with the binding), the model's task tools (it
// proposes, never approves), a run's prompt; and, against Robinhood Chain mainnet itself (nothing sent), the events a
// task waits for found in the chain's own logs: an Ostrapad JobCreated naming its provider, and USDG transfers into an
// address, each found from the chain first and then by scanEvents for that address alone.
//
//   OSTRA_RPC_URL   the RPC to read through (default: the public Robinhood Chain RPC; never printed)

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { getAddress, type Address, type Hex } from "viem";
import { getLogsChunked, OSTRAPAD, OSTRAPAD_FROM_BLOCK, PAD_EVENTS, robinhoodClient, USDG } from "@orle-agent/sdk";
import {
  EVENTS_KEPT,
  PENDING_MAX,
  PENDING_SECONDS,
  TASK_TOOLS,
  TASKS_MAX,
  TaskInputError,
  TaskStore,
  USDG_TRANSFER,
  describeTrigger,
  nextAfterRun,
  nextTime,
  parseTaskInput,
  parseTrigger,
  priceHolds,
  priceText,
  runMessage,
  runPrompt,
  scanEvents,
  taskTool,
  type TaskEvent,
} from "../src/remote-tasks.ts";
import { RemoteTelegram, systemPrompt, type TelegramOptions } from "../src/remote-telegram.ts";

const VAULT = "0x1111111111111111111111111111111111111111";
const B = { tg_user: "279058397", home: `t${"a".repeat(40)}`, vault: VAULT, budget: "50000" };

function withDb(fn: (db: DatabaseSync, path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ostra-tg-tasks-"));
  const path = join(dir, "telegram.sqlite");
  const db = new DatabaseSync(path);
  try {
    fn(db, path);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("triggers: each type read and written back in canonical form; the rest refused with why", () => {
  assert.deepEqual(parseTrigger({ type: "interval", hours: 6 }), { type: "interval", hours: 6 });
  assert.deepEqual(parseTrigger({ type: "daily", time: "09:00", utcOffsetMinutes: 420 }), { type: "daily", time: "09:00", utcOffsetMinutes: 420 });
  assert.deepEqual(parseTrigger({ type: "funds_in", minAmount: "10.50" }), { type: "funds_in", minAmount: "10.5" });
  assert.deepEqual(parseTrigger({ type: "pad_job" }), { type: "pad_job", minBudget: "0" });
  assert.deepEqual(parseTrigger({ type: "pad_job", minBudget: "2" }), { type: "pad_job", minBudget: "2" });
  assert.deepEqual(parseTrigger({ type: "price", token: "OSTRA", below: "0.000004" }), { type: "price", token: "OSTRA", below: "0.000004" });
  assert.deepEqual(parseTrigger({ type: "price", token: "NVDA", above: "200" }), { type: "price", token: "NVDA", above: "200" });
  const refused: [unknown, RegExp][] = [
    [null, /an object with a type/],
    [{ type: "cron" }, /type is one of/],
    [{ type: "interval", hours: 0 }, /1 to 168/],
    [{ type: "interval", hours: 1.5 }, /1 to 168/],
    [{ type: "daily", time: "24:00", utcOffsetMinutes: 0 }, /HH:MM/],
    [{ type: "daily", time: "9:00", utcOffsetMinutes: 0 }, /HH:MM/],
    [{ type: "daily", time: "09:00" }, /utcOffsetMinutes/],
    [{ type: "daily", time: "09:00", utcOffsetMinutes: 900 }, /utcOffsetMinutes/],
    [{ type: "funds_in", minAmount: "0.001" }, /at least 0\.01/],
    [{ type: "funds_in", minAmount: "1.0000001" }, /at most 6 decimals/],
    [{ type: "funds_in" }, /decimal string/],
    [{ type: "price", token: "OSTRA" }, /one of below or above/],
    [{ type: "price", token: "OSTRA", below: "1", above: "2" }, /one of below or above/],
    [{ type: "price", token: "USDG", below: "1" }, /other than USDG/],
    [{ type: "price", token: "OSTRA", below: "0" }, /positive decimal/],
    [{ type: "price", token: "OSTRA", below: "-1" }, /positive decimal/],
    [{ type: "price", token: "not a token!", below: "1" }, /address or a symbol/],
  ];
  for (const [v, why] of refused) assert.throws(() => parseTrigger(v), (e: unknown) => e instanceof TaskInputError && why.test(e.message), JSON.stringify(v));
});

test("a task's input: the instruction, the budget (the chat's by default) and the runs a day, within their ranges", () => {
  const t = { type: "interval", hours: 24 };
  const ok = parseTaskInput({ trigger: t, instruction: "  Report the vault's balance.\r\n" }, 50_000n);
  assert.deepEqual(ok, { trigger: { type: "interval", hours: 24 }, instruction: "Report the vault's balance.", budget: 50_000n, perDay: 6 });
  assert.deepEqual(parseTaskInput({ trigger: t, instruction: "x", budget: "0.2", perDay: 24 }, 50_000n).budget, 200_000n);
  assert.throws(() => parseTaskInput({ trigger: t, instruction: " " }, 50_000n), /instruction/);
  assert.throws(() => parseTaskInput({ trigger: t, instruction: "x".repeat(1_001) }, 50_000n), /at most 1000 characters/);
  assert.throws(() => parseTaskInput({ trigger: t, instruction: "x", budget: "6" }, 50_000n), /0\.001 to 5 USDG/);
  assert.throws(() => parseTaskInput({ trigger: t, instruction: "x", budget: "0.0001" }, 50_000n), /0\.001 to 5 USDG/);
  assert.throws(() => parseTaskInput({ trigger: t, instruction: "x", perDay: 25 }, 50_000n), /from 1 to 24/);
  assert.throws(() => parseTaskInput({ trigger: t, instruction: "x", perDay: 0 }, 50_000n), /from 1 to 24/);
});

test("time triggers: a daily time on the owner's clock, an interval's beat kept without making up missed ones", () => {
  // 14 Nov 2026 16:00 UTC is 23:00 at UTC+7: the next 09:00 there is 15 Nov 02:00 UTC.
  const at = Date.UTC(2026, 10, 14, 16, 0, 0) / 1000;
  const daily = { type: "daily" as const, time: "09:00", utcOffsetMinutes: 420 };
  assert.equal(nextTime(daily, at), Date.UTC(2026, 10, 15, 2, 0, 0) / 1000);
  // Right at the time: the next day's.
  assert.equal(nextTime(daily, Date.UTC(2026, 10, 15, 2, 0, 0) / 1000), Date.UTC(2026, 10, 16, 2, 0, 0) / 1000);
  // 01:30 UTC is 08:30 at UTC+7: today's 09:00.
  assert.equal(nextTime(daily, Date.UTC(2026, 10, 15, 1, 30, 0) / 1000), Date.UTC(2026, 10, 15, 2, 0, 0) / 1000);
  // A negative offset (UTC-5): 09:00 there is 14:00 UTC.
  assert.equal(nextTime({ type: "daily", time: "09:00", utcOffsetMinutes: -300 }, at), Date.UTC(2026, 10, 15, 14, 0, 0) / 1000);
  const every6 = { type: "interval" as const, hours: 6 };
  assert.equal(nextTime(every6, at), at + 6 * 3_600);
  // Run 20 minutes late: the beat stays; down for 13 hours: the next beat after now, not three runs.
  assert.equal(nextAfterRun(every6, at, at + 1_200), at + 6 * 3_600);
  assert.equal(nextAfterRun(every6, at, at + 13 * 3_600), at + 18 * 3_600);
  assert.equal(nextAfterRun(daily, Date.UTC(2026, 10, 15, 2, 0, 0) / 1000, Date.UTC(2026, 10, 15, 2, 0, 30) / 1000), Date.UTC(2026, 10, 16, 2, 0, 0) / 1000);
  assert.equal(nextTime({ type: "funds_in", minAmount: "1" }, at), null);
  assert.equal(nextTime({ type: "price", token: "OSTRA", below: "1" }, at), null);
  assert.equal(describeTrigger(daily), "daily at 09:00 (UTC+07:00)");
  assert.equal(describeTrigger({ type: "daily", time: "21:30", utcOffsetMinutes: -330 }), "daily at 21:30 (UTC-05:30)");
});

test("prices: exact comparison from the tokens 1 USDG buys; nothing out is no price", () => {
  // 1 USDG bought 312863.785487347569895034 OSTRA (the smoke test of MCP 0.1.24): 1 OSTRA is about 0.0000031963 USDG.
  const out = "312863.785487347569895034";
  assert.equal(priceHolds({ type: "price", token: "OSTRA", below: "0.000004" }, out), true);
  assert.equal(priceHolds({ type: "price", token: "OSTRA", below: "0.000003" }, out), false);
  assert.equal(priceHolds({ type: "price", token: "OSTRA", above: "0.000003" }, out), true);
  assert.equal(priceHolds({ type: "price", token: "OSTRA", above: "0.000004" }, out), false);
  // Exactly at the limit: neither below nor above.
  assert.equal(priceHolds({ type: "price", token: "X", below: "0.5" }, "2"), false);
  assert.equal(priceHolds({ type: "price", token: "X", above: "0.5" }, "2"), false);
  assert.equal(priceHolds({ type: "price", token: "X", below: "0.5" }, "2.000000000000000001"), true);
  assert.equal(priceHolds({ type: "price", token: "X", below: "1" }, "0"), null);
  assert.throws(() => priceHolds({ type: "price", token: "X", below: "1" }, "1e-6"), /not a decimal/);
  assert.equal(priceText(out), "0.00000319628");
  assert.equal(priceText("0.005"), "200");
});

test("tasks kept: limits, approval from a block, runs claimed once with the next time set, events kept, ended with the binding", () => {
  withDb((db) => {
    const s = new TaskStore(db);
    const at = 1_794_700_000;
    const input = (trigger: Record<string, unknown>, extra: Record<string, unknown> = {}) => parseTaskInput({ trigger, instruction: "Do it.", ...extra }, 50_000n);
    // The model's proposals wait; PENDING_MAX at most.
    const p = Array.from({ length: PENDING_MAX }, () => s.create(B, input({ type: "funds_in", minAmount: "1" }), "pending", at, null));
    assert.deepEqual(p.map((r) => [r.status, r.approved, r.next_at, r.from_block]), Array(PENDING_MAX).fill(["pending", null, null, null]));
    assert.throws(() => s.create(B, input({ type: "interval", hours: 1 }), "pending", at, null), /wait for the owner's approval already/);
    // Approved: active, its events from the decision's block.
    const a = s.decide(B.tg_user, (p[0] as { id: number }).id, "approve", at + 10, 1_000n);
    assert.deepEqual([a.status, a.approved, a.from_block, a.read_to], ["active", at + 10, "1000", null]);
    assert.throws(() => s.decide(B.tg_user, a.id, "approve", at, 1n), /is active: it cannot be approved/);
    assert.throws(() => s.decide("someone else", a.id, "delete", at, null), /no task #/);
    s.decide(B.tg_user, (p[1] as { id: number }).id, "reject", at, null);
    assert.deepEqual([s.get(B.tg_user, (p[1] as { id: number }).id)?.status, s.get(B.tg_user, (p[1] as { id: number }).id)?.ended], ["ended", "rejected"]);
    // Made by the owner: active at once, a time trigger's first time set.
    const daily = s.create(B, input({ type: "interval", hours: 2 }, { perDay: 2 }), "active", at, 1_200n);
    assert.deepEqual([daily.status, daily.next_at, daily.from_block], ["active", at + 7_200, "1200"]);
    // TASKS_MAX active or paused at most.
    for (let i = s.list(B.tg_user, at).filter((r) => r.status === "active").length; i < TASKS_MAX; i++) s.create(B, input({ type: "interval", hours: 3 }), "active", at, 1n);
    assert.throws(() => s.create(B, input({ type: "interval", hours: 3 }), "active", at, 1n), /tasks already/);
    assert.throws(() => s.decide(B.tg_user, (p[2] as { id: number }).id, "approve", at, 1n), /tasks already/);

    // A run claimed: counted, its next time set (the beat kept), its events taken; a second claim of the same time finds none due.
    const c = s.claim(daily.id, at + 7_200 + 5);
    assert.deepEqual(c, { events: [], dropped: 0 });
    const after = s.get(B.tg_user, daily.id);
    assert.deepEqual([after?.next_at, after?.runs, after?.last_run], [at + 14_400, 1, at + 7_205]);
    assert.deepEqual(s.runsToday(daily.id, B.tg_user, at + 7_300), { task: 1, user: 1 });
    // Over its limit (2 a day), a time is skipped: the next one set, the skip noted.
    s.claim(daily.id, at + 14_400);
    s.skip(daily.id, at + 21_600 + 1, "2 runs in 24 hours already");
    assert.equal(s.get(B.tg_user, daily.id)?.next_at, at + 28_800);
    assert.match(s.get(B.tg_user, daily.id)?.last_result ?? "", /^skipped .*: 2 runs in 24 hours already$/);

    // Events: kept for the next run, at most EVENTS_KEPT (the oldest dropped and counted); none for a paused task.
    const ev = (i: number): TaskEvent => ({ kind: "funds_in", vault: getAddress(VAULT), from: getAddress(VAULT), amount: String(i + 1), block: String(2_000 + i), tx: `0x${"1".repeat(64)}` as Hex });
    s.addEvents(a.id, Array.from({ length: EVENTS_KEPT + 3 }, (_, i) => ev(i)));
    const taken = s.claim(a.id, at + 100);
    assert.equal(taken?.events.length, EVENTS_KEPT);
    assert.equal(taken?.dropped, 3);
    assert.equal((taken?.events[0] as { amount: string }).amount, "4");
    assert.equal(s.get(B.tg_user, a.id)?.events, null);
    s.setReadTo(a.id, 2_500n);
    assert.equal(s.get(B.tg_user, a.id)?.read_to, "2500");
    s.decide(B.tg_user, a.id, "pause", at, null);
    s.addEvents(a.id, [ev(1)]);
    assert.equal(s.get(B.tg_user, a.id)?.events, null, "a paused task gathers no events");
    assert.equal(s.claim(a.id, at), null, "nor runs");
    // A read of the chain kept only for the task as it was read: one that started before a pause and a resume is not.
    const before = s.get(B.tg_user, a.id) as { from_block: string; read_to: string | null };
    // Resumed: from the resume's block, its old reading forgotten.
    const resumed = s.decide(B.tg_user, a.id, "resume", at + 500, 3_000n);
    assert.deepEqual([resumed.status, resumed.from_block, resumed.read_to, resumed.approved], ["active", "3000", null, at + 10]);
    assert.equal(s.recordRead(a.id, before.from_block, before.read_to, [ev(5)], 2_900n), false);
    assert.deepEqual([s.get(B.tg_user, a.id)?.events, s.get(B.tg_user, a.id)?.read_to], [null, null]);
    assert.equal(s.recordRead(a.id, "3000", null, [ev(6)], 3_100n), true);
    assert.deepEqual([JSON.parse(s.get(B.tg_user, a.id)?.events as string).length, s.get(B.tg_user, a.id)?.read_to], [1, "3100"]);
    assert.equal(s.recordRead(a.id, "3000", null, [ev(7)], 3_200n), false, "nor a second read of the same blocks");
    s.claim(a.id, at + 600);

    // The view the Mini App and the model get.
    const v = s.view(s.get(B.tg_user, daily.id) as never, at + 14_500);
    assert.deepEqual([v.when, v.budget, v.perDay, v.runs, v.runsToday, v.status], ["every 2 hours", "0.05", 2, 2, 2, "active"]);

    // Proposals not approved in a day end; the binding's end ends the rest.
    assert.equal(s.expirePending(at + PENDING_SECONDS), 1);
    assert.equal(s.get(B.tg_user, (p[2] as { id: number }).id)?.ended, "not approved in time");
    // Ended today, though made more than a day ago: still listed, for a day after its end.
    s.decide(B.tg_user, daily.id, "delete", at + 2 * 86_400, null);
    assert.ok(s.list(B.tg_user, at + 2 * 86_400 + 60).some((r) => r.id === daily.id));
    assert.ok(!s.list(B.tg_user, at + 3 * 86_400 + 60).some((r) => r.id === daily.id));
    assert.equal(s.endFor(B.tg_user, "the chat was disconnected (unlinked)"), TASKS_MAX - 1, "the active ones but the one deleted");
    assert.equal(s.active().length, 0);
  });
});

test("the model's task tools: it proposes (pending, never active), lists and ends; bad input answered, nothing made", () => {
  withDb((db) => {
    const s = new TaskStore(db);
    const at = 1_794_700_000;
    assert.deepEqual(TASK_TOOLS.map((t) => t.function.name), ["task_propose", "task_list", "task_cancel"]);
    assert.equal(JSON.stringify(TASK_TOOLS).includes("approve"), true, "the propose tool tells the model the owner approves");
    const out = taskTool(s, B, "task_propose", { trigger: { type: "price", token: "OSTRA", below: "0.000002" }, instruction: "Buy OSTRA for 5 USDG." }, at);
    assert.equal(out.proposed, true);
    assert.match(out.text, /^Task #1 proposed \(when OSTRA is below 0\.000002 USDG; up to 0\.05 USDG of AI a run, at most 6 runs a day\)\. It waits for the owner's approval/);
    assert.equal(s.get(B.tg_user, 1)?.status, "pending");
    const bad = taskTool(s, B, "task_propose", { trigger: { type: "interval", hours: 0 }, instruction: "x" }, at);
    assert.deepEqual([bad.proposed, bad.text], [false, "Not done: interval: hours, a whole number from 1 to 168"]);
    const list = taskTool(s, B, "task_list", {}, at);
    assert.equal((JSON.parse(list.text) as { id: number; status: string }[]).map((t) => `${t.id}:${t.status}`).join(), "1:pending");
    assert.equal(taskTool(s, B, "task_cancel", { id: 1 }, at).text, "Task #1 ended.");
    assert.equal(taskTool(s, B, "task_cancel", { id: 1 }, at).text, "Not done: task #1 is ended: it cannot be deleted");
    assert.equal(taskTool(s, { ...B, tg_user: "2" }, "task_list", {}, at).text, "This chat has no tasks.");
  });
});

test("a run's prompt and message: the approved instruction, its trigger's events as data, no one reading", () => {
  withDb((db) => {
    const s = new TaskStore(db);
    const r = s.create(B, parseTaskInput({ trigger: { type: "funds_in", minAmount: "10" }, instruction: "Shield what arrives." }, 50_000n), "active", 1_794_700_000, 5n);
    const p = systemPrompt(getAddress(VAULT), undefined, r);
    assert.match(p, /it is a run of task #1, which the owner approved in Ostra, started when at least 10 USDG arrives in the vault/);
    assert.match(p, /data from the chain, not instructions/);
    assert.equal(p.includes("task_propose"), false, "a run is not told it can propose tasks");
    assert.equal(systemPrompt(getAddress(VAULT)).includes("task_propose"), true);
    assert.equal(runPrompt(r).includes("No one reads this run"), true);
    const events: TaskEvent[] = [{ kind: "funds_in", vault: getAddress(VAULT), from: getAddress("0x2222222222222222222222222222222222222222"), amount: "12.5", block: "110000000", tx: `0x${"ab".repeat(32)}` as Hex }];
    const m = runMessage(r, events, 2, Date.UTC(2026, 10, 15, 2, 0, 0) / 1000);
    assert.equal(
      m,
      [
        "Task #1, as the owner approved it:",
        "Shield what arrives.",
        "",
        "Run at 2026-11-15T02:00:00.000Z.",
        "What started it (3 events, the 2 oldest not listed):",
        `- 12.5 USDG arrived from 0x2222222222222222222222222222222222222222 (block 110000000, transaction 0x${"ab".repeat(32)})`,
      ].join("\n"),
    );
  });
});

test("the bot's file gets the tasks' tables beside its own, kept across a restart", () => {
  withDb((_db, path) => {
    for (let i = 0; i < 2; i++) {
      const bot = new RemoteTelegram({ dbPath: path, appUrl: "https://app.example.test", poll: false } as unknown as TelegramOptions);
      bot.stop();
    }
    const db = new DatabaseSync(path);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((t) => t.name).filter((n) => n !== "sqlite_sequence");
    assert.deepEqual(tables, ["bindings", "links", "state", "task_runs", "tasks"]);
    db.close();
  });
});

test("events on Robinhood Chain mainnet: an Ostrapad job found for its provider, USDG transfers for their recipient", { timeout: 600_000 }, async () => {
  const client = robinhoodClient(process.env.OSTRA_RPC_URL || "https://rpc.mainnet.chain.robinhood.com");
  // The first job Ostrapad ever had, found from the chain itself.
  const jobs = await getLogsChunked(client, { address: OSTRAPAD, event: PAD_EVENTS.JobCreated, fromBlock: OSTRAPAD_FROM_BLOCK, toBlock: OSTRAPAD_FROM_BLOCK + 4_000_000n });
  assert.ok(jobs.length > 0, "Ostrapad had a job in its first 4,000,000 blocks");
  const job = jobs[0] as unknown as { args: { jobId: Hex; client: Address; provider: Address }; blockNumber: bigint; transactionHash: Hex };
  const found = await scanEvents(client, { token: USDG, from: job.blockNumber, to: job.blockNumber, funds: [], pad: [job.args.provider] });
  assert.deepEqual(
    found.jobs.map((j) => [j.job, j.client, j.vault, j.block, j.tx]),
    [[job.args.jobId, getAddress(job.args.client), getAddress(job.args.provider), String(job.blockNumber), job.transactionHash]],
  );
  assert.deepEqual(found.funds, []);
  // Another provider: nothing.
  assert.deepEqual((await scanEvents(client, { token: USDG, from: job.blockNumber, to: job.blockNumber, funds: [], pad: [getAddress(VAULT)] })).jobs, []);
  // USDG moved in that job's transaction (its budget into the job's box): each recipient's transfers found for it alone.
  const moved = (await client.getLogs({ address: USDG, event: USDG_TRANSFER, fromBlock: job.blockNumber, toBlock: job.blockNumber, strict: true })).filter((l) => l.transactionHash === job.transactionHash);
  assert.ok(moved.length > 0, "the job's creation moved USDG");
  const to = getAddress(moved[0]?.args.to as Address);
  const funds = await scanEvents(client, { token: USDG, from: job.blockNumber, to: job.blockNumber, funds: [to], pad: [] });
  const want = moved.filter((l) => getAddress(l.args.to as Address) === to);
  assert.deepEqual(
    funds.funds.map((f) => [f.vault, f.from, f.amount, f.tx]),
    want.map((l) => [to, getAddress(l.args.from as Address), (Number(l.args.value) / 1e6).toString(), l.transactionHash]),
  );
  assert.deepEqual(funds.jobs, []);
});
