import fs from "node:fs";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { LogLevelSchema } from "@mobile-pilot/shared";
import { z } from "zod";
import { ensureDir } from "../core/env.js";
import { evaluateGuardrail } from "../core/guardrails.js";
import type { LogHub } from "../core/log-hub.js";
import { detectMobileProject } from "../core/project-detector.js";
import type { DeviceRegistry } from "../drivers/device-registry.js";
import type { WdaManager } from "../drivers/ios/wda-manager.js";
import type { CrashInspector } from "../services/crash-inspector.js";
import type { DeviceEnvService } from "../services/device-env.js";
import type { LiveScreenService } from "../services/live-screen.js";
import type { SandboxInspector } from "../services/sandbox-inspector.js";
import type { SomAnnotator } from "../services/som-annotator.js";
import type { UiAutomationService } from "../services/ui-automation.js";
import type { WebViewService } from "../services/webview-service.js";

export const WORKBENCH_RESOURCE_URI = "ui://mobile-pilot/workbench.html";

export interface WorkbenchPrefs {
  selectedDeviceId?: string;
  workspaceRoot?: string;
  bundleId?: string;
  activeTab?: "screen" | "logs" | "webview" | "sandbox";
  savedDeeplinks?: string[];
}

export interface WorkbenchContext {
  repoRoot: string;
  dataDir: string;
  registry: DeviceRegistry;
  logHub: LogHub;
  ui: UiAutomationService;
  som: SomAnnotator;
  crashInspector: CrashInspector;
  sandboxInspector: SandboxInspector;
  webView: WebViewService;
  deviceEnv?: DeviceEnvService;
  liveScreen: LiveScreenService;
  wda?: WdaManager;
}

const APP_ONLY_META = {
  ui: { visibility: ["app"] },
};

const WORKBENCH_ENTRYPOINT_META = {
  ui: { resourceUri: WORKBENCH_RESOURCE_URI },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "Mobile Pilot" },
      { type: "global", title: "Mobile Pilot" },
    ],
  },
};

function loadPrefs(prefsFile: string): WorkbenchPrefs {
  try {
    if (fs.existsSync(prefsFile)) {
      return JSON.parse(fs.readFileSync(prefsFile, "utf8")) as WorkbenchPrefs;
    }
  } catch {
    // ignore corrupt prefs
  }
  return {
    activeTab: "screen",
    savedDeeplinks: ["https://example.com"],
  };
}

function savePrefs(prefsFile: string, patch: Partial<WorkbenchPrefs>): WorkbenchPrefs {
  const next = { ...loadPrefs(prefsFile), ...patch };
  ensureDir(path.dirname(prefsFile));
  fs.writeFileSync(prefsFile, JSON.stringify(next, null, 2), "utf8");
  return next;
}

function readWorkbenchHtml(repoRoot: string): string {
  const envHtml = process.env.MOBILE_PILOT_APP_HTML;
  const candidates = [
    envHtml,
    path.join(repoRoot, "bundle", "workbench.html"),
    path.join(repoRoot, "packages", "mcp-app", "dist", "index.html"),
  ].filter((p): p is string => Boolean(p));

  for (const file of candidates) {
    if (fs.existsSync(file)) {
      return fs.readFileSync(file, "utf8");
    }
  }

  return `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Mobile Pilot Workbench</title></head>
  <body style="font-family:system-ui,sans-serif;padding:24px;">
    <h2>Mobile Pilot Workbench bundle not built</h2>
    <p>Run <code>npm run build &amp;&amp; npm run bundle</code> to generate <code>bundle/workbench.html</code>.</p>
  </body>
</html>`;
}

function appJsonResult(data: Record<string, unknown>, summaryText?: string) {
  return {
    content: [{ type: "text" as const, text: summaryText ?? JSON.stringify(data) }],
    structuredContent: data,
  };
}

