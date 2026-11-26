// The version 5 fix release on a mainnet fork, as it runs on mainnet: upgrade-vault.ts prepare on the live (version 5)
// record deploys a new OstraVaultModuleV5 and implementation; upgrade-owner.ts deploy-next deploys the new
// OstraUpgradeOwner; the current owner schedules the vault beacon's upgrade, which runs after 72 hours and finalize
// records; then both beacons' transferOwnership to the new owner, which run 72 hours later and deploy-next records. The
// live beacons are first handed to a test key on the fork (their owner is impersonated), which deploys the "current" owner.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { encodeFunctionData, getAddress, type Address } from "viem";
import { ostraUpgradeOwnerAbi, ostraVaultAbi, ostraVaultModuleV5Abi, upgradeableBeaconAbi } from "../src/abi.ts";
import { VAULT_AGENT_ACTIONS } from "../src/constants.ts";
import { checkDeployment } from "../src/deploy.ts";
import { parseDeployment } from "../src/deployment.ts";
import { handBeaconsTo, startFork, vaultBeaconAtRecord, type Fork } from "./fork.ts";

const ownerScript = fileURLToPath(new URL("../scripts/upgrade-owner.ts", import.meta.url));
const vaultScript = fileURLToPath(new URL("../scripts/upgrade-vault.ts", import.meta.url));
const live = parseDeployment(JSON.parse(readFileSync(fileURLToPath(new URL("../../deployments/robinhood-mainnet.json", import.meta.url)), "utf8")));
/** anvil's development account 3 (a public test key, used on the fork only). */
const DEV_KEY_3 = "0x7c852118294e51e653712a81e05800f5f2b2a8ae56a8a0b82e3d9e0a6c0ce58b";
const PASSPHRASE = "a long test passphrase";

let fork: Fork;
let dir: string;

before(async () => {
  fork = await startFork();
  dir = mkdtempSync(join(tmpdir(), "ostra-upgrade-fix-"));
});

