// Runtime configuration for Orle Agent.

import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAddress, isAddress, type Address } from "viem";
import { parseDeployment } from "@orle-agent/sdk";
import { parseSwapDeployment, type SwapDeployment } from "@orle-agent/swap";
import { X402_NETWORK, type Config } from "@orle-agent/core";
import { checkPrivate } from "./disk.ts";
import { packaged, type ProverHashes } from "./packaged.ts";
import { AGENT_ID } from "./signer-protocol.ts";
import type { SignerConfig } from "./signer-client.ts";

/** ostra-prove as a native binary, or its WebAssembly build: a directory with ostra_prove.js and ostra_prove_bg.wasm. */
export type ProverConfig = { kind: "native"; path: string } | { kind: "wasm"; dir: string; sha256: ProverHashes | null };

/** The WebAssembly prover's files in a directory. */
export const PROVER_WASM_FILES = ["ostra_prove.js", "ostra_prove_bg.wasm"] as const;

/**
 * The prover ORLE_PROVER chooses (see the file comment). A WebAssembly build whose files are missing is none, except
 * the npm package's own: a package without it is broken, and the server does not start.
 */
async function proverConfig(env: NodeJS.ProcessEnv): Promise<ProverConfig | null> {
  const v = env.ORLE_PROVER;
  if (v === "off") return null;
  if (v !== undefined && v !== "") return { kind: "native", path: v };
  let dir: string;
  let sha256: ProverHashes | null = null;
  if (env.ORLE_PROVER_WASM !== undefined && env.ORLE_PROVER_WASM !== "") dir = env.ORLE_PROVER_WASM;
  else if (packaged !== null) {
    dir = join(dirname(fileURLToPath(import.meta.url)), "prover");
    sha256 = packaged.prover;
  } else dir = fileURLToPath(new URL("../../../orle-swap/privacy/wasm/pkg/", import.meta.url));
  try {
    for (const f of PROVER_WASM_FILES) await access(join(dir, f));
  } catch {
    if (sha256 !== null) throw new Error(`the package's prover is missing from ${dir}: reinstall @orle-agent/mcp`);
    return null;
  }
  return { kind: "wasm", dir, sha256 };
}

export type McpConfig = Config & {
  tideAppUrl?: string;
  home: string;
  /** Ethereum mainnet's RPC for USDe's price, or null (ORLE_ETH_RPC_URL=off). */
  ethRpcUrl: string | null;
  /** Raeto's API, or null (ORLE_RAETO_URL=off). */
  raetoUrl: string | null;
  /** The Pad index URL, or null when disabled. */
  padIndexerUrl: string | null;
  /** Where private Pad job attachments are stored. Defaults to ~/orle-pad-files. */
  padFilesDir: string;
  /** The RPC private pool jobs read past state through (ORLE_HISTORY_RPC_URL). */
  historyRpcUrl: string;
  /** Ostra Swap's contracts, or null (its tools then refuse to run). */
  swap: SwapDeployment | null;
  /** The RPC Ostra Swap searches events through. */
  logsRpcUrl: string;
  /** Private spends sent by the local fee payer without a relayer (ORLE_PRIVATE_LOCAL_SPENDS=yes). */
  privateLocalSpends: boolean;
  /** The private notes' prover, or null (the private tools then refuse to spend). */
  prover: ProverConfig | null;
  /** How long a swap is waited for before its call answers "pending" (ORLE_SWAP_ANSWER_MS), in ms. */
  swapAnswerMs: number;
  /** The vault this server is the agent of (ORLE_AGENT_OF), or null: it owns its own vault. */
  agentOf: Address | null;
  /** The one folder local files may be read from (ORLE_FILES_ONLY_IN), or null: any path. */
  filesOnlyIn: string | null;
  /** ORLE_HOSTED=yes: run by the remote gateway, on a host the user never reaches (its seed is not exported from here). */
  hosted: boolean;
  /** ORLE_PAY_PRIVATE_HOSTS=yes, not hosted: the pay tool may reach hosts that are not public. */
  payPrivateHosts: boolean;
  /** Ostra Cloud: this agent's signer (ORLE_SIGNER_*), which holds its seed; null: the seed is in ORLE_HOME. */
  signer: SignerConfig | null;
  /** Ostra Cloud: the egress the pay tool's requests go through (ORLE_PAY_PROXY), or null: straight to the host. */
  payProxy: string | null;
};

/** ORLE_SWAP_ANSWER_MS's default: within the 60 s many MCP clients wait for a call. */
export const DEFAULT_SWAP_ANSWER_MS = 40_000;

function swapAnswerMs(env: NodeJS.ProcessEnv): number {
  const v = env.ORLE_SWAP_ANSWER_MS;
  if (v === undefined || v === "") return DEFAULT_SWAP_ANSWER_MS;
  if (!/^[1-9][0-9]{0,5}$/.test(v) || Number(v) > 600_000) throw new Error("ORLE_SWAP_ANSWER_MS is a whole number of milliseconds from 1 to 600000");
  return Number(v);
}

function agentOf(env: NodeJS.ProcessEnv): Address | null {
  const v = env.ORLE_AGENT_OF;
  if (v === undefined || v === "") return null;
  if (!isAddress(v, { strict: false })) throw new Error("ORLE_AGENT_OF is the address of the version 5 vault this server is the agent of");
  return getAddress(v);
}

