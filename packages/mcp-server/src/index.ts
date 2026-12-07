import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ensureDir } from "./core/env.js";
import { LogHub } from "./core/log-hub.js";
import { AndroidDriver } from "./drivers/android/android-driver.js";
import { AndroidUiDriver } from "./drivers/android/android-ui.js";
import { AndroidWebViewDriver } from "./drivers/android/android-webview.js";
import { DeviceRegistry } from "./drivers/device-registry.js";
import { IosDriver } from "./drivers/ios/ios-driver.js";
import { IosSidecarClient } from "./drivers/ios/sidecar-client.js";
import { WdaManager } from "./drivers/ios/wda-manager.js";
import { CrashInspector } from "./services/crash-inspector.js";
import { DeviceEnvService } from "./services/device-env.js";
import { FlowRunner } from "./services/flow-runner.js";
import { LiveScreenService } from "./services/live-screen.js";
import { NetMockProxyService } from "./services/net-mock-proxy.js";
import { SandboxInspector } from "./services/sandbox-inspector.js";
import { SomAnnotator } from "./services/som-annotator.js";
import { TestFixtureService } from "./services/test-fixture.js";
import { UiAutomationService } from "./services/ui-automation.js";
import { WebViewService } from "./services/webview-service.js";
import { registerP0TestingTools } from "./tools/register-p0-testing-tools.js";
import { registerP1Tools } from "./tools/register-p1-tools.js";
import { registerPhase2Tools } from "./tools/register-phase2-tools.js";
import { registerPhase3Tools } from "./tools/register-phase3-tools.js";
import { registerPhase1Tools } from "./tools/register-tools.js";
import { registerWorkbenchApp } from "./tools/register-workbench.js";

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

function resolvePluginRoot(): string {
  if (process.env.MOBILE_PILOT_PLUGIN_ROOT) {
    return process.env.MOBILE_PILOT_PLUGIN_ROOT;
  }
  if (process.env.MOBILE_PILOT_REPO_ROOT) {
    return process.env.MOBILE_PILOT_REPO_ROOT;
  }
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  if (path.basename(__dirname) === "bundle") {
    return path.resolve(__dirname, "..");
  }
  return path.resolve(__dirname, "..", "..", "..");
}

async function main(): Promise<void> {
  const dataDir = ensureDir(parseDataDir(process.argv.slice(2)));
  const pluginRoot = resolvePluginRoot();

  const sidecar = new IosSidecarClient(pluginRoot, dataDir);
  const wda = new WdaManager(dataDir, sidecar.sidecarRoot);
  const iosDriver = new IosDriver(sidecar);
  const androidDriver = new AndroidDriver();
  const androidUi = new AndroidUiDriver();
  const registry = new DeviceRegistry(iosDriver, androidDriver);
  const logHub = new LogHub(sidecar);
  const som = new SomAnnotator(dataDir);
  som.prewarm();
  const liveScreen = new LiveScreenService(wda, sidecar, som, dataDir);
  const ui = new UiAutomationService(registry, wda, androidUi, som, dataDir, logHub, liveScreen);
  const crashInspector = new CrashInspector(sidecar, logHub, dataDir);
  const sandboxInspector = new SandboxInspector(dataDir);
  const androidWebView = new AndroidWebViewDriver(logHub);
  const webView = new WebViewService(androidWebView, sidecar);
  const flowRunner = new FlowRunner(registry, ui, logHub, dataDir);
  const fixtureService = new TestFixtureService(registry, androidUi, ui, logHub);
  const deviceEnv = new DeviceEnvService(registry, sidecar, wda);
  const netProxy = new NetMockProxyService();

  const server = new McpServer({
    name: "mobile-pilot",
    version: "0.7.0",
  });

  registerPhase1Tools(server, {
    registry,
    logHub,
    sidecar,
    wda,
    som,
    liveScreen,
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

  registerPhase3Tools(server, {
    registry,
    webView,
  });

  registerP0TestingTools(server, {
    registry,
    ui,
    logHub,
    crashInspector,
    flowRunner,
    fixtureService,
    dataDir,
  });

  registerP1Tools(server, {
    registry,
    deviceEnv,
    netProxy,
    liveScreen,
  });

  registerWorkbenchApp(server, {
    repoRoot: pluginRoot,
    dataDir,
    registry,
    logHub,
    ui,
    som,
    crashInspector,
    sandboxInspector,
    webView,
    deviceEnv,
    liveScreen,
    wda,
  });

  const cleanup = async (): Promise<void> => {
    liveScreen.dispose();
    await netProxy.stop().catch(() => {});
    androidWebView.dispose();
    await logHub.dispose().catch(() => {});
    som.dispose();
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
    liveScreen.dispose();
    androidWebView.dispose();
    som.dispose();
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
