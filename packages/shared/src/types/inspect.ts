import { z } from "zod";
import { PlatformSchema } from "./device.js";

export const CrashFrameSchema = z.object({
  index: z.number().int().nonnegative(),
  binary: z.string().optional(),
  address: z.string().optional(),
  symbol: z.string(),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
  isAppFrame: z.boolean().default(false),
});
export type CrashFrame = z.infer<typeof CrashFrameSchema>;

export const CrashReportSummarySchema = z.object({
  id: z.string(),
  platform: PlatformSchema,
  kind: z.enum(["crash", "anr", "exception"]),
  process: z.string(),
  bundleId: z.string().optional(),
  timestamp: z.string().optional(),
  exceptionType: z.string().optional(),
  signal: z.string().optional(),
  terminationReason: z.string().optional(),
  filePath: z.string().optional(),
  symbolicated: z.boolean(),
  symbolSource: z.string().optional(),
  frames: z.array(CrashFrameSchema),
  excerpt: z.string(),
});
export type CrashReportSummary = z.infer<typeof CrashReportSummarySchema>;

export const SandboxEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  kind: z.enum(["file", "dir", "symlink", "unknown"]),
  size: z.number().optional(),
  modifiedAt: z.string().optional(),
});
export type SandboxEntry = z.infer<typeof SandboxEntrySchema>;

export const SandboxListResultSchema = z.object({
  success: z.boolean(),
  deviceId: z.string(),
  platform: PlatformSchema,
  bundleId: z.string(),
  path: z.string(),
  backend: z.string(),
  entries: z.array(SandboxEntrySchema),
  message: z.string(),
});
export type SandboxListResult = z.infer<typeof SandboxListResultSchema>;

export const SandboxReadResultSchema = z.object({
  success: z.boolean(),
  deviceId: z.string(),
  platform: PlatformSchema,
  bundleId: z.string(),
  path: z.string(),
  format: z.enum(["plist", "xml", "json", "text", "binary"]),
  byteSize: z.number(),
  truncated: z.boolean(),
  parsed: z.unknown().optional(),
  text: z.string().optional(),
  message: z.string(),
});
export type SandboxReadResult = z.infer<typeof SandboxReadResultSchema>;

export const SandboxSqliteResultSchema = z.object({
  success: z.boolean(),
  deviceId: z.string(),
  platform: PlatformSchema,
  bundleId: z.string(),
  dbPath: z.string(),
  mode: z.enum(["tables", "schema", "query"]),
  tables: z.array(z.string()).optional(),
  schemaSql: z.array(z.object({ name: z.string(), sql: z.string() })).optional(),
  rows: z.array(z.record(z.unknown())).optional(),
  rowCount: z.number().optional(),
  truncated: z.boolean().default(false),
  message: z.string(),
});
export type SandboxSqliteResult = z.infer<typeof SandboxSqliteResultSchema>;
