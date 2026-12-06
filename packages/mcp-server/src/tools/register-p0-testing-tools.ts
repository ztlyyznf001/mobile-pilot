import fs from "node:fs";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { FlowStepSchema, PlatformSchema } from "@mobile-pilot/shared";
import { z } from "zod";
import type { LogHub } from "../core/log-hub.js";
import { detectMobileProject } from "../core/project-detector.js";
import type { DeviceRegistry } from "../drivers/device-registry.js";
import type { CrashInspector } from "../services/crash-inspector.js";
import { FlowRunner, parseFlowDefinition, type ParsedFlow } from "../services/flow-runner.js";
import type { TestFixtureService } from "../services/test-fixture.js";
import { runNativeTests } from "../services/test-runner.js";
import type { UiAutomationService } from "../services/ui-automation.js";

export interface P0TestingToolContext {
  registry: DeviceRegistry;
  ui: UiAutomationService;
  logHub: LogHub;
  crashInspector: CrashInspector;
  flowRunner: FlowRunner;
  fixtureService: TestFixtureService;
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

export function registerP0TestingTools(server: McpServer, ctx: P0TestingToolContext): void {
  // 24. ui_wait_idle
  server.tool(
    "ui_wait_idle",
    "Wait until the device UI stops animating/changing (two consecutive identical layout fingerprints) and loading spinners disappear before continuing assertions or taps.",
    {
      platform: PlatformSchema.optional().describe("Target platform."),
      deviceId: z.string().optional().describe("Target device ID."),
      timeoutMs: z.number().int().min(500).max(30000).default(6000).describe("Max time to wait in ms (default 6000)."),
      stableFrames: z.number().int().min(2).max(5).default(2).describe("Consecutive identical layout frames required (default 2)."),
      ignoreSpinners: z.boolean().default(false).describe("Set true to settle even if a spinner remains visible."),
    },
    async ({ platform, deviceId, timeoutMs, stableFrames, ignoreSpinners }) => {
      try {
        const device = await ctx.registry.resolveDevice({ deviceId, platform });
        const { lastSnapshot: _unused, ...res } = await ctx.ui.waitIdle(device, {
          timeoutMs,
          stableFrames,
          ignoreSpinners,
        });
        return jsonText(res);
      } catch (err) {
        return errorResult(`ui_wait_idle failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // 25. device_state_brief
  server.tool(
    "device_state_brief",
    "Get an ultra-low-token (<800 tokens) situational snapshot of the device: current screen, top 20 key UI elements, last 5 warn/error logs, and recent crash count — without transmitting heavy images.",
    {
      platform: PlatformSchema.optional().describe("Target platform."),
      deviceId: z.string().optional().describe("Target device ID."),
      bundleId: z.string().optional().describe("Optional bundleId/applicationId for crash filtering."),
      workspaceRoot: z.string().optional().describe("Optional project root."),
    },
    async ({ platform, deviceId, bundleId, workspaceRoot }) => {
      try {
        const device = await ctx.registry.resolveDevice({ deviceId, platform });
        const brief = await ctx.ui.getStateBrief(device, {
          logHub: ctx.logHub,
          crashInspector: ctx.crashInspector,
          bundleId,
          workspaceRoot,
        });
        return jsonText(brief);
      } catch (err) {
        return errorResult(
          `device_state_brief failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  );

  // 26. flow_run
  server.tool(
    "flow_run",
    "Execute a deterministic multi-step mobile test flow locally (from inline steps array, Maestro-style YAML string, or a .yaml/.json file) with zero LLM round-trips between steps. On failure, automatically captures a Failure Evidence Bundle (screenshot + pruned UI tree + recent error logs) for self-healing.",
    {
      name: z.string().optional().describe("Optional flow name (used in reports and saved YAML)."),
      steps: z.array(FlowStepSchema).optional().describe("Inline array of FlowStep objects."),
      yaml: z.string().optional().describe("Inline Maestro-style YAML or JSON flow definition."),
      flowPath: z.string().optional().describe("Path to an existing .yaml/.yml/.json flow file (relative to workspaceRoot or absolute)."),
      saveAs: z.string().optional().describe("Optional path to save/persist the flow as reusable YAML (e.g. '.mobile-pilot/flows/smoke.yaml')."),
      platform: PlatformSchema.optional().describe("Target platform."),
      deviceId: z.string().optional().describe("Target device ID."),
      bundleId: z.string().optional().describe("Optional bundleId/applicationId override."),
      workspaceRoot: z.string().optional().describe("Project root for guardrail enforcement and relative paths."),
      continueOnError: z.boolean().default(false).describe("Continue executing remaining steps after a failure (default: false)."),
    },
    async ({
      name,
      steps,
      yaml,
      flowPath,
      saveAs,
      platform,
      deviceId,
      bundleId,
      workspaceRoot,
      continueOnError,
    }) => {
      try {
        let parsedFlow: ParsedFlow;

        if (flowPath) {
          const resolved = workspaceRoot ? path.resolve(workspaceRoot, flowPath) : path.resolve(flowPath);
          if (!fs.existsSync(resolved)) {
            return errorResult(`Flow file not found: ${resolved}`);
          }
          parsedFlow = parseFlowDefinition(
            fs.readFileSync(resolved, "utf8"),
            name ?? path.basename(resolved, path.extname(resolved)),
          );
        } else if (yaml) {
          parsedFlow = parseFlowDefinition(yaml, name ?? "inline-yaml-flow");
        } else if (steps && steps.length > 0) {
          parsedFlow = {
            name: name ?? "inline-steps-flow",
            bundleId,
            steps,
          };
        } else {
          return errorResult("flow_run requires one of 'steps', 'yaml', or 'flowPath'.");
        }

        const device = await ctx.registry.resolveDevice({ deviceId, platform });
        const { result, failureImage } = await ctx.flowRunner.run({
          device,
          flow: parsedFlow,
          workspaceRoot,
          bundleId,
          saveAs,
          continueOnError,
        });

        const content: Array<
          | { type: "text"; text: string }
          | { type: "image"; data: string; mimeType: string }
        > = [{ type: "text", text: JSON.stringify(result, null, 2) }];

        if (failureImage) {
          content.push({
            type: "image",
            data: failureImage.base64,
            mimeType: failureImage.mimeType,
          });
        }

        return { content };
      } catch (err) {
        return errorResult(`flow_run failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // 27. test_run
  server.tool(
    "test_run",
    "Run native iOS (xcodebuild test / XCTest / XCUITest) or Android (Gradle testDebugUnitTest / connectedDebugAndroidTest) test suites and return concise structured pass/fail counts and failed assertion locations (saving full verbose log to disk).",
    {
      workspaceRoot: z.string().describe("Absolute path to the mobile project root."),
      platform: PlatformSchema.describe("Target platform: 'ios' or 'android'."),
      kind: z.enum(["unit", "ui", "all"]).default("unit").describe("Test suite kind (default: 'unit')."),
      deviceId: z.string().optional().describe("Optional device ID (required for Android 'ui' instrumented tests or specific iOS target)."),
      scheme: z.string().optional().describe("iOS Xcode scheme override."),
      module: z.string().optional().describe("Android Gradle module override (default: app)."),
      variant: z.string().optional().describe("Android build variant override (default: Debug)."),
      filter: z.string().optional().describe("Optional test filter (iOS: 'Target/Class/method'; Android: 'com.pkg.MyTest#method')."),
    },
    async ({ workspaceRoot, platform, kind, deviceId, scheme, module: mod, variant, filter }) => {
      try {
        const project = detectMobileProject(workspaceRoot);
        let device = undefined;
        if (deviceId) {
          device = await ctx.registry.resolveDevice({ deviceId, platform });
        } else if (platform === "ios" || kind === "ui" || kind === "all") {
          const all = await ctx.registry.listDevices(platform);
          const active = all.filter((d) => d.state === "connected" || d.state === "booted");
          if (active.length === 1) device = active[0];
        }

        const res = await runNativeTests({
          project,
          platform,
          kind,
          device,
          scheme,
          module: mod,
          variant,
          filter,
          dataDir: ctx.dataDir,
        });

        return jsonText(res);
      } catch (err) {
        return errorResult(`test_run failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // 28. app_prepare_test
  server.tool(
    "app_prepare_test",
    "One-call clean-slate test fixture: stops app, optionally clears data, batch-grants runtime permissions, injects test UserDefaults/flags (iOS Simulator), launches with scoped log collection, optionally jumps directly to a deep link, and waits for UI idle.",
    {
      workspaceRoot: z.string().optional().describe("Project root for bundleId detection and package guardrail."),
      bundleId: z.string().optional().describe("App bundleId / applicationId."),
      platform: PlatformSchema.optional().describe("Target platform."),
      deviceId: z.string().optional().describe("Target device ID."),
      clearData: z.boolean().default(true).describe("Clear app data before launching (default: true)."),
      permissions: z.array(z.string()).optional().describe("Permissions to pre-grant (e.g. ['photos', 'location'] on iOS Sim or ['CAMERA', 'POST_NOTIFICATIONS'] on Android)."),
      userDefaults: z
        .record(z.union([z.string(), z.number(), z.boolean()]))
        .optional()
        .describe("Key-value flags to inject into iOS Simulator UserDefaults before launch (e.g. skipOnboarding: true)."),
      launchArgs: z.array(z.string()).optional().describe("Optional launch arguments."),
      launchEnv: z.record(z.string()).optional().describe("Optional launch environment variables."),
      deeplink: z.string().optional().describe("Optional deep link URL to jump directly into target test screen."),
      waitIdle: z.boolean().default(true).describe("Wait for UI settle after launch (default: true)."),
      confirmCrossPackage: z.boolean().optional().describe("Explicit user confirmation flag for non-project packages."),
    },
    async (params) => {
      try {
        const device = await ctx.registry.resolveDevice({
          deviceId: params.deviceId,
          platform: params.platform,
        });
        const res = await ctx.fixtureService.prepare({
          device,
          workspaceRoot: params.workspaceRoot,
          bundleId: params.bundleId,
          clearData: params.clearData,
          permissions: params.permissions,
          userDefaults: params.userDefaults,
          launchArgs: params.launchArgs,
          launchEnv: params.launchEnv,
          deeplink: params.deeplink,
          waitIdle: params.waitIdle,
          confirmCrossPackage: params.confirmCrossPackage,
        });
        return jsonText(res);
      } catch (err) {
        return errorResult(`app_prepare_test failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );
}
