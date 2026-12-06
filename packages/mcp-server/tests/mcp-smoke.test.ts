import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const LAUNCHER = path.join(REPO_ROOT, "bin", "mobile-pilot-mcp.sh");

describe("mobile-pilot MCP stdio end-to-end smoke test", () => {
  it("lists all Phase 1-4 tools, serves ui:// workbench HTML, and executes open_workbench with {}", async () => {
    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "mobile-pilot-e2e-"));
    const transport = new StdioClientTransport({
      command: "bash",
      args: [LAUNCHER, `--data-dir=${tmpData}`],
    });
    const client = new Client({ name: "smoke-test-client", version: "0.4.0" });

    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual([
        "app_action",
        "app_build",
        "app_deeplink",
        "app_install",
        "app_lifecycle",
        "app_live_frame",
        "app_log_poll",
        "app_prepare_test",
        "app_save_prefs",
        "app_screen_frame",
        "app_workbench_state",
        "crash_inspect",
        "device_clipboard",
        "device_connect",
        "device_doctor",
        "device_env",
        "device_list",
        "device_permission",
        "device_screenshot",
        "device_state_brief",
        "flow_run",
        "log_query",
        "net_assert",
        "net_mock",
        "open_workbench",
        "project_detect",
        "sandbox_list",
        "sandbox_read",
        "sandbox_sqlite",
        "test_run",
        "ui_act",
        "ui_assert",
        "ui_snapshot",
        "ui_wait_idle",
        "webview_eval",
        "webview_inspect",
        "webview_list",
      ]);

      // Verify MCP App resource registration and HTML payload
      const { resources } = await client.listResources();
      const wbRes = resources.find((r) => r.uri === "ui://mobile-pilot/workbench.html");
      expect(wbRes).toBeDefined();
      expect(wbRes?.mimeType).toBe("text/html;profile=mcp-app");

      const readRes = await client.readResource({ uri: "ui://mobile-pilot/workbench.html" });
      const html = readRes.contents[0] && "text" in readRes.contents[0] ? readRes.contents[0].text : "";
      expect(html).toContain("<!doctype html>");
      expect(html.length).toBeGreaterThan(500);

      // Verify entrypoint contract: open_workbench must work with empty {}
      const openRes = await client.callTool({ name: "open_workbench", arguments: {} });
      expect(openRes.isError).toBeFalsy();

      const detectRes = await client.callTool({
        name: "project_detect",
        arguments: { workspaceRoot: REPO_ROOT },
      });
      expect(detectRes.isError).toBeFalsy();
      const firstBlock = Array.isArray(detectRes.content) ? detectRes.content[0] : undefined;
      expect(firstBlock && firstBlock.type === "text" ? firstBlock.text : "").toContain(
        '"workspaceRoot"',
      );
    } finally {
      await client.close().catch(() => {});
      fs.rmSync(tmpData, { recursive: true, force: true });
    }
  }, 25_000);
});
