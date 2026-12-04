import { z } from "zod";
import { PlatformSchema } from "./device.js";

export const LogLevelSchema = z.enum(["verbose", "debug", "info", "warn", "error", "fatal"]);
export type LogLevel = z.infer<typeof LogLevelSchema>;

export const LogSourceSchema = z.enum(["native", "console", "webview", "system"]);
export type LogSource = z.infer<typeof LogSourceSchema>;

export const LogEntrySchema = z.object({
  id: z.number(),
  timestamp: z.string(),
  epochMs: z.number(),
  deviceId: z.string(),
  platform: PlatformSchema,
  level: LogLevelSchema,
  source: LogSourceSchema,
  tag: z.string().optional(),
  process: z.string().optional(),
  pid: z.number().optional(),
  message: z.string(),
});
export type LogEntry = z.infer<typeof LogEntrySchema>;

export const LogQueryResultSchema = z.object({
  deviceId: z.string(),
  collectorActive: z.boolean(),
  collectorBackend: z.string(),
  totalBuffered: z.number(),
  droppedCount: z.number(),
  nextCursor: z.number(),
  returnedCount: z.number(),
  entries: z.array(LogEntrySchema),
});
export type LogQueryResult = z.infer<typeof LogQueryResultSchema>;

export const ScreenshotResultSchema = z.object({
  success: z.boolean(),
  deviceId: z.string(),
  platform: PlatformSchema,
  filePath: z.string().optional(),
  mimeType: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  byteSize: z.number().optional(),
  backend: z.string(),
  message: z.string(),
});
export type ScreenshotResult = z.infer<typeof ScreenshotResultSchema>;
