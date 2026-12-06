import fs from "node:fs";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  LifecycleActionSchema,
  LogLevelSchema,
  PlatformSchema,
  type DoctorReport,
} from "@mobile-pilot/shared";
import { z } from "zod";
import { ensureDir, execCommand } from "../core/env.js";
import { evaluateGuardrail } from "../core/guardrails.js";
import type { LogHub } from "../core/log-hub.js";
import { detectMobileProject } from "../core/project-detector.js";
import type { DeviceRegistry } from "../drivers/device-registry.js";
import type { IosSidecarClient } from "../drivers/ios/sidecar-client.js";
import type { WdaManager } from "../drivers/ios/wda-manager.js";
import { buildAndroidApp, buildIosApp } from "../services/builder.js";
import type { LiveScreenService } from "../services/live-screen.js";
import type { SomAnnotator } from "../services/som-annotator.js";

export interface ToolContext {
  registry: DeviceRegistry;
  logHub: LogHub;
  sidecar: IosSidecarClient;
  wda: WdaManager;
  som?: SomAnnotator;
  liveScreen?: LiveScreenService;
  dataDir: string;
}

function jsonText(data: unknown): { content: Array<{ type: "text"; text: string }> } {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(message: string, details?: unknown) {
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: details ? `${message}\n\n${JSON.stringify(details, null, 2)}` : message,
      },
    ],
  };
}

/**
 * Downscales large retina screenshots via macOS built-in `sips` so inline MCP image
 * payloads stay well under host trajectory caps while keeping full-res PNG on disk.
 */
