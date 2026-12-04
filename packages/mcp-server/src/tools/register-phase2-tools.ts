import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { PlatformSchema, UiActionTypeSchema } from "@mobile-pilot/shared";
import { z } from "zod";
import { buildEnrichedEnv, execCommand } from "../core/env.js";
import { detectMobileProject } from "../core/project-detector.js";
import type { AndroidUiDriver } from "../drivers/android/android-ui.js";
import type { DeviceRegistry } from "../drivers/device-registry.js";
import type { WdaManager } from "../drivers/ios/wda-manager.js";
import type { CrashInspector } from "../services/crash-inspector.js";
import type { SandboxInspector } from "../services/sandbox-inspector.js";
import type { UiAutomationService } from "../services/ui-automation.js";

export interface Phase2ToolContext {
  registry: DeviceRegistry;
  wda: WdaManager;
  androidUi: AndroidUiDriver;
  ui: UiAutomationService;
  crashInspector: CrashInspector;
  sandboxInspector: SandboxInspector;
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

function resolveTargetBundleId(
  platform: "ios" | "android",
  bundleId?: string,
  workspaceRoot?: string,
): string | undefined {
  if (bundleId) return bundleId;
  if (!workspaceRoot) return undefined;
  const project = detectMobileProject(workspaceRoot);
  return platform === "ios"
    ? project.ios?.defaultBundleId
    : project.android?.defaultApplicationId;
}

export function registerPhase2Tools(server: McpServer, ctx: Phase2ToolContext): void {
  // 11. ui_snapshot
  server.tool(
    "ui_snapshot",
    "Inspect the active screen UI hierarchy: returns a token-efficient pruned element tree with numbered IDs (#1..#N) and an optional Set-of-Mark annotated screenshot for accurate ui_act targeting.",
    {
      platform: PlatformSchema.optional().describe("Target platform ('ios' or 'android')."),
      deviceId: z.string().optional().describe("Target device ID."),
      includeScreenshot: z.boolean().default(true).describe("Capture a screenshot alongside the UI tree."),
      annotate: z.boolean().default(true).describe("Draw Set-of-Mark #1..#N boxes on the screenshot preview."),
      interactiveOnly: z.boolean().default(false).describe("Only include clickable/scrollable interactive elements."),
      maxElements: z.number().int().min(10).max(200).default(80).describe("Max pruned elements to return."),
    },
    async ({ platform, deviceId, includeScreenshot, annotate, interactiveOnly, maxElements }) => {
      try {
        const device = await ctx.registry.resolveDevice({ deviceId, platform });
        const { result, inlineImage } = await ctx.ui.snapshot(device, {
          includeScreenshot,
          annotate,
          interactiveOnly,
          maxElements,
        });

        // Keep tool text concise by omitting duplicate full elements array if compactTree is populated
        const payload = {
          success: result.success,
          deviceId: result.deviceId,
          platform: result.platform,
          backend: result.backend,
          currentScreen: result.currentScreen,
          screenSize:
            result.screenWidth && result.screenHeight
              ? `${result.screenWidth}x${result.screenHeight}`
              : undefined,
          rawNodeCount: result.rawNodeCount,
          prunedCount: result.prunedCount,
          screenshotPath: result.screenshotPath,
          annotatedScreenshotPath: result.annotatedScreenshotPath,
          warnings: result.warnings,
          message: result.message,
          compactTree: result.compactTree,
        };

        const content: Array<
          | { type: "text"; text: string }
          | { type: "image"; data: string; mimeType: string }
        > = [{ type: "text", text: JSON.stringify(payload, null, 2) }];

        if (inlineImage) {
          content.push({
            type: "image",
            data: inlineImage.base64,
            mimeType: inlineImage.mimeType,
          });
        }
        return { content };
      } catch (err) {
        return errorResult(`ui_snapshot failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // 12. ui_act
  server.tool(
    "ui_act",
    "Interact with the device UI: tap/double_tap/long_press by Set-of-Mark targetId, text, identifier, or coordinates; swipe or scroll_until target appears; type_text (supports Chinese/Unicode); press_key; handle system alerts. Set settle=true to auto-wait for UI stability and returnDiff=true to receive before/after UI diff + new warn/error logs in one call.",
    {
      action: UiActionTypeSchema.describe("Action to execute on the device."),
      platform: PlatformSchema.optional().describe("Target platform."),
      deviceId: z.string().optional().describe("Target device ID."),
      targetId: z.number().int().positive().optional().describe("Element #ID from the latest ui_snapshot."),
      text: z.string().optional().describe("Match element by visible text or accessibility label."),
      identifier: z.string().optional().describe("Match element by resource-id or accessibilityIdentifier."),
      x: z.number().optional().describe("Explicit X coordinate (or swipe start X)."),
      y: z.number().optional().describe("Explicit Y coordinate (or swipe start Y)."),
      endX: z.number().optional().describe("Swipe end X coordinate."),
      endY: z.number().optional().describe("Swipe end Y coordinate."),
      direction: z.enum(["up", "down", "left", "right"]).optional().describe("Swipe/scroll direction."),
      durationMs: z.number().int().positive().optional().describe("Gesture duration in milliseconds."),
      inputText: z.string().optional().describe("Text to input for type_text (supports Unicode/Chinese)."),
      key: z.string().optional().describe("Key name for press_key (back, home, enter, backspace, volume_up, volume_down)."),
      alertAction: z.enum(["accept", "dismiss"]).optional().describe("Action for system alert dialogs."),
      maxScrolls: z.number().int().min(1).max(15).optional().describe("Maximum scroll attempts for scroll_until."),
      settle: z.boolean().optional().describe("Auto-wait for UI layout idle + no spinners after acting."),
      returnDiff: z.boolean().optional().describe("Return compact before/after UI diff + new warn/error logs in this single response (implies settle=true)."),
      settleTimeoutMs: z.number().int().min(500).max(15000).optional().describe("Timeout for post-action settle wait (default 4500ms)."),
    },
    async (params) => {
      try {
        const device = await ctx.registry.resolveDevice({
          deviceId: params.deviceId,
          platform: params.platform,
        });
        const res = await ctx.ui.act(device, params);
        if (!res.success) return errorResult(res.message, res);
        return jsonText(res);
      } catch (err) {
        return errorResult(`ui_act failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // 13. ui_assert
  server.tool(
    "ui_assert",
    "Wait and assert that a UI element matching text, identifier, or role exists (or is absent) on screen.",
    {
      platform: PlatformSchema.optional().describe("Target platform."),
      deviceId: z.string().optional().describe("Target device ID."),
      text: z.string().optional().describe("Substring expected in element text, label, or value."),
      identifier: z.string().optional().describe("Substring expected in element identifier/resource-id."),
      role: z.string().optional().describe("Expected simplified role (e.g. Button, TextField, TextView)."),
      exists: z.boolean().default(true).describe("True to assert presence (default), false to assert absence."),
      timeoutMs: z.number().int().min(500).max(30000).default(5000).describe("Wait timeout in milliseconds."),
    },
    async ({ platform, deviceId, text, identifier, role, exists, timeoutMs }) => {
      try {
        if (!text && !identifier && !role) {
          return errorResult("ui_assert requires at least one of 'text', 'identifier', or 'role'.");
        }
        const device = await ctx.registry.resolveDevice({ deviceId, platform });
        const res = await ctx.ui.assertUi(device, { text, identifier, role, exists, timeoutMs });
        return jsonText(res);
      } catch (err) {
        return errorResult(`ui_assert failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // 14. crash_inspect
  server.tool(
    "crash_inspect",
    "Pull recent iOS (.ips/.crash) or Android (dropbox crash/ANR/logcat fatal) crash reports and automatically symbolicate/retrace app frames using local .dSYM or mapping.txt.",
    {
      platform: PlatformSchema.optional().describe("Target platform."),
      deviceId: z.string().optional().describe("Target device ID."),
      bundleId: z.string().optional().describe("Optional bundleId/applicationId filter."),
      processName: z.string().optional().describe("Optional process name filter (e.g. MiniXI)."),
      workspaceRoot: z.string().optional().describe("Project root for locating .dSYM / mapping.txt and inferring bundleId."),
      limit: z.number().int().min(1).max(10).default(3).describe("Max crash reports to inspect (default 3)."),
    },
    async ({ platform, deviceId, bundleId, processName, workspaceRoot, limit }) => {
      try {
        const device = await ctx.registry.resolveDevice({ deviceId, platform });
        const targetBundle = resolveTargetBundleId(device.platform, bundleId, workspaceRoot);
        const result = await ctx.crashInspector.inspect({
          device,
          bundleId: targetBundle,
          processName,
          workspaceRoot,
          limit,
        });
        return jsonText(result);
      } catch (err) {
        return errorResult(`crash_inspect failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // 15. sandbox_list
  server.tool(
    "sandbox_list",
    "List files and directories inside an app's private data sandbox (iOS Simulator container, physical iOS devicectl appDataContainer, or debuggable Android run-as).",
    {
      platform: PlatformSchema.optional().describe("Target platform."),
      deviceId: z.string().optional().describe("Target device ID."),
      bundleId: z.string().optional().describe("App bundleId / applicationId (inferred if workspaceRoot provided)."),
      workspaceRoot: z.string().optional().describe("Optional project root to auto-detect bundleId."),
      path: z.string().default(".").describe("Relative directory path inside app sandbox (e.g. '.', 'Library/Preferences', 'shared_prefs', 'databases')."),
    },
    async ({ platform, deviceId, bundleId, workspaceRoot, path: relPath }) => {
      try {
        const device = await ctx.registry.resolveDevice({ deviceId, platform });
        const targetBundle = resolveTargetBundleId(device.platform, bundleId, workspaceRoot);
        if (!targetBundle) {
          return errorResult("sandbox_list requires 'bundleId' or 'workspaceRoot'.");
        }
        const res = await ctx.sandboxInspector.list(device, targetBundle, relPath);
        return jsonText(res);
      } catch (err) {
        return errorResult(`sandbox_list failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // 16. sandbox_read
  server.tool(
    "sandbox_read",
    "Read a file from an app's data sandbox with automatic structured decoding for Apple .plist (UserDefaults), Android shared_prefs XML, and JSON.",
    {
      path: z.string().describe("Relative path inside app sandbox (e.g. 'Library/Preferences/com.app.plist' or 'shared_prefs/app.xml')."),
      platform: PlatformSchema.optional().describe("Target platform."),
      deviceId: z.string().optional().describe("Target device ID."),
      bundleId: z.string().optional().describe("App bundleId / applicationId."),
      workspaceRoot: z.string().optional().describe("Optional project root to auto-detect bundleId."),
    },
    async ({ path: relPath, platform, deviceId, bundleId, workspaceRoot }) => {
      try {
        const device = await ctx.registry.resolveDevice({ deviceId, platform });
        const targetBundle = resolveTargetBundleId(device.platform, bundleId, workspaceRoot);
        if (!targetBundle) {
          return errorResult("sandbox_read requires 'bundleId' or 'workspaceRoot'.");
        }
        const res = await ctx.sandboxInspector.readFile(device, targetBundle, relPath);
        return jsonText(res);
      } catch (err) {
        return errorResult(`sandbox_read failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // 17. sandbox_sqlite
  server.tool(
    "sandbox_sqlite",
    "Inspect an app sandbox SQLite database in strictly read-only mode: list tables, dump CREATE schema, or run safe SELECT/PRAGMA queries.",
    {
      dbPath: z.string().describe("Relative path to the SQLite file inside app sandbox (e.g. 'Documents/app.sqlite' or 'databases/app.db')."),
      mode: z.enum(["tables", "schema", "query"]).optional().describe("Inspection mode (defaults to 'query' if sql provided, otherwise 'tables')."),
      sql: z.string().optional().describe("Read-only SQL query (SELECT / WITH / EXPLAIN / PRAGMA table_info)."),
      maxRows: z.number().int().min(1).max(200).default(50).describe("Maximum rows returned (default 50)."),
      platform: PlatformSchema.optional().describe("Target platform."),
      deviceId: z.string().optional().describe("Target device ID."),
      bundleId: z.string().optional().describe("App bundleId / applicationId."),
      workspaceRoot: z.string().optional().describe("Optional project root to auto-detect bundleId."),
    },
    async ({ dbPath, mode, sql, maxRows, platform, deviceId, bundleId, workspaceRoot }) => {
      try {
        const device = await ctx.registry.resolveDevice({ deviceId, platform });
        const targetBundle = resolveTargetBundleId(device.platform, bundleId, workspaceRoot);
        if (!targetBundle) {
          return errorResult("sandbox_sqlite requires 'bundleId' or 'workspaceRoot'.");
        }
        const res = await ctx.sandboxInspector.querySqlite({
          device,
          bundleId: targetBundle,
          dbPath,
          mode,
          sql,
          maxRows,
        });
        return jsonText(res);
      } catch (err) {
        return errorResult(`sandbox_sqlite failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // 18. device_clipboard
  server.tool(
    "device_clipboard",
    "Get or set the clipboard text on an iOS simulator (simctl), physical iOS device (WDA), or Android device.",
    {
      action: z.enum(["get", "set"]).describe("Read ('get') or write ('set') device clipboard."),
      text: z.string().optional().describe("Text to copy to device clipboard (required for action='set')."),
      platform: PlatformSchema.optional().describe("Target platform."),
      deviceId: z.string().optional().describe("Target device ID."),
    },
    async ({ action, text, platform, deviceId }) => {
      try {
        const device = await ctx.registry.resolveDevice({ deviceId, platform });
        if (action === "set" && text === undefined) {
          return errorResult("device_clipboard action='set' requires 'text'.");
        }

        if (device.platform === "android") {
          if (action === "get") {
            const val = await ctx.androidUi.getClipboard(device);
            return jsonText({ success: true, deviceId: device.id, platform: "android", text: val });
          }
          await ctx.androidUi.setClipboard(device, text!);
          return jsonText({ success: true, deviceId: device.id, platform: "android", message: "Clipboard updated" });
        }

        if (device.kind === "simulator") {
          if (action === "get") {
            const res = await execCommand("xcrun", ["simctl", "pbpaste", device.id], { timeoutMs: 8_000 });
            if (res.exitCode !== 0) return errorResult(res.stderr || "simctl pbpaste failed");
            return jsonText({ success: true, deviceId: device.id, platform: "ios", text: res.stdout });
          }
          const { spawn } = await import("node:child_process");
          const { code, stderr } = await new Promise<{ code: number; stderr: string }>((resolve, reject) => {
            const child = spawn("xcrun", ["simctl", "pbcopy", device.id], {
              env: buildEnrichedEnv({ LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" }),
              stdio: ["pipe", "ignore", "pipe"],
            });
            let errOut = "";
            child.stderr.on("data", (chunk: Buffer) => {
              errOut += chunk.toString("utf8");
            });
            child.on("error", reject);
            child.on("close", (c) => resolve({ code: c ?? 1, stderr: errOut.trim() }));
            child.stdin.write(text!, "utf8");
            child.stdin.end();
          });
          if (code !== 0) return errorResult(`simctl pbcopy exited with code ${code}${stderr ? `: ${stderr}` : ""}`);
          return jsonText({ success: true, deviceId: device.id, platform: "ios", message: "Simulator clipboard updated" });
        }

        // Physical iOS via WDA
        const wdaStatus = await ctx.wda.checkStatus(device);
        if (!wdaStatus.ready) {
          return errorResult(
            `Physical iOS clipboard requires WDA running at ${wdaStatus.baseUrl}. Start WDA via device_connect(action='ios_wda_start').`,
          );
        }
        if (action === "get") {
          const val = await ctx.wda.getClipboard(device);
          return jsonText({ success: true, deviceId: device.id, platform: "ios", text: val });
        }
        await ctx.wda.setClipboard(device, text!);
        return jsonText({ success: true, deviceId: device.id, platform: "ios", message: "Physical iOS clipboard updated via WDA" });
      } catch (err) {
        return errorResult(`device_clipboard failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // 19. device_permission
  server.tool(
    "device_permission",
    "List, grant, revoke, or reset runtime privacy permissions for an app on Android or iOS Simulator (e.g. photos, camera, location, contacts, notifications).",
    {
      action: z.enum(["list", "grant", "revoke", "reset"]).describe("Permission operation."),
      permission: z
        .string()
        .optional()
        .describe("Permission name (iOS simctl service like 'photos'/'location'/'all', or Android permission like 'CAMERA'/'android.permission.CAMERA')."),
      bundleId: z.string().optional().describe("Target app bundleId / applicationId."),
      workspaceRoot: z.string().optional().describe("Optional project root to auto-detect bundleId."),
      platform: PlatformSchema.optional().describe("Target platform."),
      deviceId: z.string().optional().describe("Target device ID."),
    },
    async ({ action, permission, bundleId, workspaceRoot, platform, deviceId }) => {
      try {
        const device = await ctx.registry.resolveDevice({ deviceId, platform });
        const targetBundle = resolveTargetBundleId(device.platform, bundleId, workspaceRoot);
        if (!targetBundle) {
          return errorResult("device_permission requires 'bundleId' or 'workspaceRoot'.");
        }

        if (device.platform === "android") {
          if (action === "reset") {
            return errorResult("Android does not have a single 'reset' permission command; use 'revoke' per permission or app_lifecycle(action='clear_data').");
          }
          const res = await ctx.androidUi.managePermission(device, targetBundle, action, permission);
          return jsonText({ deviceId: device.id, platform: "android", bundleId: targetBundle, ...res });
        }

        if (device.kind !== "simulator") {
          return errorResult(
            "Runtime permission toggling via simctl privacy is supported on iOS Simulator; on physical iOS devices use ui_act(action='alert') to accept system permission prompts.",
          );
        }

        if (action === "list") {
          return jsonText({
            success: true,
            deviceId: device.id,
            platform: "ios",
            bundleId: targetBundle,
            supportedServices: [
              "all",
              "calendar",
              "contacts-limited",
              "contacts",
              "location",
              "location-always",
              "photos-add",
              "photos",
              "media-library",
              "microphone",
              "motion",
              "reminders",
              "siri",
            ],
            message: "Use action='grant'|'revoke'|'reset' with one of the supported simctl privacy services.",
          });
        }

        const svc = permission ?? (action === "reset" ? "all" : undefined);
        if (!svc) return errorResult(`device_permission action='${action}' requires 'permission'.`);

        const res = await execCommand("xcrun", ["simctl", "privacy", device.id, action, svc, targetBundle]);
        return jsonText({
          success: res.exitCode === 0,
          deviceId: device.id,
          platform: "ios",
          bundleId: targetBundle,
          action,
          permission: svc,
          message:
            res.exitCode === 0
              ? `Executed simctl privacy ${action} ${svc} for ${targetBundle}`
              : (res.stderr || res.stdout).trim(),
        });
      } catch (err) {
        return errorResult(`device_permission failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );
}
