import fs from "node:fs";
import path from "node:path";
import {
  FlowStepSchema,
  type FlowFailureBundle,
  type FlowRunResult,
  type FlowStep,
  type FlowStepOutcome,
  type MobileDevice,
} from "@mobile-pilot/shared";
import { ensureDir } from "../core/env.js";
import { evaluateGuardrail } from "../core/guardrails.js";
import type { LogHub } from "../core/log-hub.js";
import { detectMobileProject } from "../core/project-detector.js";
import type { DeviceRegistry } from "../drivers/device-registry.js";
import type { UiAutomationService } from "./ui-automation.js";

export interface ParsedFlow {
  name: string;
  bundleId?: string;
  steps: FlowStep[];
}

function parseScalar(raw: string): string | number | boolean {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}

function expandShorthandStep(key: string, val: unknown): Record<string, unknown> {
  if (val && typeof val === "object" && !Array.isArray(val)) {
    return { action: key, ...(val as Record<string, unknown>) };
  }
  if (val === undefined || val === null || val === "") {
    return { action: key };
  }
  switch (key) {
    case "tap":
    case "double_tap":
    case "long_press":
    case "assert_visible":
    case "assert_not_visible":
    case "scroll_until":
      return typeof val === "number" ? { action: key, targetId: val } : { action: key, text: String(val) };
    case "type_text":
      return { action: key, inputText: String(val) };
    case "swipe":
      return { action: key, direction: String(val) };
    case "press_key":
      return { action: key, key: String(val) };
    case "deeplink":
      return { action: key, url: String(val) };
    case "sleep":
      return { action: key, durationMs: Number(val) };
    case "wait_idle":
      return { action: key, timeoutMs: Number(val) };
    case "alert":
      return { action: key, alertAction: String(val) };
    case "launch":
    case "stop":
    case "restart":
    case "clear_data":
      return { action: key, bundleId: String(val) };
    default:
      return { action: key, value: val };
  }
}

/**
 * Zero-dependency parser for declarative Mobile Pilot YAML & JSON test flows.
 * Supports both explicit `{ action: "tap", text: "OK" }` objects and Maestro-like
 * shorthand `- tap: "OK"` / `- assert_visible: "Home"` / `- sleep: 500`.
 */
export function parseFlowDefinition(raw: string, fallbackName = "inline-flow"): ParsedFlow {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Flow definition is empty");

  // JSON fast path
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const json = JSON.parse(trimmed) as
      | FlowStep[]
      | { name?: string; bundleId?: string; steps?: unknown[] };
    const rawSteps = Array.isArray(json) ? json : json.steps ?? [];
    const steps = rawSteps.map((s) => FlowStepSchema.parse(s));
    return {
      name: !Array.isArray(json) && json.name ? json.name : fallbackName,
      bundleId: !Array.isArray(json) ? json.bundleId : undefined,
      steps,
    };
  }

  // Lightweight deterministic YAML flow parser
  const lines = trimmed.split(/\r?\n/);
  let flowName = fallbackName;
  let bundleId: string | undefined;
  const rawStepObjects: Array<Record<string, unknown>> = [];

  let inSteps = false;
  let currentStep: Record<string, unknown> | null = null;
  let pendingShorthandAction: string | null = null;

  const flushCurrent = (): void => {
    if (currentStep) {
      rawStepObjects.push(currentStep);
      currentStep = null;
      pendingShorthandAction = null;
    }
  };

  for (const rawLine of lines) {
    // Strip full-line comments and blank lines
    const stripped = rawLine.replace(/^\s*#.*$/, "");
    if (!stripped.trim()) continue;

    const indent = stripped.length - stripped.trimStart().length;
    const content = stripped.trim();

    if (indent === 0) {
      if (content.startsWith("- ")) {
        inSteps = true;
      } else {
        const kv = content.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
        if (kv?.[1]) {
          const key = kv[1];
          const val = kv[2]?.trim() ?? "";
          if (key === "steps") {
            inSteps = true;
            continue;
          }
          if (key === "name" && val) flowName = String(parseScalar(val));
          if ((key === "bundleId" || key === "appId") && val) bundleId = String(parseScalar(val));
          continue;
        }
      }
    }

    if (!inSteps) continue;

    if (content.startsWith("- ")) {
      flushCurrent();
      const itemBody = content.slice(2).trim();
      const kv = itemBody.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (!kv) {
        // Bare action like `- restart` or `- wait_idle` or `- screenshot`
        currentStep = { action: String(parseScalar(itemBody)) };
      } else {
        const key = kv[1]!;
        const valStr = kv[2]?.trim() ?? "";
        if (key === "action") {
          currentStep = { action: String(parseScalar(valStr)) };
        } else if (valStr === "") {
          // Block shorthand like `- tap:\n      text: "OK"`
          currentStep = { action: key };
          pendingShorthandAction = key;
        } else {
          currentStep = expandShorthandStep(key, parseScalar(valStr));
        }
      }
      continue;
    }

    // Nested property of current step
    if (currentStep) {
      const kv = content.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (kv?.[1]) {
        const key = kv[1];
        const val = parseScalar(kv[2] ?? "");
        if (pendingShorthandAction && key === "action") {
          currentStep.action = val;
        } else {
          currentStep[key] = val;
        }
      }
    }
  }

  flushCurrent();

  if (rawStepObjects.length === 0) {
    throw new Error("No flow steps parsed. Expected 'steps:' list or JSON array of steps.");
  }

  const steps = rawStepObjects.map((obj, idx) => {
    const parsed = FlowStepSchema.safeParse(obj);
    if (!parsed.success) {
      throw new Error(`Invalid flow step #${idx + 1} (${JSON.stringify(obj)}): ${parsed.error.message}`);
    }
    return parsed.data;
  });

  return { name: flowName, bundleId, steps };
}

