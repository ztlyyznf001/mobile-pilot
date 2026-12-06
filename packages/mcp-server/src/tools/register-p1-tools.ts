import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { DeviceEnvActionSchema, PlatformSchema } from "@mobile-pilot/shared";
import { z } from "zod";
import { detectMobileProject } from "../core/project-detector.js";
import type { DeviceRegistry } from "../drivers/device-registry.js";
import type { DeviceEnvService } from "../services/device-env.js";
import type { LiveScreenService } from "../services/live-screen.js";
import type { NetMockProxyService } from "../services/net-mock-proxy.js";

export interface P1ToolContext {
  registry: DeviceRegistry;
  deviceEnv: DeviceEnvService;
  netProxy: NetMockProxyService;
  liveScreen?: LiveScreenService;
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

export function registerP1Tools(server: McpServer, ctx: P1ToolContext): void {
  // 29. device_env
  server.tool(
    "device_env",
    "Control test device environment conditions: dark/light appearance, GPS location simulation, deterministic status bar (9:41 / 100%), simulated APNs push notification, FaceID/TouchID biometric match/nonmatch, Dynamic Type / font scale, background->foreground lifecycle resume, or Android offline/online mode.",
    {
      action: DeviceEnvActionSchema.describe("Environment control action."),
      platform: PlatformSchema.optional().describe("Target platform."),
      deviceId: z.string().optional().describe("Target device ID."),
      workspaceRoot: z.string().optional().describe("Optional project root to auto-infer bundleId for push/background_foreground."),
      bundleId: z.string().optional().describe("Target app bundleId / applicationId."),
      mode: z
        .enum(["dark", "light", "online", "offline", "override", "clear"])
        .optional()
        .describe("Mode value for appearance (dark/light), network_mode (online/offline), or status_bar/location (override/clear)."),
      latitude: z.number().optional().describe("GPS latitude (for action='location')."),
      longitude: z.number().optional().describe("GPS longitude (for action='location')."),
      clear: z.boolean().optional().describe("Clear override for location or status_bar."),
      time: z.string().optional().describe("Fixed clock string for status_bar (default '9:41')."),
      batteryLevel: z.number().int().min(0).max(100).optional().describe("Battery percentage for status_bar (default 100)."),
      wifiBars: z.number().int().min(0).max(3).optional().describe("Wi-Fi bars 0-3 (default 3)."),
      cellularBars: z.number().int().min(0).max(4).optional().describe("Cellular bars 0-4 (default 4)."),
      title: z.string().optional().describe("Push notification title (for action='push')."),
      body: z.string().optional().describe("Push notification body (for action='push')."),
      badge: z.number().int().nonnegative().optional().describe("Optional push badge number."),
      payload: z.record(z.unknown()).optional().describe("Additional custom JSON fields merged into simulated APNs payload."),
      biometricKind: z.enum(["faceid", "touchid"]).optional().describe("Biometric sensor type (default 'faceid')."),
      biometricOutcome: z
        .enum(["match", "nonmatch", "enroll", "unenroll"])
        .optional()
        .describe("Biometric simulation event (default 'match')."),
      scale: z.number().min(0.7).max(2.5).optional().describe("Numeric font scale (e.g. 0.85, 1.0, 1.5, 2.0)."),
      contentSizeCategory: z
        .string()
        .optional()
        .describe("Explicit iOS Dynamic Type category (e.g. 'large', 'accessibility-extra-large')."),
      backgroundSeconds: z
        .number()
        .min(0.5)
        .max(20)
        .optional()
        .describe("Seconds to stay in background before resuming foreground (default 2)."),
    },
    async (params) => {
      try {
        const device = await ctx.registry.resolveDevice({
          deviceId: params.deviceId,
          platform: params.platform,
        });
        let bundleId = params.bundleId;
        if (!bundleId && params.workspaceRoot) {
          const proj = detectMobileProject(params.workspaceRoot);
          bundleId =
            device.platform === "ios"
              ? proj.ios?.defaultBundleId
              : proj.android?.defaultApplicationId;
        }
        const res = await ctx.deviceEnv.apply(device, { ...params, bundleId });
        if (res.success) {
          ctx.liveScreen?.recordAction({
            deviceId: device.id,
            actor: "agent",
            action: `env_${params.action}`,
            label: params.mode ?? params.title ?? params.contentSizeCategory ?? params.action,
          });
        }
        return jsonText(res);
      } catch (err) {
        return errorResult(`device_env failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // 30. net_mock
  server.tool(
    "net_mock",
    "Manage the embedded lightweight HTTP mock & traffic capture proxy (supports reverse Base-URL gateway + forward HTTP proxy + HTTPS CONNECT tunnel). Inject 500/401/custom JSON responses, slow-network delayMs, connection abort, or fail-first-N-times retry rules, and inspect captured traffic.",
    {
      action: z
        .enum([
          "start",
          "stop",
          "status",
          "add_rule",
          "remove_rule",
          "clear_rules",
          "list_traffic",
          "clear_traffic",
        ])
        .describe("Proxy / mock rule operation."),
      port: z.number().int().min(0).max(65535).optional().describe("Port to bind on start (0 or omitted picks a free port)."),
      host: z.string().optional().describe("Host interface to bind (default '127.0.0.1'; use '0.0.0.0' for LAN Wi-Fi real devices)."),
      upstreamBaseUrl: z
        .string()
        .optional()
        .describe("Optional real API origin (e.g. 'https://api.example.com') so unmocked requests transparently pass through while being recorded."),
      deviceId: z
        .string()
        .optional()
        .describe("Optional Android device ID on 'start' to auto-run adb reverse tcp:<port>."),
      setAndroidGlobalProxy: z
        .boolean()
        .optional()
        .describe("If true with Android deviceId on 'start', also sets Android global http_proxy (auto-cleared on stop)."),
      // Rule fields
      ruleId: z.string().optional().describe("Rule identifier (for add_rule or remove_rule)."),
      method: z.string().optional().describe("HTTP method filter (e.g. GET, POST, or * for any)."),
      urlPattern: z.string().optional().describe("Regex or case-insensitive substring matching request URL (for add_rule or list_traffic)."),
      status: z.number().int().min(100).max(599).optional().describe("HTTP status code to return for mock rule (default 200)."),
      headers: z.record(z.string()).optional().describe("Custom HTTP response headers for mock rule."),
      body: z.string().optional().describe("Mock response body string (JSON strings auto-get application/json Content-Type)."),
      delayMs: z.number().int().min(0).max(60000).optional().describe("Artificial latency in ms before responding (for slow-network testing)."),
      abort: z.boolean().optional().describe("If true, abruptly closes the connection to simulate network drop/offline."),
      times: z.number().int().positive().optional().describe("Optional max times this rule fires (e.g. times=1 fails first attempt, then passes through on retry)."),
      // Traffic filter fields
      minStatus: z.number().int().optional().describe("Minimum HTTP status filter for list_traffic (e.g. 400 for errors)."),
      sinceEpochMs: z.number().optional().describe("Only list traffic recorded at/after this epoch ms."),
      limit: z.number().int().min(1).max(200).optional().describe("Max traffic entries returned (default 50)."),
    },
    async (p) => {
      try {
        switch (p.action) {
          case "start":
            return jsonText(
              await ctx.netProxy.start({
                port: p.port,
                host: p.host,
                upstreamBaseUrl: p.upstreamBaseUrl,
                androidDeviceId: p.deviceId,
                setAndroidGlobalProxy: p.setAndroidGlobalProxy,
              }),
            );
          case "stop":
            return jsonText(await ctx.netProxy.stop());
          case "status":
            return jsonText(ctx.netProxy.getStatus());
          case "add_rule": {
            if (!p.urlPattern) return errorResult("add_rule requires 'urlPattern'.");
            if (!ctx.netProxy.isRunning) {
              await ctx.netProxy.start({ port: p.port, host: p.host, upstreamBaseUrl: p.upstreamBaseUrl });
            }
            const rule = ctx.netProxy.addRule({
              id: p.ruleId,
              method: p.method,
              urlPattern: p.urlPattern,
              status: p.status,
              headers: p.headers,
              body: p.body,
              delayMs: p.delayMs,
              abort: p.abort,
              times: p.times,
            });
            return jsonText({ rule, proxy: ctx.netProxy.getStatus() });
          }
          case "remove_rule":
            if (!p.ruleId) return errorResult("remove_rule requires 'ruleId'.");
            return jsonText({ removed: ctx.netProxy.removeRule(p.ruleId), ruleCount: ctx.netProxy.getStatus().ruleCount });
          case "clear_rules":
            ctx.netProxy.clearRules();
            return jsonText({ cleared: true, ruleCount: 0 });
          case "clear_traffic":
            ctx.netProxy.clearTraffic();
            return jsonText({ cleared: true, trafficCount: 0 });
          case "list_traffic": {
            const entries = ctx.netProxy.listTraffic({
              urlPattern: p.urlPattern,
              method: p.method,
              minStatus: p.minStatus,
              sinceEpochMs: p.sinceEpochMs,
              limit: p.limit,
            });
            return jsonText({
              running: ctx.netProxy.isRunning,
              baseUrl: ctx.netProxy.getStatus().baseUrl,
              count: entries.length,
              entries,
            });
          }
        }
      } catch (err) {
        return errorResult(`net_mock failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // 31. net_assert
  server.tool(
    "net_assert",
    "Assert that the app emitted expected HTTP API or analytics requests through the Mobile Pilot mock/capture proxy (optionally verifying HTTP method, status code, request/response body substring, and call count with wait timeout).",
    {
      urlPattern: z.string().describe("Regex or case-insensitive substring matching the target request URL."),
      method: z.string().optional().describe("Expected HTTP method (e.g. GET, POST)."),
      expectedStatus: z.number().int().optional().describe("Expected HTTP response status code (e.g. 200, 500)."),
      bodyContains: z.string().optional().describe("Substring expected inside either requestBody or responseBody."),
      sinceEpochMs: z.number().optional().describe("Only inspect requests captured at/after this timestamp."),
      minCount: z.number().int().min(0).default(1).describe("Minimum expected matching request count (default 1)."),
      maxCount: z.number().int().min(0).optional().describe("Optional maximum allowed matching request count (e.g. 0 to assert request was NOT sent)."),
      timeoutMs: z.number().int().min(100).max(30000).default(4000).describe("Wait timeout in ms (default 4000)."),
    },
    async (params) => {
      try {
        if (!ctx.netProxy.isRunning) {
          return errorResult(
            "net_assert requires the capture proxy to be running. Call net_mock(action='start') first.",
          );
        }
        const res = await ctx.netProxy.assertTraffic(params);
        return jsonText(res);
      } catch (err) {
        return errorResult(`net_assert failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );
}
