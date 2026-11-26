// Ostra Bot's tasks (remote-tasks.ts in the remote gateway) end to end on a fork of Robinhood Chain mainnet with Ostra's
// live deployment at version 5, every child in its bubblewrap sandbox, long polling off, the scheduler beating every 2
// s and checking prices every 30 s. A Telegram user connects a vault (the Mini App's initData signed as Telegram signs
// it, the owner's install of the link's agent key), then: a task the owner makes in the Mini App runs when USDG
// arrives (a real transfer on the fork), not for less than its least amount, and its run is the model's turn (Ostra AI
// is off here, so the run reports that it was not asked: the run, its report and its counting are what is checked);
// a proposal made as the chat's model makes it (task_propose, on the bot's own file) never runs until the owner
// approves it in the Mini App, and then only for what arrives after; a task's runs a day hold its next events; a price
// task fires once on its agent's real Ostra Swap quote (OSTRA is below 1 USDG) and not again while it stays below;
// pause, resume, delete and refusals; and the owner's revoke on chain ends the binding and its tasks.
// Needs anvil and bwrap on PATH, and ../../ostra-swap's deployment record (Ostra Swap on mainnet).

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { getAddress, parseAbi, parseUnits, type Address, type Hex, type PrivateKeyAccount } from "viem";
import { checkDeployment, USDG } from "@orle-agent/sdk";
import { liveAtV5, startFork, type Fork } from "@orle-agent/sdk/test/fork";
import { setupMainnet } from "../../relayer/scripts/setup-mainnet.ts";
import { Agent } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { TaskStore, taskTool } from "../src/remote-tasks.ts";
import { telegramHomeId } from "../src/remote-telegram.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const LIVE_DEPLOYMENT = here("../../deployments/robinhood-mainnet.json");
const SWAP_DEPLOYMENT = here("../../../orle-swap/deployments/robinhood-mainnet.json");
const RELAYER = here("../../relayer/src/server.ts");
const KEEPER = here("../../keeper/src/main.ts");
const GATEWAY = here("../src/remote.ts");
const APP = "https://app.example.test";
/** A bot token of the shape BotFather gives (this test's own: no bot of Telegram's has it). */
const BOT_TOKEN = `7000000003:${"C".repeat(17)}${"d".repeat(18)}`;
const erc20 = parseAbi(["function transfer(address to, uint256 amount) returns (bool)"]);

let fork: Fork;
let dir: string;
const children: ChildProcess[] = [];

before(async () => {
  fork = await startFork();
  dir = mkdtempSync(join(tmpdir(), "ostra-remote-tasks-"));
});

after(async () => {
  for (const c of children) c.kill();
  await fork?.stop();
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
});

function readEnv(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line === "") continue;
    const at = line.indexOf("=");
    out[line.slice(0, at)] = line.slice(at + 1);
  }
  return out;
}

