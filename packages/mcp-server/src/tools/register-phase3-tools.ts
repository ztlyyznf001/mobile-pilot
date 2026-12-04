import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { PlatformSchema } from "@mobile-pilot/shared";
import { z } from "zod";
import type { DeviceRegistry } from "../drivers/device-registry.js";
import type { WebViewService } from "../services/webview-service.js";

export interface Phase3ToolContext {
  registry: DeviceRegistry;
  webView: WebViewService;
}

function jsonText(data: unknown): { content: Array<{ type: "text"; text: string }> } {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

export function registerPhase3Tools(server: McpServer, ctx: Phase3ToolContext): void {
  // 20. webview_list
  server.tool(
    "webview_list",
    "List all debuggable WebView / H5 pages currently open on a connected Android (CDP devtools_remote) or physical iOS (WKWebView WebInspector) device.",
    {
      platform: PlatformSchema.optional().describe("Target platform ('ios' or 'android')."),
      deviceId: z.string().optional().describe("Target device ID."),
    },
    async ({ platform, deviceId }) => {
      try {
        const device = await ctx.registry.resolveDevice({ deviceId, platform });
        const res = await ctx.webView.listTargets(device);
        return jsonText({
          deviceId: device.id,
          platform: device.platform,
          count: res.targets.length,
          ...res,
        });
      } catch (err) {
        return errorResult(`webview_list failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // 21. webview_eval
  server.tool(
    "webview_eval",
    "Evaluate a JavaScript expression (including async Promises) inside an open Android WebView or iOS WKWebView and return the serialized result.",
    {
      expression: z.string().describe("JavaScript expression to evaluate in the page context."),
      targetId: z
        .string()
        .optional()
        .describe("WebView targetId from webview_list (auto-selected if only one page is open)."),
      platform: PlatformSchema.optional().describe("Target platform."),
      deviceId: z.string().optional().describe("Target device ID."),
    },
    async ({ expression, targetId, platform, deviceId }) => {
      try {
        const device = await ctx.registry.resolveDevice({ deviceId, platform });
        const res = await ctx.webView.evaluate(device, expression, targetId);
        return jsonText(res);
      } catch (err) {
        return errorResult(`webview_eval failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // 22. webview_inspect
  server.tool(
    "webview_inspect",
    "Inspect an open WebView's Console logs, Network requests/responses, and optional CSS selector DOM matches.",
    {
      targetId: z.string().optional().describe("WebView targetId from webview_list."),
      selector: z.string().optional().describe("Optional CSS selector to query matching DOM nodes (e.g. 'button.primary', '#app')."),
      limit: z.number().int().min(1).max(200).default(40).describe("Max console/network entries to return."),
      platform: PlatformSchema.optional().describe("Target platform."),
      deviceId: z.string().optional().describe("Target device ID."),
    },
    async ({ targetId, selector, limit, platform, deviceId }) => {
      try {
        const device = await ctx.registry.resolveDevice({ deviceId, platform });
        const res = await ctx.webView.inspect(device, { targetId, selector, limit });
        return jsonText(res);
      } catch (err) {
        return errorResult(`webview_inspect failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );
}
