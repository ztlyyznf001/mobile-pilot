import { z } from "zod";
import { PlatformSchema } from "./device.js";

export const DeviceEnvActionSchema = z.enum([
  "appearance",
  "location",
  "status_bar",
  "push",
  "biometric",
  "font_scale",
  "background_foreground",
  "network_mode",
]);
export type DeviceEnvAction = z.infer<typeof DeviceEnvActionSchema>;

export const DeviceEnvResultSchema = z.object({
  success: z.boolean(),
  deviceId: z.string(),
  platform: PlatformSchema,
  action: DeviceEnvActionSchema,
  backend: z.string(),
  detail: z.record(z.unknown()).optional(),
  message: z.string(),
});
export type DeviceEnvResult = z.infer<typeof DeviceEnvResultSchema>;

export const NetMockRuleSchema = z.object({
  id: z.string(),
  method: z.string().optional(),
  urlPattern: z.string(),
  status: z.number().int().min(100).max(599).default(200),
  headers: z.record(z.string()).optional(),
  body: z.string().optional(),
  delayMs: z.number().int().nonnegative().optional(),
  abort: z.boolean().default(false),
  /** Optional remaining hit count; undefined means unlimited */
  times: z.number().int().positive().optional(),
  hits: z.number().int().nonnegative().default(0),
});
export type NetMockRule = z.infer<typeof NetMockRuleSchema>;

export const NetTrafficEntrySchema = z.object({
  id: z.number().int().positive(),
  timestamp: z.string(),
  epochMs: z.number(),
  method: z.string(),
  url: z.string(),
  requestHeaders: z.record(z.string()).optional(),
  requestBody: z.string().optional(),
  status: z.number().optional(),
  responseHeaders: z.record(z.string()).optional(),
  responseBody: z.string().optional(),
  durationMs: z.number(),
  mocked: z.boolean(),
  matchedRuleId: z.string().optional(),
  aborted: z.boolean().default(false),
  error: z.string().optional(),
});
export type NetTrafficEntry = z.infer<typeof NetTrafficEntrySchema>;

export const NetAssertResultSchema = z.object({
  passed: z.boolean(),
  urlPattern: z.string(),
  matchedCount: z.number(),
  elapsedMs: z.number(),
  matches: z.array(NetTrafficEntrySchema),
  message: z.string(),
});
export type NetAssertResult = z.infer<typeof NetAssertResultSchema>;