after(async () => {
  await fork.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("a version 5 fix: new module V5 and implementation, then the beacons move to a new owner", async () => {
  assert.ok(live.vaultModuleV5 !== undefined, "the live record runs version 5");
  const payer = fork.accounts[3]?.address;
  if (payer === undefined) throw new Error("no fork account 3");
  await vaultBeaconAtRecord(fork, live);
  await handBeaconsTo(fork, [live.vaultBeacon, live.poolBeacon], payer);
  await fork.setBalance(payer, 10n ** 18n);

  const key = join(dir, "deployer.key");
  const rpcFile = join(dir, "rpc.url");
  const record = join(dir, "deployment.json");
  writeFileSync(record, `${JSON.stringify({ ...live, beaconOwner: payer }, null, 2)}\n`, { mode: 0o644 });
  writeFileSync(key, `${DEV_KEY_3}\n`, { mode: 0o600 });
  writeFileSync(rpcFile, `${fork.url}\n`, { mode: 0o600 });
  const env = { OSTRA_DEPLOYER_KEY_FILE: key, OSTRA_RPC_URL_FILE: rpcFile, OSTRA_DEPLOYMENT: record, OSTRA_OWNER_SEED_FILE: join(dir, "owner-seed.json"), OSTRA_OWNER_STATE: join(dir, "owner-state"), OSTRA_LOGS_RPC_URL: fork.url };
  const run = (script: string, args: string[], input = `${PASSPHRASE}\n`, extra: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, [script, ...args], { env: { PATH: process.env.PATH ?? "", ...env, ...extra }, input, encoding: "utf8", timeout: 600_000 });
    assert.ok(!r.stdout.includes(fork.url) && !r.stderr.includes(fork.url), "the RPC URL is never printed");
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
    return r.stdout;
  };
  const owner = (beacon: Address) => fork.client.readContract({ address: beacon, abi: upgradeableBeaconAbi, functionName: "owner" }).then((a) => getAddress(a as Address));
  const implementation = () => fork.client.readContract({ address: live.vaultBeacon, abi: upgradeableBeaconAbi, functionName: "implementation" }).then((a) => getAddress(a as Address));

  // The current owner (on mainnet: the live OstraUpgradeOwner).
  run(ownerScript, ["init"], `${PASSPHRASE}\n${PASSPHRASE}\n`);
  run(ownerScript, ["deploy"]);
  const current = parseDeployment(JSON.parse(readFileSync(record, "utf8"))).beaconOwner;
  assert.equal(await owner(live.vaultBeacon), current);

  // prepare on a version 5 record: a new module V5 and implementation, checked.
  const prepared = run(vaultScript, ["prepare"], "");
  assert.match(prepared, /VAULT_V5_PREPARED/);
  const p = JSON.parse(readFileSync(`${record}.vault-v5.json`, "utf8")) as { moduleV5: { address: Address }; implementation: { address: Address } };
  assert.notEqual(getAddress(p.implementation.address), live.vaultImplementation);
  assert.notEqual(getAddress(p.moduleV5.address), getAddress(live.vaultModuleV5!));

  // deploy-next: the new owner, keyed by the same seed; the beacons are not its yet.
  const next1 = run(ownerScript, ["deploy-next"]);
  const ready = next1.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as { event: string; owner?: Address }).find((e) => e.event === "next_owner_ready");
  assert.ok(ready?.owner !== undefined, next1);
  const nextOwner = getAddress(ready.owner);
  assert.notEqual(nextOwner, current);
  assert.equal(await fork.client.readContract({ address: nextOwner, abi: ostraUpgradeOwnerAbi, functionName: "nonce" }), 0n);
  assert.equal(run(ownerScript, ["deploy-next"]).includes('"event":"deployed"'), false, "a second run deploys nothing");

  // The current owner schedules the upgrade; after 72 hours it runs and finalize records the new contracts.
  run(ownerScript, ["schedule-upgrade", live.vaultBeacon, p.implementation.address]);
  await fork.increaseTime(72 * 3600);
  run(ownerScript, ["execute", "0"], "");
  assert.equal(await implementation(), getAddress(p.implementation.address));
  assert.match(run(vaultScript, ["finalize"], ""), /VAULT_V5_RECORDED/);

  // Then both beacons' transfer to the new owner, scheduled only once the upgrade has run; after 72 hours they run and
  // deploy-next records the new owner.
  const transfer = encodeFunctionData({ abi: upgradeableBeaconAbi, functionName: "transferOwnership", args: [nextOwner] });
  run(ownerScript, ["schedule", live.vaultBeacon, transfer], `${PASSPHRASE}\n`, { OSTRA_ALLOW_BEACON_OWNERSHIP: "1" });
  run(ownerScript, ["schedule", live.poolBeacon, transfer]);
  await fork.increaseTime(72 * 3600);
  for (const id of ["1", "2"]) run(ownerScript, ["execute", id], "");
  assert.equal(await owner(live.vaultBeacon), nextOwner);
  assert.equal(await owner(live.poolBeacon), nextOwner);
  assert.match(run(ownerScript, ["deploy-next"]), /"event":"written"/);
  const d = parseDeployment(JSON.parse(readFileSync(record, "utf8")));
  assert.equal(d.beaconOwner, nextOwner);
  assert.equal(d.vaultImplementation, getAddress(p.implementation.address));
  assert.equal(getAddress(d.vaultModuleV5!), getAddress(p.moduleV5.address));
  await checkDeployment(fork.client, d);
  assert.equal(await fork.client.readContract({ address: d.vaultModuleV5!, abi: ostraVaultModuleV5Abi, functionName: "AGENT_ACTIONS" }), VAULT_AGENT_ACTIONS);
  assert.equal(await fork.client.readContract({ address: d.vaultImplementation, abi: ostraVaultAbi, functionName: "VERSION" }), 5);

  // The new owner signs with its own keychain: a call scheduled on it waits 72 hours like any other.
  const back = encodeFunctionData({ abi: upgradeableBeaconAbi, functionName: "upgradeTo", args: [live.poolImplementation] });
  assert.match(run(ownerScript, ["schedule", live.poolBeacon, back]), /"event":"scheduled","id":"0"/);
  assert.equal(await fork.client.readContract({ address: nextOwner, abi: ostraUpgradeOwnerAbi, functionName: "nonce" }), 1n);
});
