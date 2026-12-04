import { z } from "zod";
import { PlatformSchema } from "./device.js";

export const DiagnosticSeveritySchema = z.enum(["error", "warning", "note"]);
export type DiagnosticSeverity = z.infer<typeof DiagnosticSeveritySchema>;

export const BuildDiagnosticSchema = z.object({
  severity: DiagnosticSeveritySchema,
  category: z.enum([
    "compiler",
    "linker",
    "codesign",
    "dependency",
    "resource",
    "gradle",
    "xcodebuild",
    "unknown",
  ]),
  file: z.string().optional(),
  line: z.number().optional(),
  column: z.number().optional(),
  code: z.string().optional(),
  message: z.string(),
  hint: z.string().optional(),
});
export type BuildDiagnostic = z.infer<typeof BuildDiagnosticSchema>;

export const BuildResultSchema = z.object({
  success: z.boolean(),
  platform: PlatformSchema,
  durationMs: z.number(),
  command: z.string(),
  artifactPath: z.string().optional(),
  logFilePath: z.string().optional(),
  errorCount: z.number(),
  warningCount: z.number(),
  diagnostics: z.array(BuildDiagnosticSchema),
  summary: z.string(),
});
export type BuildResult = z.infer<typeof BuildResultSchema>;

export const InstallResultSchema = z.object({
  success: z.boolean(),
  deviceId: z.string(),
  platform: PlatformSchema,
  artifactPath: z.string(),
  bundleId: z.string().optional(),
  durationMs: z.number(),
  message: z.string(),
});
export type InstallResult = z.infer<typeof InstallResultSchema>;

export const LifecycleActionSchema = z.enum([
  "launch",
  "stop",
  "restart",
  "uninstall",
  "clear_data",
]);
export type LifecycleAction = z.infer<typeof LifecycleActionSchema>;

export const LifecycleResultSchema = z.object({
  success: z.boolean(),
  deviceId: z.string(),
  platform: PlatformSchema,
  bundleId: z.string(),
  action: LifecycleActionSchema,
  pid: z.number().optional(),
  message: z.string(),
});
export type LifecycleResult = z.infer<typeof LifecycleResultSchema>;

export const DeeplinkResultSchema = z.object({
  success: z.boolean(),
  deviceId: z.string(),
  platform: PlatformSchema,
  url: z.string(),
  message: z.string(),
});
export type DeeplinkResult = z.infer<typeof DeeplinkResultSchema>;