async function createInlinePreview(
  pngPath: string,
  maxDimension = 960,
): Promise<{ base64: string; mimeType: string } | null> {
  try {
    const stat = fs.statSync(pngPath);
    if (stat.size <= 450 * 1024) {
      return {
        base64: fs.readFileSync(pngPath).toString("base64"),
        mimeType: "image/png",
      };
    }

    const previewPath = pngPath.replace(/\.png$/i, ".preview.jpg");
    const res = await execCommand(
      "/usr/bin/sips",
      ["-Z", String(maxDimension), "-s", "format", "jpeg", "-s", "formatOptions", "78", pngPath, "--out", previewPath],
      { timeoutMs: 8_000 },
    );
    if (res.exitCode === 0 && fs.existsSync(previewPath)) {
      const buf = fs.readFileSync(previewPath);
      fs.rmSync(previewPath, { force: true });
      if (buf.length <= 850 * 1024) {
        return { base64: buf.toString("base64"), mimeType: "image/jpeg" };
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function registerPhase1Tools(server: McpServer, ctx: ToolContext): void {
  // 1. device_list
  server.tool(
    "device_list",
    "List connected iOS & Android physical devices (USB/Wi-Fi) and booted simulators/emulators with health state and capabilities.",
    {
      platform: PlatformSchema.optional().describe("Filter by platform: 'ios' or 'android'."),
      refresh: z
        .boolean()
        .optional()
        .describe("Bypass short device cache and force an immediate hardware rescan (default: false)."),
    },
    async ({ platform, refresh }) => {
      try {
        const devices = await ctx.registry.listDevices(platform, { forceRefresh: refresh });
        return jsonText({
          count: devices.length,
          devices,
        });
      } catch (err) {
        return errorResult(`Failed to list devices: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // 2. device_doctor
  server.tool(
    "device_doctor",
    "Diagnose local iOS & Android real-device toolchain health (Xcode, devicectl, Apple signing certs, pymobiledevice3 sidecar, iOS 17+ RSD tunneld, adb, scrcpy, JDK) and return exact fix commands.",
    {},
    async () => {
      try {
        const { checks, devices } = await ctx.registry.runDoctorChecks();
        const summary = {
          ok: checks.filter((c) => c.status === "ok").length,
          warn: checks.filter((c) => c.status === "warn").length,
          error: checks.filter((c) => c.status === "error").length,
          info: checks.filter((c) => c.status === "info").length,
        };
        const report: DoctorReport = {
          timestamp: new Date().toISOString(),
          healthy: summary.error === 0,
          summary,
          checks,
          devices,
        };
        return jsonText(report);
      } catch (err) {
        return errorResult(`device_doctor failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // 3. device_connect
  server.tool(
    "device_connect",
    "Manage physical/simulator device connectivity: Android wireless debugging pair/connect, adb reverse port mapping, iOS 17+ RSD tunnel check, or iOS WebDriverAgent (WDA) status/managed startup.",
    {
      action: z
        .enum([
          "android_wifi_pair",
          "android_wifi_connect",
          "android_reverse",
          "ios_check_tunnel",
          "ios_wda_status",
          "ios_wda_start",
          "ios_wda_bootstrap",
        ])
        .describe("Connectivity operation to perform."),
      address: z
        .string()
        .optional()
        .describe("Android wireless IP:PORT for pairing or connecting (e.g. 192.168.1.25:37123)."),
      pairingCode: z
        .string()
        .optional()
        .describe("6-digit Android wireless pairing code (required for android_wifi_pair)."),
      deviceId: z
        .string()
        .optional()
        .describe("Target device ID for android_reverse or ios_wda_*."),
      devicePort: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Port on Android device to reverse-forward."),
      hostPort: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Host Mac port receiving reversed traffic (defaults to devicePort)."),
      wdaProjectPath: z
        .string()
        .optional()
        .describe("Absolute path to WebDriverAgent.xcodeproj (saved once for future ios_wda_start calls)."),
      teamId: z
        .string()
        .optional()
        .describe("Apple Development Team ID for signing WDA on physical iOS devices."),
      wdaPort: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Local HTTP port for WDA (default: 8100)."),
      repoUrl: z
        .string()
        .optional()
        .describe("Optional Git URL override for ios_wda_bootstrap (defaults to appium/WebDriverAgent)."),
    },
    async ({
      action,
      address,
      pairingCode,
      deviceId,
      devicePort,
      hostPort,
      wdaProjectPath,
      teamId,
      wdaPort,
      repoUrl,
    }) => {
      try {
        if (action === "android_wifi_pair") {
          if (!address || !pairingCode) {
            return errorResult("android_wifi_pair requires both 'address' (IP:PORT) and 'pairingCode'.");
          }
          return jsonText(await ctx.registry.android.pairWifi(address, pairingCode));
        }

        if (action === "android_wifi_connect") {
          if (!address) return errorResult("android_wifi_connect requires 'address' (IP:PORT).");
          const res = await ctx.registry.android.connectWifi(address);
          ctx.registry.invalidateCache("android");
          return jsonText(res);
        }

        if (action === "android_reverse") {
          if (!devicePort) return errorResult("android_reverse requires 'devicePort'.");
          const device = await ctx.registry.resolveDevice({ deviceId, platform: "android" });
          return jsonText(
            await ctx.registry.android.reversePort(device.id, devicePort, hostPort ?? devicePort),
          );
        }

        if (action === "ios_wda_status") {
          const device = await ctx.registry.resolveDevice({ deviceId, platform: "ios" });
          const status = await ctx.wda.checkStatus(device);
          return jsonText({ deviceId: device.id, ...status, config: ctx.wda.getConfig() });
        }

        if (action === "ios_wda_start") {
          const device = await ctx.registry.resolveDevice({ deviceId, platform: "ios" });
          const res = await ctx.wda.ensureStarted(device, {
            ...(wdaProjectPath ? { wdaProjectPath } : {}),
            ...(teamId ? { teamId } : {}),
            ...(wdaPort ? { port: wdaPort } : {}),
          });
          return jsonText({ deviceId: device.id, ...res });
        }

        if (action === "ios_wda_bootstrap") {
          const device = await ctx.registry.resolveDevice({ deviceId, platform: "ios" });
          const res = await ctx.wda.bootstrap(device, {
            teamId,
            port: wdaPort,
            repoUrl,
          });
          return jsonText({ deviceId: device.id, ...res });
        }

        // ios_check_tunnel
        const tunnel = await ctx.sidecar.checkTunnel();
        return jsonText({
          ...tunnel,
          hint: tunnel.reachable
            ? "iOS 17+ RSD tunneld is active."
            : `Start tunneld in a terminal with sudo: ${ctx.sidecar.tunneldCommand}`,
        });
      } catch (err) {
        return errorResult(`device_connect failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // 4. project_detect
  server.tool(
    "project_detect",
    "Auto-detect iOS (Xcode/SPM/CocoaPods) and Android (Gradle) project settings, schemes, flavors, and allowed bundle/application IDs from the given workspace path.",
    {
      workspaceRoot: z
        .string()
        .describe("Absolute path to the mobile project root directory."),
    },
    async ({ workspaceRoot }) => {
      try {
        if (!fs.existsSync(workspaceRoot)) {
          return errorResult(`workspaceRoot does not exist: ${workspaceRoot}`);
        }
        const detected = detectMobileProject(workspaceRoot);
        return jsonText(detected);
      } catch (err) {
        return errorResult(`project_detect failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // 5. app_build
  server.tool(
    "app_build",
    "Build an iOS (xcodebuild) or Android (gradlew) app incrementally with structured compiler error diagnostics (saving full verbose log to disk instead of flooding context).",
    {
      workspaceRoot: z.string().describe("Absolute path to the project root."),
      platform: PlatformSchema.describe("Target build platform: 'ios' or 'android'."),
      deviceId: z
        .string()
        .optional()
        .describe("Optional target device ID (used to pick iOS destination/SDK or Android ABI)."),
      scheme: z.string().optional().describe("iOS Xcode scheme override."),
      configuration: z.string().optional().describe("iOS build configuration (default: Debug)."),
      teamId: z.string().optional().describe("iOS Apple Development Team ID override."),
      module: z.string().optional().describe("Android Gradle module override (default: app)."),
      variant: z.string().optional().describe("Android build variant/flavor (default: Debug)."),
      clean: z.boolean().optional().describe("Run clean before building (default: false)."),
    },
    async (params) => {
      try {
        const project = detectMobileProject(params.workspaceRoot);
        let device = undefined;
        if (params.deviceId) {
          device = await ctx.registry.resolveDevice({
            deviceId: params.deviceId,
            platform: params.platform,
          });
        } else {
          const all = await ctx.registry.listDevices(params.platform);
          const active = all.filter((d) => d.state === "connected" || d.state === "booted");
          if (active.length === 1) device = active[0];
        }

        const result =
          params.platform === "ios"
            ? await buildIosApp({
                project,
                device,
                scheme: params.scheme,
                configuration: params.configuration,
                teamId: params.teamId,
                clean: params.clean,
                dataDir: ctx.dataDir,
              })
            : await buildAndroidApp({
                project,
                device,
                module: params.module,
                variant: params.variant,
                clean: params.clean,
                dataDir: ctx.dataDir,
              });

        return jsonText(result);
      } catch (err) {
        return errorResult(`app_build failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // 6. app_install
  server.tool(
    "app_install",
    "Install a built .app/.ipa (iOS) or .apk (Android) artifact onto a connected physical device or simulator/emulator.",
    {
      artifactPath: z.string().describe("Absolute path to the .app, .ipa, or .apk artifact."),
      platform: PlatformSchema.optional().describe("Target platform (inferred from extension if omitted)."),
      deviceId: z.string().optional().describe("Target device ID (auto-selected if unambiguous)."),
      bundleId: z.string().optional().describe("Optional bundleId/applicationId for guardrail verification."),
      workspaceRoot: z.string().optional().describe("Project root for guardrail package auto-detection."),
      confirmCrossPackage: z.boolean().optional().describe("Set true only after user explicitly confirms cross-package operation."),
    },
    async ({ artifactPath, platform, deviceId, bundleId, workspaceRoot, confirmCrossPackage }) => {
      try {
        const inferredPlatform =
          platform ??
          (artifactPath.endsWith(".apk")
            ? "android"
            : artifactPath.endsWith(".app") || artifactPath.endsWith(".ipa")
              ? "ios"
              : undefined);

        if (bundleId && workspaceRoot) {
          const project = detectMobileProject(workspaceRoot);
          const check = evaluateGuardrail({
            action: "install",
            bundleId,
            allowedPackages: project.allowedPackages,
            confirmCrossPackage,
          });
          if (!check.allowed) return errorResult(check.reason ?? "Blocked by guardrail.", check);
        }

        const device = await ctx.registry.resolveDevice({ deviceId, platform: inferredPlatform });
        const driver = ctx.registry.getDriver(device.platform);
        const result = await driver.installApp(device, artifactPath, bundleId);
        return jsonText(result);
      } catch (err) {
        return errorResult(`app_install failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // 7. app_lifecycle
  server.tool(
    "app_lifecycle",
    "Launch, stop, restart, clear_data, or uninstall an app on an iOS/Android device. Enforces project-scoped package guardrails on sensitive/destructive actions.",
    {
      action: LifecycleActionSchema.describe("Lifecycle action: launch, stop, restart, clear_data, or uninstall."),
      bundleId: z
        .string()
        .optional()
        .describe("iOS bundle ID or Android application ID (auto-detected if workspaceRoot is provided)."),
      platform: PlatformSchema.optional().describe("Target platform ('ios' or 'android')."),
      deviceId: z.string().optional().describe("Target device ID."),
      workspaceRoot: z
        .string()
        .optional()
        .describe("Project root used to auto-detect bundleId and enforce package guardrails."),
      activity: z.string().optional().describe("Optional Android launch Activity class."),
      args: z.array(z.string()).optional().describe("Optional iOS launch arguments."),
      env: z.record(z.string()).optional().describe("Optional iOS launch environment variables."),
      confirmCrossPackage: z
        .boolean()
        .optional()
        .describe("Explicit user confirmation flag for operations outside detected project packages."),
    },
    async ({
      action,
      bundleId,
      platform,
      deviceId,
      workspaceRoot,
      activity,
      args,
      env,
      confirmCrossPackage,
    }) => {
      try {
        const device = await ctx.registry.resolveDevice({ deviceId, platform });
        const project = workspaceRoot ? detectMobileProject(workspaceRoot) : undefined;
        const targetBundle =
          bundleId ??
          (device.platform === "ios"
            ? project?.ios?.defaultBundleId
            : project?.android?.defaultApplicationId);

        if (!targetBundle) {
          return errorResult(
            "Unable to determine bundleId / applicationId. Pass 'bundleId' or 'workspaceRoot'.",
          );
        }

        const check = evaluateGuardrail({
          action,
          bundleId: targetBundle,
          allowedPackages: project?.allowedPackages ?? [],
          confirmCrossPackage,
        });
        if (!check.allowed) {
          return errorResult(check.reason ?? "Operation blocked by guardrail.", check);
        }

        const driver = ctx.registry.getDriver(device.platform);
        const result = await driver.lifecycle(device, targetBundle, action, {
          activity,
          args,
          env,
        });

        if (result.success) {
          ctx.liveScreen?.recordAction({
            deviceId: device.id,
            actor: "agent",
            action: `app_${action}`,
            label: targetBundle,
          });
        }

        // Automatically start background log collector scoped to the launched app when possible
        if (result.success && (action === "launch" || action === "restart")) {
          const shortProc = targetBundle.split(".").at(-1);
          await ctx.logHub
            .startCollector(device, {
              pid: result.pid,
              processFilter: shortProc,
              forceRestart: device.platform === "ios" && device.kind === "simulator",
            })
            .catch(() => {});
        }

        return jsonText(result);
      } catch (err) {
        return errorResult(`app_lifecycle failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // 8. app_deeplink
  server.tool(
    "app_deeplink",
    "Open a URL scheme, Universal Link, or Android App Link on the target real device or simulator.",
    {
      url: z.string().describe("Deep link URL to open (e.g. myapp://detail/123)."),
      platform: PlatformSchema.optional().describe("Target platform."),
      deviceId: z.string().optional().describe("Target device ID."),
      bundleId: z
        .string()
        .optional()
        .describe("Target app bundleId (required for physical iOS devicectl --payload-url)."),
      workspaceRoot: z.string().optional().describe("Optional project root to infer default bundleId."),
    },
    async ({ url, platform, deviceId, bundleId, workspaceRoot }) => {
      try {
        const device = await ctx.registry.resolveDevice({ deviceId, platform });
        const project = workspaceRoot ? detectMobileProject(workspaceRoot) : undefined;
        const targetBundle =
          bundleId ??
          (device.platform === "ios"
            ? project?.ios?.defaultBundleId
            : project?.android?.defaultApplicationId);

        const driver = ctx.registry.getDriver(device.platform);
        const result = await driver.openDeeplink(device, url, targetBundle);
        if (result.success) {
          ctx.liveScreen?.recordAction({
            deviceId: device.id,
            actor: "agent",
            action: "deeplink",
            label: url,
          });
        }
        return jsonText(result);
      } catch (err) {
        return errorResult(`app_deeplink failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // 9. log_query
  server.tool(
    "log_query",
    "Query filtered logs from the persistent background ring-buffer collector (auto-starts logcat / iOS syslog if idle), or control collector lifecycle (start/stop/clear).",
    {
      action: z
        .enum(["query", "start", "stop", "clear"])
        .default("query")
        .describe("Operation: query (default), start, stop, or clear."),
      platform: PlatformSchema.optional().describe("Target platform."),
      deviceId: z.string().optional().describe("Target device ID."),
      sinceCursor: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe("Only return entries with id > sinceCursor (use nextCursor from previous call)."),
      sinceSecondsAgo: z
        .number()
        .positive()
        .optional()
        .describe("Only return entries from the last N seconds."),
      minLevel: LogLevelSchema.optional().describe("Minimum log level: verbose, debug, info, warn, error, fatal."),
      tag: z.string().optional().describe("Case-insensitive substring match against log tag/subsystem."),
      process: z.string().optional().describe("Case-insensitive substring match against process name."),
      regex: z.string().optional().describe("Case-insensitive regex filter against message/tag/process."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(300)
        .default(80)
        .describe("Maximum log entries to return (default 80, max 300 to protect context)."),
    },
    async ({
      action,
      platform,
      deviceId,
      sinceCursor,
      sinceSecondsAgo,
      minLevel,
      tag,
      process: processName,
      regex,
      limit,
    }) => {
      try {
        const device = await ctx.registry.resolveDevice({ deviceId, platform });

        if (action === "stop") {
          const stopped = await ctx.logHub.stopCollector(device.id);
          return jsonText({ deviceId: device.id, stopped });
        }

        if (action === "clear") {
          ctx.logHub.clearBuffer(device.id);
          return jsonText({ deviceId: device.id, cleared: true });
        }

        const startStatus = await ctx.logHub.startCollector(device, {
          processFilter: processName,
        });

        if (action === "start") {
          return jsonText({ deviceId: device.id, ...startStatus });
        }

        const result = ctx.logHub.query(device, {
          sinceCursor,
          sinceEpochMs:
            sinceSecondsAgo !== undefined ? Date.now() - sinceSecondsAgo * 1000 : undefined,
          minLevel,
          tag,
          process: processName,
          regex,
          limit,
        });

        return jsonText({
          ...result,
          ...(startStatus.note ? { note: startStatus.note } : {}),
        });
      } catch (err) {
        return errorResult(`log_query failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // 10. device_screenshot
  server.tool(
    "device_screenshot",
    "Capture a screenshot from a connected iOS or Android device/simulator, save full-res PNG to disk, and return an inline preview image for visual inspection.",
    {
      platform: PlatformSchema.optional().describe("Target platform."),
      deviceId: z.string().optional().describe("Target device ID."),
      includeInlineImage: z
        .boolean()
        .default(true)
        .describe("Include compressed inline image in tool response (default: true)."),
    },
    async ({ platform, deviceId, includeInlineImage }) => {
      try {
        const device = await ctx.registry.resolveDevice({ deviceId, platform });
        const driver = ctx.registry.getDriver(device.platform);
        const shotDir = ensureDir(path.join(ctx.dataDir, "screenshots"));
        const safeId = device.id.replace(/[^a-zA-Z0-9_-]/g, "_");
        const ts = new Date().toISOString().replace(/[:.]/g, "-");
        const outPath = path.join(shotDir, `${device.platform}-${safeId}-${ts}.png`);

        const res = await driver.takeScreenshot(device, outPath);
        if (!res.success || !res.filePath) {
          return errorResult(res.message, res);
        }

        const content: Array<
          | { type: "text"; text: string }
          | { type: "image"; data: string; mimeType: string }
        > = [{ type: "text", text: JSON.stringify(res, null, 2) }];

        if (includeInlineImage) {
          let preview: { base64: string; mimeType: string } | null = null;
          if (ctx.som) {
            const fast = await ctx.som.annotate({
              inputPngPath: res.filePath,
              elements: [],
              maxDimension: 960,
            });
            if (fast.success && fast.base64 && fast.mimeType) {
              preview = { base64: fast.base64, mimeType: fast.mimeType };
            }
          }
          if (!preview) {
            preview = await createInlinePreview(res.filePath);
          }
          if (preview) {
            content.push({
              type: "image",
              data: preview.base64,
              mimeType: preview.mimeType,
            });
          }
        }

        return { content };
      } catch (err) {
        return errorResult(
          `device_screenshot failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  );
}
