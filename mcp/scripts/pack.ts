// Package the Orle Agent MCP server without deployment addresses or service endpoints.
import { createHash } from "node:crypto";
import { access, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import type { Packaged } from "../src/packaged.ts";

const here = (p: string) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const OUT = here("release");
const BUNDLE = "dist/orle-mcp.js";
const WORKSPACE = ["@orle-agent/core", "@orle-agent/sdk", "@orle-agent/swap"];

type Manifest = { name: string; version: string; mcpName?: string; description?: string; dependencies?: Record<string, string> };
const manifest = async (p: string) => JSON.parse(await readFile(here(p), "utf8")) as Manifest;

const mcp = await manifest("package.json");
if (mcp.description === undefined || mcp.description === "") throw new Error("package.json has no description");
// The Official MCP Registry checks the published package.json names the server (server.json's name).
if (mcp.mcpName === undefined || !/^io\.github\.paidbeam\/[a-z0-9-]+$/.test(mcp.mcpName)) throw new Error("package.json has no mcpName in the io.github.paidbeam namespace");
// server.json (published to the Official MCP Registry by mcp-publisher) names this package at this version.
type ServerJson = { name?: string; version?: string; packages?: { registryType?: string; identifier?: string; version?: string }[] };
const server = JSON.parse(await readFile(here("server.json"), "utf8")) as ServerJson;
const npmEntry = server.packages?.length === 1 ? server.packages[0] : undefined;
if (server.name !== mcp.mcpName || server.version !== mcp.version || npmEntry?.registryType !== "npm" || npmEntry.identifier !== mcp.name || npmEntry.version !== mcp.version) {
  throw new Error(`server.json does not name ${mcp.name}@${mcp.version} as ${mcp.mcpName}`);
}
// The third-party dependencies of the MCP server, the core, the SDK and Ostra Swap's SDK, one version each.
const dependencies: Record<string, string> = {};
for (const m of [mcp, await manifest("../core/package.json"), await manifest("../sdk/package.json"), await manifest("../../orle-swap/sdk/package.json")]) {
  for (const [name, version] of Object.entries(m.dependencies ?? {})) {
    if (WORKSPACE.includes(name)) continue;
    if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version)) throw new Error(`${m.name}: ${name} is not pinned (${version})`);
    if (dependencies[name] !== undefined && dependencies[name] !== version) throw new Error(`${name}: ${dependencies[name]} and ${version}`);
    dependencies[name] = version;
  }
}
const sorted = Object.fromEntries(Object.entries(dependencies).sort(([a], [b]) => a.localeCompare(b)));

const PROVER_DIR = here("../../orle-swap/privacy/wasm/pkg");
const PROVER_FILES = ["ostra_prove.js", "ostra_prove_bg.wasm"];
for (const f of PROVER_FILES) {
  await access(`${PROVER_DIR}/${f}`).catch(() => {
    throw new Error(`${PROVER_DIR}/${f} is missing: build the prover first (ostra-swap privacy/wasm/build.sh)`);
  });
}
const sha256Of = async (f: string) => `0x${createHash("sha256").update(await readFile(`${PROVER_DIR}/${f}`)).digest("hex")}`;
const prover = { wasm: await sha256Of("ostra_prove_bg.wasm"), glue: await sha256Of("ostra_prove.js") };
const packaged: Packaged = { version: mcp.version, prover };

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
const result = await build({
  entryPoints: [here("src/bin.ts")],
  outfile: `${OUT}/${BUNDLE}`,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: Object.keys(sorted),
  define: { OSTRA_PACKAGED: JSON.stringify(packaged) },
  legalComments: "none",
  logLevel: "warning",
  metafile: true,
});

const code = await readFile(`${OUT}/${BUNDLE}`, "utf8");
if (!code.startsWith("#!/usr/bin/env node\n")) throw new Error("the bundle does not start with its shebang");
// What the bundle still imports, from esbuild's metafile: Node's own modules and the dependencies only.
const outputs = Object.values(result.metafile.outputs);
const output = outputs[0];
if (outputs.length !== 1 || output === undefined) throw new Error(`esbuild wrote ${outputs.length} files`);
for (const { path: spec, external } of output.imports) {
  if (spec.startsWith("node:")) continue;
  if (external !== true) throw new Error(`the bundle imports ${spec}, which is not external`);
  const pkg = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : (spec.split("/")[0] as string);
  if (sorted[pkg] === undefined) throw new Error(`the bundle imports ${spec}, which is not a dependency`);
}
// esbuild puts the define in a module of its own (define_OSTRA_PACKAGED_default); the bare name must be gone.
if (/(^|[^\w:])OSTRA_PACKAGED([^\w>]|$)/m.test(code)) throw new Error("OSTRA_PACKAGED was not replaced in the bundle");
if (!code.includes("packaged = typeof define_OSTRA_PACKAGED_default")) throw new Error("the bundle does not carry the packaged settings");

await writeFile(
  `${OUT}/package.json`,
  `${JSON.stringify(
    {
      name: mcp.name,
      version: mcp.version,
      mcpName: mcp.mcpName,
      // The description is package.json's: one text for the workspace and npm.
      description: mcp.description,
      keywords: ["mcp", "model-context-protocol", "ai-agent", "robinhood-chain", "post-quantum", "privacy", "wots", "usdg", "x402", "launchpad"],
      homepage: "https://github.com/paidbeam/orle-core",
      repository: { type: "git", url: "git+https://github.com/paidbeam/orle-core.git", directory: "mcp" },
      bugs: { url: "https://github.com/paidbeam/orle-core/issues" },
      license: "MIT",
      author: "Orle Agent contributors",
      type: "module",
      engines: { node: ">=22" },
      bin: { "orle-mcp": BUNDLE },
      files: ["dist"],
      dependencies: sorted,
    },
    null,
    2,
  )}\n`,
);
await mkdir(`${OUT}/dist/prover`, { recursive: true });
for (const f of PROVER_FILES) await copyFile(`${PROVER_DIR}/${f}`, `${OUT}/dist/prover/${f}`);
await copyFile(here("README.md"), `${OUT}/README.md`);
await copyFile(here("../LICENSE"), `${OUT}/LICENSE`);
process.stdout.write(`${OUT}: ${mcp.name}@${mcp.version}, ${Math.round(code.length / 1024)} KB, prover ${prover.wasm} (glue ${prover.glue}), dependencies ${Object.entries(sorted).map(([n, v]) => `${n}@${v}`).join(" ")}\n`);
