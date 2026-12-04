import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const LAUNCHER = path.join(REPO_ROOT, "packages", "mcp-server", "bin", "mobile-pilot-mcp.sh");

describe("mobile-pilot MCP stdio end-to-end smoke test", () => {
  it("lists all 19 Phase 1+2 tools and executes project_detect over stdio", async () => {
    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "mobile-pilot-e2e-"));
    const transport = new StdioClientTransport({
      command: "bash",
      args: [LAUNCHER, `--data-dir=${tmpData}`],
    });
    const client = new Client({ name: "smoke-test-client", version: "0.2.0" });

    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual([
        "app_build",
        "app_deeplink",
        "app_install",
        "app_lifecycle",
        "crash_inspect",
        "device_clipboard",
        "device_connect",
        "device_doctor",
        "device_list",
        "device_permission",
        "device_screenshot",
        "log_query",
        "project_detect",
        "sandbox_list",
        "sandbox_read",
        "sandbox_sqlite",
        "ui_act",
        "ui_assert",
        "ui_snapshot",
      ]);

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
  }, 20_000);
});
