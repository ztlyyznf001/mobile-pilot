import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ensureDir } from "./core/env.js";
import { LogHub } from "./core/log-hub.js";
import { AndroidDriver } from "./drivers/android/android-driver.js";
import { AndroidUiDriver } from "./drivers/android/android-ui.js";
import { DeviceRegistry } from "./drivers/device-registry.js";
import { IosDriver } from "./drivers/ios/ios-driver.js";
import { IosSidecarClient } from "./drivers/ios/sidecar-client.js";
import { WdaManager } from "./drivers/ios/wda-manager.js";
import { CrashInspector } from "./services/crash-inspector.js";
import { SandboxInspector } from "./services/sandbox-inspector.js";
import { SomAnnotator } from "./services/som-annotator.js";
import { UiAutomationService } from "./services/ui-automation.js";
import { registerPhase2Tools } from "./tools/register-phase2-tools.js";
import { registerPhase1Tools } from "./tools/register-tools.js";

function parseDataDir(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg.startsWith("--data-dir=")) {
      return arg.slice("--data-dir=".length);
    }
    if (arg === "--data-dir" && argv[i + 1]) {
      return argv[i + 1]!;
    }
  }
  return (
    process.env.MOBILE_PILOT_DATA_DIR ||
    path.join(os.homedir(), ".mobile-pilot", "data")
  );
}

function resolveRepoRoot(): string {
  if (process.env.MOBILE_PILOT_REPO_ROOT) {
    return process.env.MOBILE_PILOT_REPO_ROOT;
  }
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(__dirname, "..", "..", "..");
}

async function main(): Promise<void> {
  const dataDir = ensureDir(parseDataDir(process.argv.slice(2)));
  const repoRoot = resolveRepoRoot();

  const sidecar = new IosSidecarClient(repoRoot);
  const wda = new WdaManager(dataDir);
  const iosDriver = new IosDriver(sidecar);
  const androidDriver = new AndroidDriver();
  const androidUi = new AndroidUiDriver();
  const registry = new DeviceRegistry(iosDriver, androidDriver);
  const logHub = new LogHub(sidecar);
  const som = new SomAnnotator(dataDir);
  const ui = new UiAutomationService(registry, wda, androidUi, som, dataDir);
  const crashInspector = new CrashInspector(sidecar, logHub, dataDir);
  const sandboxInspector = new SandboxInspector(dataDir);

  const server = new McpServer({
    name: "mobile-pilot",
    version: "0.2.0",
  });

  registerPhase1Tools(server, {
    registry,
    logHub,
    sidecar,
    wda,
    dataDir,
  });

  registerPhase2Tools(server, {
    registry,
    wda,
    androidUi,
    ui,
    crashInspector,
    sandboxInspector,
  });

  const cleanup = async (): Promise<void> => {
    await logHub.dispose().catch(() => {});
    wda.dispose();
    sidecar.dispose();
  };

  process.on("SIGINT", () => {
    void cleanup().finally(() => process.exit(0));
  });
  process.on("SIGTERM", () => {
    void cleanup().finally(() => process.exit(0));
  });
  process.on("exit", () => {
    wda.dispose();
    sidecar.dispose();
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("[mobile-pilot-mcp] Fatal startup error:", err);
  process.exit(1);
});