export function registerWorkbenchApp(server: McpServer, ctx: WorkbenchContext): void {
  const prefsFile = path.join(ctx.dataDir, "workbench-prefs.json");

  // 1. Register ui:// self-contained HTML resource (with localhost MJPEG/SSE CSP allowlist for 30 FPS native video)
  server.registerResource(
    "mobile-pilot-workbench",
    WORKBENCH_RESOURCE_URI,
    {
      title: "Mobile Pilot Device Workbench",
      description: "Interactive iOS & Android real-device debugging cockpit for Antigravity.",
      mimeType: "text/html;profile=mcp-app",
      _meta: { ui: { prefersBorder: false } },
    },
    async () => {
      const httpInfo = await ctx.liveScreen.ensureHttpServer();
      const uiMeta = httpInfo
        ? {
            prefersBorder: false,
            csp: {
              resourceDomains: [httpInfo.origin],
              connectDomains: [httpInfo.origin],
            },
          }
        : { prefersBorder: false };

      return {
        contents: [
          {
            uri: WORKBENCH_RESOURCE_URI,
            mimeType: "text/html;profile=mcp-app",
            text: readWorkbenchHtml(ctx.repoRoot),
            _meta: { ui: uiMeta },
          },
        ],
      };
    },
  );

  // 2. Entrypoint tool (model + side pane "+" + global sidebar; must work with empty {})
  server.registerTool(
    "open_workbench",
    {
      title: "Mobile Pilot",
      description:
        "Open or update the Mobile Pilot interactive side-pane device workbench (live screen & element picker, filtered logs & crash frames, WebView inspector, and sandbox/SQLite explorer).",
      inputSchema: {
        deviceId: z.string().optional().describe("Optional device ID to focus."),
        workspaceRoot: z.string().optional().describe("Optional project workspace root."),
        bundleId: z.string().optional().describe("Optional target bundleId/applicationId."),
        tab: z.enum(["screen", "logs", "webview", "sandbox"]).optional().describe("Initial active workbench tab."),
      },
      _meta: WORKBENCH_ENTRYPOINT_META,
    },
    async (args) => {
      const devices = await ctx.registry.listDevices();
      const patch: Partial<WorkbenchPrefs> = {};
      if (args.deviceId) patch.selectedDeviceId = args.deviceId;
      if (args.workspaceRoot) patch.workspaceRoot = args.workspaceRoot;
      if (args.bundleId) patch.bundleId = args.bundleId;
      if (args.tab) patch.activeTab = args.tab;
      const prefs = Object.keys(patch).length > 0 ? savePrefs(prefsFile, patch) : loadPrefs(prefsFile);

      const detected = prefs.workspaceRoot && fs.existsSync(prefs.workspaceRoot)
        ? detectMobileProject(prefs.workspaceRoot)
        : undefined;

      const selectedId =
        prefs.selectedDeviceId && devices.some((d) => d.id === prefs.selectedDeviceId)
          ? prefs.selectedDeviceId
          : devices[0]?.id;

      const payload = {
        timestamp: new Date().toISOString(),
        devices,
        prefs: { ...prefs, selectedDeviceId: selectedId },
        detectedProject: detected,
      };

      return appJsonResult(
        payload,
        `Opened Mobile Pilot Workbench (${devices.length} device(s) detected${selectedId ? `, active: ${selectedId}` : ""}).`,
      );
    },
  );

  // 3. App-Only: refresh state
  server.registerTool(
    "app_workbench_state",
    {
      title: "Workbench State",
      description: "Internal app-only tool to fetch devices, saved preferences, and detected project.",
      inputSchema: {
        workspaceRoot: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ workspaceRoot }) => {
      const prefs = workspaceRoot ? savePrefs(prefsFile, { workspaceRoot }) : loadPrefs(prefsFile);
      const devices = await ctx.registry.listDevices();
      const detected = prefs.workspaceRoot && fs.existsSync(prefs.workspaceRoot)
        ? detectMobileProject(prefs.workspaceRoot)
        : undefined;
      const selectedId =
        prefs.selectedDeviceId && devices.some((d) => d.id === prefs.selectedDeviceId)
          ? prefs.selectedDeviceId
          : devices[0]?.id;

      return appJsonResult({
        timestamp: new Date().toISOString(),
        devices,
        prefs: { ...prefs, selectedDeviceId: selectedId },
        detectedProject: detected,
      });
    },
  );

  // 4. App-Only: eager preference persistence
  server.registerTool(
    "app_save_prefs",
    {
      title: "Save Workbench Prefs",
      description: "Internal app-only tool to persist workbench UI preferences eagerly.",
      inputSchema: {
        selectedDeviceId: z.string().optional(),
        workspaceRoot: z.string().optional(),
        bundleId: z.string().optional(),
        activeTab: z.enum(["screen", "logs", "webview", "sandbox"]).optional(),
        savedDeeplinks: z.array(z.string()).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (patch) => {
      const cleanPatch: Partial<WorkbenchPrefs> = {};
      if (patch.selectedDeviceId !== undefined) cleanPatch.selectedDeviceId = patch.selectedDeviceId;
      if (patch.workspaceRoot !== undefined) cleanPatch.workspaceRoot = patch.workspaceRoot;
      if (patch.bundleId !== undefined) cleanPatch.bundleId = patch.bundleId;
      if (patch.activeTab !== undefined) cleanPatch.activeTab = patch.activeTab;
      if (patch.savedDeeplinks !== undefined) cleanPatch.savedDeeplinks = patch.savedDeeplinks;
      const prefs = savePrefs(prefsFile, cleanPatch);
      return appJsonResult({ ok: true, prefs });
    },
  );

  // 5. App-Only: fetch interactive screen frame + bounding boxes for Canvas overlay
  server.registerTool(
    "app_screen_frame",
    {
      title: "Capture Workbench Screen Frame",
      description: "Internal app-only tool to capture compressed screen image and interactive element bounds.",
      inputSchema: {
        deviceId: z.string(),
        maxDimension: z.number().int().min(320).max(1280).default(720),
      },
      _meta: APP_ONLY_META,
    },
    async ({ deviceId, maxDimension }) => {
      const device = await ctx.registry.resolveDevice({ deviceId });
      // Capture clean unannotated image + single-pass JPEG preview in one round-trip
      const { result, inlineImage } = await ctx.ui.snapshot(device, {
        includeScreenshot: true,
        annotate: false,
        maxElements: 100,
        maxDimension,
      });

      let imageBase64 = inlineImage?.base64;
      let imageMimeType = inlineImage?.mimeType;

      if (!imageBase64 && result.screenshotPath && fs.existsSync(result.screenshotPath)) {
        const raw = fs.readFileSync(result.screenshotPath);
        if (raw.length <= 900 * 1024) {
          imageBase64 = raw.toString("base64");
          imageMimeType = "image/png";
        }
      }

      return appJsonResult(
        {
          success: result.success,
          deviceId: device.id,
          platform: device.platform,
          backend: result.backend,
          currentScreen: result.currentScreen,
          coordWidth: result.screenWidth ?? (device.platform === "ios" ? 393 : 1080),
          coordHeight: result.screenHeight ?? (device.platform === "ios" ? 852 : 2400),
          elements: result.elements,
          screenshotPath: result.screenshotPath,
          warnings: result.warnings,
          imageDataUrl:
            imageBase64 && imageMimeType ? `data:${imageMimeType};base64,${imageBase64}` : undefined,
          capturedAt: new Date().toISOString(),
        },
        "ok",
      );
    },
  );

  // 6. App-Only: ultra-fast live streaming frame + direct MJPEG/SSE URLs + server long-poll
  server.registerTool(
    "app_live_frame",
    {
      title: "Live Device Screen Frame",
      description:
        "Internal app-only tool powering real-time live mirroring (Direct 30 FPS MJPEG + SSE / zero-delay long-poll fallback) with Agent/User action overlay events.",
      inputSchema: {
        deviceId: z.string(),
        action: z.enum(["poll", "stop"]).default("poll"),
        sinceSeq: z.number().int().nonnegative().optional(),
        sinceActionSeq: z.number().int().nonnegative().optional(),
        maxDimension: z.number().int().min(320).max(1080).optional(),
        quality: z.enum(["smooth", "hd"]).default("smooth"),
        waitForChangeMs: z.number().int().min(0).max(2000).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ deviceId, action, sinceSeq, sinceActionSeq, maxDimension, quality, waitForChangeMs }) => {
      if (action === "stop") {
        ctx.liveScreen.stop(deviceId);
        return appJsonResult({ ok: true, deviceId, stopped: true });
      }
      const device = await ctx.registry.resolveDevice({ deviceId });
      const live = await ctx.liveScreen.getLiveFrame(device, {
        sinceSeq,
        sinceActionSeq,
        maxDimension,
        quality,
        waitForChangeMs,
      });
      return appJsonResult(live as unknown as Record<string, unknown>, "ok");
    },
  );

  // 7. App-Only: incremental log polling
  server.registerTool(
    "app_log_poll",
    {
      title: "Poll Workbench Logs",
      description: "Internal app-only tool for live filtered log streaming in the side pane.",
      inputSchema: {
        deviceId: z.string(),
        action: z.enum(["poll", "start", "stop", "clear"]).default("poll"),
        sinceCursor: z.number().int().nonnegative().optional(),
        minLevel: LogLevelSchema.optional(),
        regex: z.string().optional(),
        process: z.string().optional(),
        limit: z.number().int().min(1).max(200).default(100),
      },
      _meta: APP_ONLY_META,
    },
    async ({ deviceId, action, sinceCursor, minLevel, regex, process: proc, limit }) => {
      const device = await ctx.registry.resolveDevice({ deviceId });
      if (action === "stop") {
        await ctx.logHub.stopCollector(device.id);
        return appJsonResult({ deviceId: device.id, collectorActive: false });
      }
      if (action === "clear") {
        ctx.logHub.clearBuffer(device.id);
        return appJsonResult({ deviceId: device.id, cleared: true, nextCursor: 0, entries: [] });
      }
      await ctx.logHub.startCollector(device, { processFilter: proc });
      const res = ctx.logHub.query(device, { sinceCursor, minLevel, regex, process: proc, limit });
      return appJsonResult(res as unknown as Record<string, unknown>);
    },
  );

  // 7. App-Only: interactive quick action dispatcher (UI, Lifecycle, Crash, WebView, Sandbox)
  server.registerTool(
    "app_action",
    {
      title: "Workbench Quick Action",
      description: "Internal app-only dispatcher for side-pane taps, deeplinks, crash, webview, and sandbox calls.",
      inputSchema: {
        kind: z.enum([
          "tap",
          "long_press",
          "swipe",
          "type_text",
          "press_key",
          "deeplink",
          "restart",
          "stop",
          "crash_inspect",
          "webview_list",
          "webview_eval",
          "webview_inspect",
          "sandbox_list",
          "sandbox_read",
          "sandbox_sqlite",
          "appearance_dark",
          "appearance_light",
          "ios_wda_bootstrap",
        ]),
        deviceId: z.string(),
        bundleId: z.string().optional(),
        workspaceRoot: z.string().optional(),
        x: z.number().optional(),
        y: z.number().optional(),
        endX: z.number().optional(),
        endY: z.number().optional(),
        durationMs: z.number().optional(),
        direction: z.enum(["up", "down", "left", "right"]).optional(),
        inputText: z.string().optional(),
        key: z.string().optional(),
        url: z.string().optional(),
        targetId: z.string().optional(),
        expression: z.string().optional(),
        selector: z.string().optional(),
        path: z.string().optional(),
        dbPath: z.string().optional(),
        sql: z.string().optional(),
        mode: z.enum(["tables", "schema", "query"]).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (p) => {
      try {
        const device = await ctx.registry.resolveDevice({ deviceId: p.deviceId });
        const prefs = loadPrefs(prefsFile);
        const ws = p.workspaceRoot ?? prefs.workspaceRoot;
        const detected = ws && fs.existsSync(ws) ? detectMobileProject(ws) : undefined;
        const bundleId =
          p.bundleId ??
          prefs.bundleId ??
          (device.platform === "ios"
            ? detected?.ios?.defaultBundleId
            : detected?.android?.defaultApplicationId);

        switch (p.kind) {
          case "tap":
            return appJsonResult(
              (await ctx.ui.act(device, { action: "tap", x: p.x, y: p.y, actor: "user" })) as unknown as Record<
                string,
                unknown
              >,
            );
          case "long_press":
            return appJsonResult(
              (await ctx.ui.act(device, {
                action: "long_press",
                x: p.x,
                y: p.y,
                durationMs: p.durationMs ?? 700,
                actor: "user",
              })) as unknown as Record<string, unknown>,
            );
          case "swipe":
            return appJsonResult(
              (await ctx.ui.act(device, {
                action: "swipe",
                x: p.x,
                y: p.y,
                endX: p.endX,
                endY: p.endY,
                durationMs: p.durationMs ?? 280,
                direction: p.direction ?? "up",
                actor: "user",
              })) as unknown as Record<string, unknown>,
            );
          case "type_text":
            return appJsonResult(
              (await ctx.ui.act(device, {
                action: "type_text",
                inputText: p.inputText,
                actor: "user",
              })) as unknown as Record<string, unknown>,
            );
          case "press_key":
            return appJsonResult(
              (await ctx.ui.act(device, {
                action: "press_key",
                key: p.key,
                actor: "user",
              })) as unknown as Record<string, unknown>,
            );
          case "deeplink": {
            ctx.liveScreen.recordAction({
              deviceId: device.id,
              actor: "user",
              action: "deeplink",
              label: p.url ?? "",
            });
            return appJsonResult(
              (await ctx.registry
                .getDriver(device.platform)
                .openDeeplink(device, p.url ?? "", bundleId)) as unknown as Record<string, unknown>,
            );
          }
          case "restart":
          case "stop": {
            if (!bundleId) return appJsonResult({ success: false, message: "Configure bundleId or workspaceRoot first." });
            const guard = evaluateGuardrail({
              action: p.kind,
              bundleId,
              allowedPackages: detected?.allowedPackages ?? [],
            });
            if (!guard.allowed) return appJsonResult({ success: false, message: guard.reason ?? "Blocked by guardrail" });
            const res = await ctx.registry.getDriver(device.platform).lifecycle(device, bundleId, p.kind);
            if (res.success && p.kind === "restart") {
              await ctx.logHub
                .startCollector(device, {
                  pid: res.pid,
                  processFilter: bundleId.split(".").at(-1),
                  forceRestart: device.platform === "ios" && device.kind === "simulator",
                })
                .catch(() => {});
            }
            return appJsonResult(res as unknown as Record<string, unknown>);
          }
          case "crash_inspect":
            return appJsonResult(
              (await ctx.crashInspector.inspect({
                device,
                bundleId,
                workspaceRoot: ws,
                limit: 5,
              })) as unknown as Record<string, unknown>,
            );
          case "webview_list":
            return appJsonResult(
              (await ctx.webView.listTargets(device)) as unknown as Record<string, unknown>,
            );
          case "webview_eval":
            return appJsonResult(
              (await ctx.webView.evaluate(device, p.expression ?? "", p.targetId)) as unknown as Record<string, unknown>,
            );
          case "webview_inspect":
            return appJsonResult(
              (await ctx.webView.inspect(device, {
                targetId: p.targetId,
                selector: p.selector,
                limit: 60,
              })) as unknown as Record<string, unknown>,
            );
          case "sandbox_list":
            if (!bundleId) return appJsonResult({ success: false, entries: [], message: "Set bundleId or workspaceRoot to browse sandbox." });
            return appJsonResult(
              (await ctx.sandboxInspector.list(device, bundleId, p.path ?? ".")) as unknown as Record<string, unknown>,
            );
          case "sandbox_read":
            if (!bundleId || !p.path) return appJsonResult({ success: false, message: "bundleId and path are required." });
            return appJsonResult(
              (await ctx.sandboxInspector.readFile(device, bundleId, p.path)) as unknown as Record<string, unknown>,
            );
          case "sandbox_sqlite":
            if (!bundleId || !p.dbPath) return appJsonResult({ success: false, message: "bundleId and dbPath are required." });
            return appJsonResult(
              (await ctx.sandboxInspector.querySqlite({
                device,
                bundleId,
                dbPath: p.dbPath,
                mode: p.mode,
                sql: p.sql,
              })) as unknown as Record<string, unknown>,
            );
          case "appearance_dark":
          case "appearance_light": {
            if (!ctx.deviceEnv) return appJsonResult({ success: false, message: "DeviceEnvService unavailable" });
            const mode = p.kind === "appearance_dark" ? "dark" : "light";
            ctx.liveScreen.recordAction({
              deviceId: device.id,
              actor: "user",
              action: "env",
              label: `appearance ${mode}`,
            });
            return appJsonResult(
              (await ctx.deviceEnv.apply(device, {
                action: "appearance",
                mode,
              })) as unknown as Record<string, unknown>,
            );
          }
          case "ios_wda_bootstrap": {
            if (!ctx.wda || device.platform !== "ios") {
              return appJsonResult({ success: false, message: "WDA bootstrap is only available on iOS devices." });
            }
            const res = await ctx.wda.bootstrap(device);
            ctx.liveScreen.recordAction({
              deviceId: device.id,
              actor: "user",
              action: "wda",
              label: res.ready ? "WDA 15 FPS active" : "WDA start failed",
            });
            return appJsonResult({ success: res.ready, ...res });
          }
        }
      } catch (err) {
        return appJsonResult({
          success: false,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );
}