function signerConfig(env: NodeJS.ProcessEnv): SignerConfig | null {
  const v = (name: string) => (env[name] !== undefined && env[name] !== "" ? (env[name] as string) : null);
  const socket = v("ORLE_SIGNER_SOCKET");
  const agent = v("ORLE_SIGNER_AGENT");
  const tokenFile = v("ORLE_SIGNER_TOKEN_FILE");
  if (socket === null && agent === null && tokenFile === null) return null;
  if (socket === null || agent === null || tokenFile === null) throw new Error("set ORLE_SIGNER_SOCKET, ORLE_SIGNER_AGENT and ORLE_SIGNER_TOKEN_FILE together, or none of them");
  if (!AGENT_ID.test(agent)) throw new Error("ORLE_SIGNER_AGENT is an agent id: lower case letters, digits and dashes (at most 63)");
  if (env.ORLE_AGENT_OF === undefined || env.ORLE_AGENT_OF === "" || env.ORLE_HOSTED !== "yes") throw new Error("ORLE_SIGNER_* is for a hosted agent: set it with ORLE_AGENT_OF and ORLE_HOSTED=yes");
  return { socket, agent, tokenFile };
}

function payProxy(env: NodeJS.ProcessEnv): string | null {
  const v = env.ORLE_PAY_PROXY;
  if (v === undefined || v === "") return null;
  if (env.ORLE_HOSTED !== "yes") throw new Error("ORLE_PAY_PROXY is for a hosted agent (Ostra Cloud's egress): set it with ORLE_HOSTED=yes");
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    throw new Error("ORLE_PAY_PROXY is http://host:port");
  }
  if (url.protocol !== "http:" || url.port === "" || url.username !== "" || url.password !== "" || (url.pathname !== "/" && url.pathname !== "") || url.search !== "") throw new Error("ORLE_PAY_PROXY is http://host:port");
  return `http://${url.host}`;
}

function serviceUrl(env: NodeJS.ProcessEnv, name: string, fallback: string | null): string | null {
  const value = env[name];
  if (value === undefined || value === "") return fallback;
  if (value === "off") return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} is not a URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`${name} must be an http(s) URL`);
  return value.replace(/\/+$/, "");
}

export async function loadConfig(env: NodeJS.ProcessEnv = process.env): Promise<McpConfig> {
  const home = env.ORLE_HOME !== undefined && env.ORLE_HOME !== "" ? env.ORLE_HOME : join(homedir(), ".orle-agent");
  const deploymentPath = env.ORLE_DEPLOYMENT;
  if (!deploymentPath) throw new Error("set ORLE_DEPLOYMENT to your Orle Core deployment record");
  const deployment = parseDeployment(JSON.parse(await readFile(deploymentPath, "utf8")));
  let rpcUrl = env.ORLE_RPC_URL !== undefined && env.ORLE_RPC_URL !== "" ? env.ORLE_RPC_URL : null;
  const rpcFile = env.ORLE_RPC_URL_FILE;
  if (rpcFile !== undefined && rpcFile !== "") {
    if (rpcUrl !== null) throw new Error("set ORLE_RPC_URL or ORLE_RPC_URL_FILE, not both");
    await checkPrivate(rpcFile);
    rpcUrl = (await readFile(rpcFile, "utf8")).trim();
  }
  if (!rpcUrl) throw new Error("set ORLE_RPC_URL or ORLE_RPC_URL_FILE to your deployment's RPC endpoint");
  let swap: SwapDeployment | null = null;
  const swapPath = env.ORLE_SWAP_DEPLOYMENT;
  if (swapPath !== undefined && swapPath !== "") swap = parseSwapDeployment(JSON.parse(await readFile(swapPath, "utf8")));
  if (swap !== null && swap.chainId !== deployment.chainId) throw new Error(`Ostra Swap's deployment is of chain ${swap.chainId}, not ${deployment.chainId}`);
  const logsRpcUrl = env.ORLE_LOGS_RPC_URL || rpcUrl;
  const prover = await proverConfig(env);
  const ethRpcUrl = serviceUrl(env, "ORLE_ETH_RPC_URL", null);
  const raetoUrl = serviceUrl(env, "ORLE_RAETO_URL", null);
  const padIndexerUrl = serviceUrl(env, "ORLE_PAD_INDEXER_URL", null);
  return {
    home,
    ...(env.ORLE_TIDE_URL ? { tideAppUrl: env.ORLE_TIDE_URL } : {}),
    ethRpcUrl,
    raetoUrl,
    padIndexerUrl,
    padFilesDir: env.ORLE_PAD_FILES || join(homedir(), "orle-pad-files"),
    historyRpcUrl: env.ORLE_HISTORY_RPC_URL || rpcUrl,
    swap,
    logsRpcUrl,
    privateLocalSpends: env.ORLE_PRIVATE_LOCAL_SPENDS === "yes",
    swapAnswerMs: swapAnswerMs(env),
    agentOf: agentOf(env),
    filesOnlyIn: env.ORLE_FILES_ONLY_IN !== undefined && env.ORLE_FILES_ONLY_IN !== "" ? env.ORLE_FILES_ONLY_IN : null,
    hosted: env.ORLE_HOSTED === "yes",
    payPrivateHosts: env.ORLE_PAY_PRIVATE_HOSTS === "yes" && env.ORLE_HOSTED !== "yes",
    signer: signerConfig(env),
    payProxy: payProxy(env),
    prover,
    chainId: deployment.chainId,
    rpcUrl,
    deployment,
    x402Network: X402_NETWORK,
    keeperUrl: serviceUrl(env, "ORLE_KEEPER_URL", null),
    relayerUrl: serviceUrl(env, "ORLE_RELAYER_URL", null),
    aggregatorUrl: serviceUrl(env, "ORLE_AGGREGATOR_URL", null),
    aiUrl: serviceUrl(env, "ORLE_AI_URL", null),
  };
}
