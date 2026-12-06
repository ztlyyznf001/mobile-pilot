#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const bundleDir = path.join(repoRoot, "bundle");

const serverEntry = path.join(repoRoot, "packages", "mcp-server", "dist", "index.js");
const appHtmlSrc = path.join(repoRoot, "packages", "mcp-app", "dist", "index.html");
const serverOut = path.join(bundleDir, "server.mjs");
const appHtmlOut = path.join(bundleDir, "workbench.html");

if (!fs.existsSync(serverEntry)) {
  console.error(`Missing compiled MCP server entrypoint: ${serverEntry}`);
  console.error("Run `npm run build` first.");
  process.exit(1);
}

if (!fs.existsSync(appHtmlSrc)) {
  console.error(`Missing compiled MCP App HTML: ${appHtmlSrc}`);
  console.error("Run `npm run build` first.");
  process.exit(1);
}

fs.mkdirSync(bundleDir, { recursive: true });

const esbuildBin = path.join(
  repoRoot,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "esbuild.cmd" : "esbuild",
);

if (!fs.existsSync(esbuildBin)) {
  console.error(`esbuild binary not found at ${esbuildBin}. Run \`npm install\` first.`);
  process.exit(1);
}

const banner = [
  'import { createRequire as __mpCreateRequire } from "node:module";',
  "const require = __mpCreateRequire(import.meta.url);",
].join(" ");

const res = spawnSync(
  esbuildBin,
  [
    serverEntry,
    "--bundle",
    "--platform=node",
    "--format=esm",
    "--target=node20",
    "--minify",
    `--banner:js=${banner}`,
    `--outfile=${serverOut}`,
  ],
  {
    cwd: repoRoot,
    stdio: "inherit",
  },
);

if (res.status !== 0) {
  console.error(`esbuild failed with exit code ${res.status ?? "unknown"}`);
  process.exit(res.status ?? 1);
}

fs.copyFileSync(appHtmlSrc, appHtmlOut);

const serverKb = (fs.statSync(serverOut).size / 1024).toFixed(1);
const htmlKb = (fs.statSync(appHtmlOut).size / 1024).toFixed(1);
console.log(`Bundled Mobile Pilot:`);
console.log(`  - ${path.relative(repoRoot, serverOut)} (${serverKb} KB)`);
console.log(`  - ${path.relative(repoRoot, appHtmlOut)} (${htmlKb} KB)`);