async function waitFor(url: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      if ((await fetch(url)).status < 500) return;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error(`${url} did not answer within 60 s`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** A Mini App's initData for user `id`, signed as Telegram signs it (core.telegram.org/bots/webapps). */
function initData(id: number, firstName: string): string {
  const fields: [string, string][] = [
    ["query_id", `AAH${id}`],
    ["user", JSON.stringify({ id, first_name: firstName, username: `${firstName.toLowerCase()}_tg`, language_code: "en" })],
    ["auth_date", String(Math.floor(Date.now() / 1000))],
  ];
  const check = [...fields].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  return new URLSearchParams([...fields, ["hash", createHmac("sha256", secret).update(check).digest("hex")]]).toString();
}

type Task = { id: number; status: string; when: string; runs: number; runsToday: number; lastResult: string | null; lastRunAt: string | null; waitingEvents: number; ended: string | null; spent: string };

test("Ostra Bot's tasks: made in the Mini App or proposed and approved there, run on USDG arriving and on a price, limited, ended with the binding", { timeout: 1_800_000 }, async () => {
  const d = await liveAtV5(fork, LIVE_DEPLOYMENT);
  const record = join(dir, "robinhood-v5.json");
  writeFileSync(record, `${JSON.stringify(d, null, 2)}\n`);
  await checkDeployment(fork.client, d);
  const base = join(dir, "robinhood");
  const port = 30_000 + Math.floor(Math.random() * 20_000);
  const listen = { keeper: `127.0.0.1:${port}`, relayer: `127.0.0.1:${port + 1}`, aggregator: `127.0.0.1:${port + 2}`, rpcProxy: `127.0.0.1:${port + 3}` };
  const gw = `127.0.0.1:${port + 4}`;
  const url = `http://${gw}`;
  const setup = await setupMainnet({ base, deploymentPath: record, deployer: fork.accounts[0] as PrivateKeyAccount, rpcUrl: fork.url, log: () => {}, listen });
  await fork.setBalance(setup.relayerAccount, 10n ** 18n);
  const logs = { keeper: join(dir, "keeper.log"), relayer: join(dir, "relayer.log"), gateway: join(dir, "gateway.log") };
  const root = join(dir, "remote");
  const childLogs = () => {
    try {
      return readdirSync(root)
        .filter((n) => /^t[0-9a-f]{40}$/.test(n))
        .map((n) => `--- child ${n}\n${readFileSync(join(root, n, "mcp.log"), "utf8").slice(-3_000)}`)
        .join("\n");
    } catch {
      return "";
    }
  };
  const tails = () => `${Object.entries(logs).map(([n, f]) => `--- ${n}\n${readFileSync(f, "utf8").slice(-4_000)}`).join("\n")}\n${childLogs()}`;
  const start = (script: string, env: Record<string, string>, logFile: string) => {
    const out = openSync(logFile, "a");
    children.push(spawn(process.execPath, [script], { env: { PATH: process.env.PATH ?? "", ...env }, stdio: ["ignore", out, out] }));
  };
  start(KEEPER, readEnv(join(base, "keeper.env")), logs.keeper);
  await waitFor(`http://${listen.keeper}/v1/health`).catch((err: unknown) => assert.fail(`${String(err)}\n${tails()}`));
  start(RELAYER, { ...readEnv(join(base, "relayer.env")), OSTRA_RELAYER_CLIENT_IP: "socket" }, logs.relayer);
  await waitFor(`http://${listen.relayer}/v1/relayer`).catch((err: unknown) => assert.fail(`${String(err)}\n${tails()}`));
  const services = { OSTRA_DEPLOYMENT: record, OSTRA_RPC_URL: fork.url, OSTRA_LOGS_RPC_URL: fork.url, OSTRA_RELAYER_URL: `http://${listen.relayer}`, OSTRA_KEEPER_URL: "off", OSTRA_AGGREGATOR_URL: "off", OSTRA_ETH_RPC_URL: "off", OSTRA_RAETO_URL: "off", OSTRA_PAD_INDEXER_URL: "off" };

  const ownerHome = join(dir, "owner");
  await mkdir(ownerHome, { recursive: true, mode: 0o700 });
  const owner = await Agent.open(await loadConfig({ OSTRA_HOME: ownerHome, ...services }), () => {});
  const vault = getAddress((await owner.buyer.open()).vault);
  await fork.dealUsdg(vault, parseUnits("40", 6));

  await mkdir(root, { recursive: true, mode: 0o700 });
  const tokenFile = join(dir, "telegram.token");
  writeFileSync(tokenFile, `${BOT_TOKEN}\n`, { mode: 0o600 });
  start(
    GATEWAY,
    {
      ...services,
      OSTRA_SWAP_DEPLOYMENT: SWAP_DEPLOYMENT,
      OSTRA_AI_URL: "off",
      OSTRA_REMOTE_APP_URL: APP,
      OSTRA_REMOTE_ROOT: root,
      OSTRA_REMOTE_LISTEN: gw,
      OSTRA_REMOTE_SANDBOX: "bwrap",
      OSTRA_REMOTE_TELEGRAM_TOKEN_FILE: tokenFile,
      OSTRA_REMOTE_TELEGRAM_QUOTA: "2",
      OSTRA_REMOTE_TELEGRAM_BUDGET: "0.05",
      OSTRA_REMOTE_TELEGRAM_POLL: "off",
      OSTRA_REMOTE_TELEGRAM_TICK_SECONDS: "2",
      OSTRA_REMOTE_TELEGRAM_PRICE_SECONDS: "30",
      OSTRA_PROVER: "off",
    },
    logs.gateway,
  );
  await waitFor(`${url}/health`).catch((err: unknown) => assert.fail(`${String(err)}\n${tails()}`));

  const call = (path: string, body: unknown) => fetch(`${url}${path}`, { method: "POST", headers: { origin: APP, "content-type": "application/json" }, body: JSON.stringify(body) });
  const ok = async <T>(r: Promise<Response>): Promise<T> => {
    const res = await r;
    const out = (await res.json()) as T;
    assert.equal(res.status, 200, `${JSON.stringify(out)}\n${tails()}`);
    return out;
  };
  const err = async (r: Promise<Response>, status: number, code: string) => {
    const res = await r;
    const out = (await res.json()) as { error: string };
    assert.deepEqual([res.status, out.error], [status, code], JSON.stringify(out));
  };
  const aliceId = 279_058_411;
  const alice = initData(aliceId, "Alice");
  const tasks = async () => (await ok<{ tasks: Task[]; enabled: boolean }>(call("/tg/tasks", { initData: alice }))).tasks;
  const task = async (id: number) => (await tasks()).find((t) => t.id === id) as Task;
  /** Waits (up to `ms`) until task `id` is as `want` says. */
  const until = async (id: number, want: (t: Task) => boolean, what: string, ms = 180_000) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const t = await task(id);
      if (t !== undefined && want(t)) return t;
      if (Date.now() > deadline) assert.fail(`task #${id}: ${what} did not happen within ${ms / 1000} s: ${JSON.stringify(t)}\n${tails()}`);
      await new Promise((r) => setTimeout(r, 1_000));
    }
  };
  const sender = fork.accounts[1] as PrivateKeyAccount;
  await fork.dealUsdg(sender.address, parseUnits("100", 6));
  const send = async (amount: string) => {
    const hash = await fork.wallet(sender).writeContract({ address: USDG, abi: erc20, functionName: "transfer", args: [vault, parseUnits(amount, 6)], account: sender, chain: fork.client.chain });
    assert.equal((await fork.client.waitForTransactionReceipt({ hash })).status, "success");
  };

  // Not connected: no tasks, none made.
  assert.deepEqual(await tasks(), []);
  await err(call("/tg/tasks/create", { initData: alice, trigger: { type: "interval", hours: 1 }, instruction: "x" }), 409, "not_connected");

  // Connected as stage A connects.
  const l = await ok<{ link: string }>(call("/tg/link", { initData: alice }));
  const link = new URL(l.link).searchParams.get("tg") as string;
  const key = await ok<{ root: Hex }>(call("/tg/connect/agent-key", { link, vault }));
  assert.equal((await owner.v5.setAgentKey(key.root, 30)).status, "sent");
  await ok(call("/tg/connect/complete", { link }));

  // A task made by the owner: active at once, refused when its input is not.
  await err(call("/tg/tasks/create", { initData: alice, trigger: { type: "funds_in", minAmount: "0.001" }, instruction: "x" }), 400, "invalid_request");
  const made = await ok<{ task: Task }>(call("/tg/tasks/create", { initData: alice, trigger: { type: "funds_in", minAmount: "1" }, instruction: "Report what arrived.", perDay: 2 }));
  assert.deepEqual([made.task.status, made.task.when, made.task.runs], ["active", "when at least 1 USDG arrives in the vault", 0]);
  const funds = made.task.id;

  // A proposal as the chat's model makes it (task_propose, on the bot's own file): it waits for the owner.
  const fileDb = new DatabaseSync(join(root, "telegram.sqlite"));
  const store = new TaskStore(fileDb);
  const binding = { tg_user: String(aliceId), home: telegramHomeId(readFileSync(join(root, "home-id.key")), String(aliceId), vault), vault, budget: "50000" };
  const proposed = taskTool(store, binding, "task_propose", { trigger: { type: "funds_in", minAmount: "2.5" }, instruction: "Report what arrived (approved later)." }, Math.floor(Date.now() / 1000));
  assert.equal(proposed.proposed, true, proposed.text);
  const pending = (await tasks()).find((t) => t.status === "pending") as Task;
  assert.ok(pending !== undefined);

  // USDG arrives: the active task runs (its model's turn: Ostra AI is off here, so it reports it was not asked);
  // the pending one does not.
  await send("3");
  const ran = await until(funds, (t) => t.runs === 1 && t.lastResult !== null, "a run after 3 USDG arrived");
  assert.match(ran.lastResult as string, /Ostra AI was not asked/);
  assert.equal(ran.spent, "0");
  assert.match(readFileSync(logs.gateway, "utf8"), /"event":"telegram_task_run"[^\n]*"events":1/);
  assert.deepEqual([(await task(pending.id)).status, (await task(pending.id)).runs], ["pending", 0]);

  // Less than its least amount: no run.
  await send("0.5");
  await new Promise((r) => setTimeout(r, 8_000));
  assert.deepEqual([(await task(funds)).runs, (await task(funds)).waitingEvents], [1, 0]);

  // The proposal approved in the Mini App: it runs for what arrives after, not for the 3 USDG before.
  await err(call("/tg/tasks/decide", { initData: alice, id: funds, action: "approve" }), 409, "conflict");
  const approved = await ok<{ task: Task }>(call("/tg/tasks/decide", { initData: alice, id: pending.id, action: "approve" }));
  assert.equal(approved.task.status, "active");
  await new Promise((r) => setTimeout(r, 6_000));
  assert.equal((await task(pending.id)).runs, 0, "nothing from before its approval");
  await send("4");
  await until(pending.id, (t) => t.runs === 1 && t.lastResult !== null, "a run of the approved proposal");
  // The first task ran too (2 a day): its second run.
  await until(funds, (t) => t.runs === 2, "the first task's second run");
  // Its limit reached: what arrives next waits.
  await send("5");
  await until(funds, (t) => t.waitingEvents === 1, "an event held by the task's runs a day");
  assert.equal((await task(funds)).runsToday, 2);

  // Pause (its waiting events dropped), resume, delete.
  assert.equal((await ok<{ task: Task }>(call("/tg/tasks/decide", { initData: alice, id: funds, action: "pause" }))).task.status, "paused");
  assert.equal((await task(funds)).waitingEvents, 0);
  assert.equal((await ok<{ task: Task }>(call("/tg/tasks/decide", { initData: alice, id: funds, action: "resume" }))).task.status, "active");
  assert.equal((await ok<{ task: Task }>(call("/tg/tasks/decide", { initData: alice, id: pending.id, action: "delete" }))).task.status, "ended");
  await err(call("/tg/tasks/decide", { initData: alice, id: pending.id, action: "resume" }), 409, "conflict");
  await err(call("/tg/tasks/decide", { initData: alice, id: 999, action: "delete" }), 409, "conflict");
  await err(call("/tg/tasks/decide", { initData: alice, id: funds, action: "run" }), 400, "invalid_request");

  // A price task: its agent quotes 1 USDG into OSTRA (Ostra Swap on the fork); OSTRA is far below 1 USDG, so it fires
  // at its first check, and not again while the price stays below.
  const price = (await ok<{ task: Task }>(call("/tg/tasks/create", { initData: alice, trigger: { type: "price", token: "OSTRA", below: "1" }, instruction: "Report OSTRA's price." }))).task.id;
  await until(price, (t) => t.runs === 1 && t.lastResult !== null, "a run of the price task", 300_000);
  assert.match(readFileSync(logs.gateway, "utf8"), new RegExp(`"event":"telegram_task_run"[^\\n]*"task":${price},"events":1`));
  await new Promise((r) => setTimeout(r, 40_000));
  assert.equal((await task(price)).runs, 1, "a price that stays below does not fire again");
  assert.doesNotMatch(readFileSync(logs.gateway, "utf8"), /telegram_task_price_failed/);

  // The owner revokes the agent key on chain: the binding ends, and its tasks with it.
  assert.equal((await owner.v5.revokeAgentKey()).status, "sent");
  assert.deepEqual(await tasks(), []);
  const ended = fileDb.prepare("SELECT id, status, ended FROM tasks ORDER BY id").all() as { id: number; status: string; ended: string }[];
  assert.ok(ended.every((t) => t.status === "ended"), JSON.stringify(ended));
  assert.ok(ended.filter((t) => t.id === funds || t.id === price).every((t) => /disconnected \(key_replaced\)/.test(t.ended)), JSON.stringify(ended));
  fileDb.close();

  // Nothing in the gateway's logs names the vault or a Telegram user.
  const log = readFileSync(logs.gateway, "utf8");
  assert.equal(log.toLowerCase().includes(vault.slice(2).toLowerCase()), false, "the logs name homes, never vaults");
  assert.equal(log.includes(String(aliceId)), false, "nor Telegram users");
});
