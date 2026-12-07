import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import type { HostCaps, WorkbenchInitData } from "./types";

const TogglePaneResultSchema = z
  .object({ isError: z.boolean().optional() })
  .passthrough();

export class WorkbenchBridge {
  readonly app: App;
  private connected = false;
  caps: HostCaps = {
    canMessage: false,
    canUpdateContext: false,
    canServerTools: false,
  };

  constructor(private readonly onInitialResult: (data: WorkbenchInitData) => void) {
    this.app = new App({ name: "Mobile Pilot", version: "0.7.0" }, {});

    // Register handlers BEFORE connect() so no host notification is missed
    this.app.ontoolresult = (result) => {
      const structured = (result as { structuredContent?: unknown })?.structuredContent;
      if (structured && typeof structured === "object" && "devices" in structured) {
        this.onInitialResult(structured as WorkbenchInitData);
      }
    };

    this.app.onhostcontextchanged = (ctx) => {
      if (ctx?.theme) applyDocumentTheme(ctx.theme);
      if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    };
  }

  async connect(): Promise<HostCaps> {
    if (this.connected) return this.caps;
    await this.app.connect();
    this.connected = true;

    const ctx = this.app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

    const rawCaps = (this.app.getHostCapabilities() ?? {}) as Record<string, unknown>;
    this.caps = {
      canMessage: Boolean(rawCaps.message),
      canUpdateContext: Boolean(rawCaps.updateModelContext),
      canServerTools: Boolean(rawCaps.serverTools),
    };
    return this.caps;
  }

  async callServerTool<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    const res = await this.app.callServerTool({ name, arguments: args });
    const structured = (res as { structuredContent?: unknown })?.structuredContent;
    if (structured && typeof structured === "object") {
      return structured as T;
    }
    const textBlock = Array.isArray(res?.content)
      ? res.content.find((c): c is { type: "text"; text: string } => c.type === "text")
      : undefined;
    if (textBlock?.text) {
      try {
        return JSON.parse(textBlock.text) as T;
      } catch {
        return { message: textBlock.text } as T;
      }
    }
    return {} as T;
  }

  async attachContext(text: string): Promise<boolean> {
    if (!this.caps.canUpdateContext) return false;
    await this.app.updateModelContext({
      content: [{ type: "text", text }],
    });
    return true;
  }

  async sendMessage(text: string): Promise<boolean> {
    if (!this.caps.canMessage) return false;
    await this.app.sendMessage({
      role: "user",
      content: [{ type: "text", text }],
    });
    return true;
  }

  async openWorkspaceFile(absFilePath: string): Promise<boolean> {
    if (!absFilePath.startsWith("/")) return false;
    try {
      const req = {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri: `file://${absFilePath}` },
      } as unknown as Parameters<App["request"]>[0];
      const res = await this.app.request(req, TogglePaneResultSchema);
      return !res.isError;
    } catch {
      return false;
    }
  }
}