export function serializeFlowToYaml(flow: ParsedFlow): string {
  const lines: string[] = [`name: ${JSON.stringify(flow.name)}`];
  if (flow.bundleId) lines.push(`bundleId: ${JSON.stringify(flow.bundleId)}`);
  lines.push("steps:");
  for (const step of flow.steps) {
    const { action, ...rest } = step;
    const entries = Object.entries(rest).filter(([, v]) => v !== undefined);
    if (entries.length === 0) {
      lines.push(`  - ${action}`);
    } else {
      lines.push(`  - action: ${action}`);
      for (const [k, v] of entries) {
        const formatted = typeof v === "string" ? JSON.stringify(v) : String(v);
        lines.push(`    ${k}: ${formatted}`);
      }
    }
  }
  return lines.join("\n") + "\n";
}

export class FlowRunner {
  constructor(
    private readonly registry: DeviceRegistry,
    private readonly ui: UiAutomationService,
    private readonly logHub: LogHub,
    private readonly dataDir: string,
  ) {}

  async run(options: {
    device: MobileDevice;
    flow: ParsedFlow;
    workspaceRoot?: string;
    bundleId?: string;
    saveAs?: string;
    continueOnError?: boolean;
  }): Promise<{ result: FlowRunResult; failureImage?: { base64: string; mimeType: string } }> {
    const start = Date.now();
    const { device, flow } = options;
    const project = options.workspaceRoot ? detectMobileProject(options.workspaceRoot) : undefined;
    const defaultBundleId =
      options.bundleId ??
      flow.bundleId ??
      (device.platform === "ios"
        ? project?.ios?.defaultBundleId
        : project?.android?.defaultApplicationId);

    const logStartCursor = this.logHub.query(device, { limit: 1 }).nextCursor;
    const outcomes: FlowStepOutcome[] = [];
    let failureBundle: FlowFailureBundle | undefined;
    let failureImage: { base64: string; mimeType: string } | undefined;

    for (let i = 0; i < flow.steps.length; i++) {
      const step = flow.steps[i]!;
      const stepStart = Date.now();

      try {
        const msg = await this.executeStep(device, step, {
          defaultBundleId,
          allowedPackages: project?.allowedPackages ?? [],
        });
        outcomes.push({
          index: i,
          action: step.action,
          name: step.name,
          passed: true,
          durationMs: Date.now() - stepStart,
          message: msg,
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        outcomes.push({
          index: i,
          action: step.action,
          name: step.name,
          passed: false,
          durationMs: Date.now() - stepStart,
          message: errMsg,
        });

        if (!failureBundle) {
          const captured = await this.captureFailureBundle(
            device,
            flow.name,
            i,
            step,
            errMsg,
            logStartCursor,
            outcomes,
          );
          failureBundle = captured.bundle;
          failureImage = captured.inlineImage;
        }

        if (!options.continueOnError) {
          break;
        }
      }
    }

    const passed = outcomes.length === flow.steps.length && outcomes.every((o) => o.passed);
    let savedFlowPath: string | undefined;

    if (options.saveAs) {
      const targetPath = options.workspaceRoot
        ? path.resolve(options.workspaceRoot, options.saveAs)
        : path.resolve(options.saveAs);
      ensureDir(path.dirname(targetPath));
      const yamlText = serializeFlowToYaml({
        name: flow.name,
        bundleId: defaultBundleId,
        steps: flow.steps,
      });
      fs.writeFileSync(targetPath, yamlText, "utf8");
      savedFlowPath = targetPath;
    }

    const durationMs = Date.now() - start;
    const completedSteps = outcomes.filter((o) => o.passed).length;

    const result: FlowRunResult = {
      passed,
      flowName: flow.name,
      deviceId: device.id,
      platform: device.platform,
      totalSteps: flow.steps.length,
      completedSteps,
      durationMs,
      savedFlowPath,
      steps: outcomes,
      failureBundle,
      summary: passed
        ? `Flow '${flow.name}' PASSED (${completedSteps}/${flow.steps.length} steps in ${(durationMs / 1000).toFixed(1)}s)`
        : `Flow '${flow.name}' FAILED at step #${(failureBundle?.failedStepIndex ?? 0) + 1} (${failureBundle?.failedStep.action}): ${failureBundle?.error}`,
    };

    return { result, failureImage };
  }

  private async executeStep(
    device: MobileDevice,
    step: FlowStep,
    ctx: { defaultBundleId?: string; allowedPackages: string[] },
  ): Promise<string> {
    const driver = this.registry.getDriver(device.platform);
    const bundle = step.bundleId ?? ctx.defaultBundleId;

    switch (step.action) {
      case "sleep": {
        const ms = Math.min(Math.max(step.durationMs ?? 500, 50), 30_000);
        await new Promise((r) => setTimeout(r, ms));
        return `Slept ${ms}ms`;
      }
      case "wait_idle": {
        const res = await this.ui.waitIdle(device, { timeoutMs: step.timeoutMs ?? 6_000 });
        if (!res.settled) throw new Error(res.message);
        return res.message;
      }
      case "launch":
      case "stop":
      case "restart":
      case "clear_data": {
        if (!bundle) throw new Error(`Flow step '${step.action}' requires bundleId`);
        const guard = evaluateGuardrail({
          action: step.action,
          bundleId: bundle,
          allowedPackages: ctx.allowedPackages,
        });
        if (!guard.allowed) throw new Error(guard.reason ?? "Blocked by package guardrail");
        const res = await driver.lifecycle(device, bundle, step.action);
        if (!res.success) throw new Error(res.message);
        if (step.action === "launch" || step.action === "restart") {
          await this.logHub
            .startCollector(device, {
              pid: res.pid,
              processFilter: bundle.split(".").at(-1),
              forceRestart: device.platform === "ios" && device.kind === "simulator",
            })
            .catch(() => {});
        }
        return res.message;
      }
      case "deeplink": {
        if (!step.url) throw new Error("Flow step 'deeplink' requires url");
        const res = await driver.openDeeplink(device, step.url, bundle);
        if (!res.success) throw new Error(res.message);
        return res.message;
      }
      case "screenshot": {
        const shotDir = ensureDir(path.join(this.dataDir, "screenshots"));
        const out = path.join(shotDir, `flow-${device.platform}-${Date.now()}.png`);
        const res = await driver.takeScreenshot(device, out);
        if (!res.success) throw new Error(res.message);
        return `Saved screenshot: ${res.filePath}`;
      }
      case "assert_visible":
      case "assert_not_visible": {
        const res = await this.ui.assertUi(device, {
          text: step.text,
          identifier: step.identifier,
          role: step.role,
          exists: step.action === "assert_visible",
          timeoutMs: step.timeoutMs ?? 5_000,
        });
        if (!res.passed) throw new Error(res.message);
        return res.message;
      }
      case "tap":
      case "double_tap":
      case "long_press":
      case "swipe":
      case "scroll_until":
      case "type_text":
      case "press_key":
      case "alert": {
        const res = await this.ui.act(device, {
          action: step.action,
          targetId: step.targetId,
          text: step.text,
          identifier: step.identifier,
          x: step.x,
          y: step.y,
          endX: step.endX,
          endY: step.endY,
          direction: step.direction,
          durationMs: step.durationMs,
          inputText: step.inputText,
          key: step.key,
          alertAction: step.alertAction,
          maxScrolls: step.maxScrolls,
          settle: step.settle ?? true,
        });
        if (!res.success) throw new Error(res.message);
        return res.message;
      }
    }
  }

  private async captureFailureBundle(
    device: MobileDevice,
    flowName: string,
    failedStepIndex: number,
    failedStep: FlowStep,
    error: string,
    logStartCursor: number,
    outcomes: FlowStepOutcome[],
  ): Promise<{ bundle: FlowFailureBundle; inlineImage?: { base64: string; mimeType: string } }> {
    const slug = flowName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const bundleDir = ensureDir(path.join(this.dataDir, "flow-runs", `${ts}-${slug}`));

    let snapResult: Awaited<ReturnType<UiAutomationService["snapshot"]>> | undefined;
    try {
      snapResult = await this.ui.snapshot(device, {
        includeScreenshot: true,
        annotate: true,
        maxElements: 80,
      });
    } catch {
      // keep failure reporting resilient even if UI backend crashed
    }

    const logRes = this.logHub.query(device, {
      sinceCursor: logStartCursor,
      minLevel: "warn",
      limit: 25,
    });

    const bundle: FlowFailureBundle = {
      failedStepIndex,
      failedStep,
      error,
      currentScreen: snapResult?.result.currentScreen,
      screenshotPath: snapResult?.result.screenshotPath,
      annotatedScreenshotPath: snapResult?.result.annotatedScreenshotPath,
      compactTree: snapResult?.result.compactTree,
      recentErrors: logRes.entries,
      bundleDir,
    };

    fs.writeFileSync(
      path.join(bundleDir, "failure-report.json"),
      JSON.stringify({ flowName, outcomes, failureBundle: bundle }, null, 2),
      "utf8",
    );

    return { bundle, inlineImage: snapResult?.inlineImage };
  }
}
