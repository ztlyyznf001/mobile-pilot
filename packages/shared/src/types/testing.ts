import { z } from "zod";
import { PlatformSchema } from "./device.js";
import { LogEntrySchema } from "./log.js";
import { UiElementSchema } from "./ui.js";

export const UiWaitIdleResultSchema = z.object({
  settled: z.boolean(),
  deviceId: z.string(),
  platform: PlatformSchema,
  elapsedMs: z.number(),
  attempts: z.number(),
  fingerprint: z.string(),
  remainingSpinners: z.array(z.string()).default([]),
  message: z.string(),
});
export type UiWaitIdleResult = z.infer<typeof UiWaitIdleResultSchema>;

export const UiDiffSchema = z.object({
  screenChanged: z.boolean(),
  previousScreen: z.string().optional(),
  currentScreen: z.string().optional(),
  added: z.array(UiElementSchema),
  removed: z.array(UiElementSchema),
  changed: z.array(
    z.object({
      id: z.number(),
      role: z.string(),
      beforeText: z.string().optional(),
      afterText: z.string().optional(),
      beforeValue: z.string().optional(),
      afterValue: z.string().optional(),
    }),
  ),
  summary: z.string(),
});
export type UiDiff = z.infer<typeof UiDiffSchema>;

export const DeviceStateBriefSchema = z.object({
  deviceId: z.string(),
  deviceName: z.string(),
  platform: PlatformSchema,
  kind: z.string(),
  state: z.string(),
  currentScreen: z.string().optional(),
  uiBackend: z.string(),
  keyElements: z.array(z.string()),
  recentErrors: z.array(
    z.object({
      level: z.string(),
      tag: z.string().optional(),
      process: z.string().optional(),
      message: z.string(),
    }),
  ),
  logCollectorActive: z.boolean(),
  nextLogCursor: z.number(),
  recentCrashCount: z.number(),
  warnings: z.array(z.string()).default([]),
});
export type DeviceStateBrief = z.infer<typeof DeviceStateBriefSchema>;

export const FlowStepSchema = z.object({
  action: z.enum([
    "launch",
    "stop",
    "restart",
    "clear_data",
    "deeplink",
    "wait_idle",
    "sleep",
    "tap",
    "double_tap",
    "long_press",
    "swipe",
    "scroll_until",
    "type_text",
    "press_key",
    "alert",
    "assert_visible",
    "assert_not_visible",
    "screenshot",
  ]),
  name: z.string().optional(),
  bundleId: z.string().optional(),
  url: z.string().optional(),
  targetId: z.number().int().positive().optional(),
  text: z.string().optional(),
  identifier: z.string().optional(),
  role: z.string().optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  endX: z.number().optional(),
  endY: z.number().optional(),
  direction: z.enum(["up", "down", "left", "right"]).optional(),
  inputText: z.string().optional(),
  key: z.string().optional(),
  alertAction: z.enum(["accept", "dismiss"]).optional(),
  durationMs: z.number().int().positive().optional(),
  timeoutMs: z.number().int().positive().optional(),
  maxScrolls: z.number().int().positive().optional(),
  settle: z.boolean().optional(),
});
export type FlowStep = z.infer<typeof FlowStepSchema>;

export const FlowStepOutcomeSchema = z.object({
  index: z.number(),
  action: z.string(),
  name: z.string().optional(),
  passed: z.boolean(),
  durationMs: z.number(),
  message: z.string(),
});
export type FlowStepOutcome = z.infer<typeof FlowStepOutcomeSchema>;

export const FlowFailureBundleSchema = z.object({
  failedStepIndex: z.number(),
  failedStep: FlowStepSchema,
  error: z.string(),
  currentScreen: z.string().optional(),
  screenshotPath: z.string().optional(),
  annotatedScreenshotPath: z.string().optional(),
  compactTree: z.string().optional(),
  recentErrors: z.array(LogEntrySchema),
  bundleDir: z.string(),
});
export type FlowFailureBundle = z.infer<typeof FlowFailureBundleSchema>;

export const FlowRunResultSchema = z.object({
  passed: z.boolean(),
  flowName: z.string(),
  deviceId: z.string(),
  platform: PlatformSchema,
  totalSteps: z.number(),
  completedSteps: z.number(),
  durationMs: z.number(),
  savedFlowPath: z.string().optional(),
  steps: z.array(FlowStepOutcomeSchema),
  failureBundle: FlowFailureBundleSchema.optional(),
  summary: z.string(),
});
export type FlowRunResult = z.infer<typeof FlowRunResultSchema>;

export const TestFailureCaseSchema = z.object({
  suite: z.string(),
  name: z.string(),
  durationMs: z.number().optional(),
  file: z.string().optional(),
  line: z.number().optional(),
  message: z.string(),
});
export type TestFailureCase = z.infer<typeof TestFailureCaseSchema>;

export const TestRunResultSchema = z.object({
  success: z.boolean(),
  platform: PlatformSchema,
  kind: z.enum(["unit", "ui", "all"]),
  durationMs: z.number(),
  command: z.string(),
  totalCount: z.number(),
  passedCount: z.number(),
  failedCount: z.number(),
  skippedCount: z.number(),
  failures: z.array(TestFailureCaseSchema),
  logFilePath: z.string().optional(),
  resultBundlePath: z.string().optional(),
  summary: z.string(),
});
export type TestRunResult = z.infer<typeof TestRunResultSchema>;

export const PrepareTestResultSchema = z.object({
  success: z.boolean(),
  deviceId: z.string(),
  platform: PlatformSchema,
  bundleId: z.string(),
  pid: z.number().optional(),
  clearedData: z.boolean(),
  permissionsGranted: z.array(z.string()),
  permissionsFailed: z.array(z.string()),
  prefsInjected: z.array(z.string()),
  deeplinkOpened: z.string().optional(),
  logCollectorActive: z.boolean(),
  startupErrorCount: z.number(),
  startupErrors: z.array(z.string()),
  message: z.string(),
});
export type PrepareTestResult = z.infer<typeof PrepareTestResultSchema>;
