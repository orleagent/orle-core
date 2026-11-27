// Configuration of the relayer server, read from the environment once at
// start-up.
//
//   ORLE_RPC_URL            RPC endpoint of Robinhood Chain (chain 4663); never
//                            printed, it may carry an API key
//   ORLE_DEPLOYMENT         path of the deployment record (sdk deployOstra):
//                            the token the relayer is paid in, the vault
//                            factory, the pool, x402BatchSettlement
//   ORLE_KEEPER_URL         base URL of the Ostra keeper
//   ORLE_RELAYER_VAULT      the relayer's Ostra vault: the receiverAuthorizer
//                            of its channels (a seller vault whose crank is the
//                            keeper crank of the merchant key in
//                            ORLE_RELAYER_SECRETS)
//   ORLE_RELAYER_SECRETS    directory (0700) of that merchant key, the
//                            facilitator key and the relayer key (keys.ts)
//   ORLE_RELAYER_DATA       directory (0700) of the channel records, the
//                            relayer ledger, the signature escrow and the
//                            passkey backups
//   ORLE_RELAYER_LISTEN     host:port of this server, e.g. 127.0.0.1:4300
//   ORLE_RELAYER_CLIENT_IP  "socket" (default: the connection's address) or
//                            "cf-connecting-ip" (behind Cloudflare and a local proxy only)
//   ORLE_SWAP_DEPLOYMENT    optional: path of the Ostra Swap deployment record
//                            (ostra-swap script/Deploy.s.sol): {chainId, router,
//                            stake, privatePool?}. With it the relayer relays
//                            the router's escrow orders and, with privatePool,
//                            private spends for their fee, and sells those fees
//                            for ETH (private.ts, sweep.ts)
//
// On Solana the relayer also read ORLE_CLUSTER, ORLE_MINT and ORLE_KORA_URL:
// the chain is checked by its id, the token comes from the deployment, and
// the relayer signs and sends its own transactions (send.ts).

import { readFileSync } from "node:fs";
import { getAddress, isAddress, type Address } from "viem";
import { parseDeployment, type Deployment } from "@orle-agent/sdk";

/** The Ostra Swap contracts the relayer serves (ORLE_SWAP_DEPLOYMENT). */
export type SwapContracts = { chainId: number; router: Address; stake: Address; privatePool: Address | null };

export type RelayerConfig = {
  rpcUrl: string;
  deployment: Deployment;
  keeperUrl: string;
  vault: Address;
  secretsDir: string;
  dataDir: string;
  listen: { host: string; port: number };
  clientIp: "socket" | "cf-connecting-ip";
  swap: SwapContracts | null;
};

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value === "") throw new Error(`missing environment variable ${name}`);
  return value;
}

function evmAddress(text: string, name: string): Address {
  if (!isAddress(text, { strict: false })) throw new Error(`${name} is not an address`);
  return getAddress(text);
}

function httpUrl(text: string, name: string): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`${name} is not a URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`${name} must be an http or https URL`);
  return text;
}

export function parseListen(text: string): { host: string; port: number } {
  const at = text.lastIndexOf(":");
  const portText = text.slice(at + 1);
  if (at <= 0 || !/^[0-9]+$/.test(portText)) throw new Error("ORLE_RELAYER_LISTEN must be host:port");
  const port = Number(portText);
  if (port < 1 || port > 65_535) throw new Error("ORLE_RELAYER_LISTEN port must be 1..65535");
  return { host: text.slice(0, at), port };
}

function readDeployment(path: string): Deployment {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`ORLE_DEPLOYMENT ${path} could not be read: ${(err as Error).message}`);
  }
  return parseDeployment(json);
}

/** Reads an Ostra Swap deployment record; throws with the reason. */
export function parseSwapContracts(json: unknown, chainId: number): SwapContracts {
  const r = json as { chainId?: unknown; router?: unknown; stake?: unknown; privatePool?: unknown } | null;
  if (r === null || typeof r !== "object") throw new Error("ORLE_SWAP_DEPLOYMENT must be a JSON object");
  if (r.chainId !== chainId) throw new Error(`ORLE_SWAP_DEPLOYMENT is for chain ${String(r.chainId)}, not ${chainId}`);
  const addr = (v: unknown, name: string) => {
    if (typeof v !== "string") throw new Error(`ORLE_SWAP_DEPLOYMENT has no ${name}`);
    return evmAddress(v, `ORLE_SWAP_DEPLOYMENT ${name}`);
  };
  return { chainId, router: addr(r.router, "router"), stake: addr(r.stake, "stake"), privatePool: r.privatePool === undefined || r.privatePool === null ? null : addr(r.privatePool, "privatePool") };
}

function readSwapContracts(path: string | undefined, chainId: number): SwapContracts | null {
  if (path === undefined || path === "") return null;
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`ORLE_SWAP_DEPLOYMENT ${path} could not be read: ${(err as Error).message}`);
  }
  return parseSwapContracts(json, chainId);
}

export function loadRelayerConfig(env: NodeJS.ProcessEnv = process.env): RelayerConfig {
  const clientIp = env.ORLE_RELAYER_CLIENT_IP === undefined || env.ORLE_RELAYER_CLIENT_IP === "" ? "socket" : env.ORLE_RELAYER_CLIENT_IP;
  if (clientIp !== "socket" && clientIp !== "cf-connecting-ip") throw new Error("ORLE_RELAYER_CLIENT_IP must be socket or cf-connecting-ip");
  const deployment = readDeployment(required(env, "ORLE_DEPLOYMENT"));
  return {
    rpcUrl: httpUrl(required(env, "ORLE_RPC_URL"), "ORLE_RPC_URL"),
    deployment,
    keeperUrl: httpUrl(required(env, "ORLE_KEEPER_URL"), "ORLE_KEEPER_URL"),
    vault: evmAddress(required(env, "ORLE_RELAYER_VAULT"), "ORLE_RELAYER_VAULT"),
    secretsDir: required(env, "ORLE_RELAYER_SECRETS"),
    dataDir: required(env, "ORLE_RELAYER_DATA"),
    listen: parseListen(required(env, "ORLE_RELAYER_LISTEN")),
    clientIp,
    swap: readSwapContracts(env.ORLE_SWAP_DEPLOYMENT, deployment.chainId),
  };
}
