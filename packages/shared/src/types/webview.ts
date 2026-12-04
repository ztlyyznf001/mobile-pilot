import { z } from "zod";
import { PlatformSchema } from "./device.js";

export const WebViewTargetSchema = z.object({
  id: z.string(),
  platform: PlatformSchema,
  deviceId: z.string(),
  appName: z.string().optional(),
  bundleId: z.string().optional(),
  pid: z.number().optional(),
  title: z.string(),
  url: z.string(),
  type: z.enum(["page", "webview", "service_worker", "other"]).default("webview"),
  socketName: z.string().optional(),
  wsUrl: z.string().optional(),
  pageId: z.number().optional(),
  backend: z.string(),
});
export type WebViewTarget = z.infer<typeof WebViewTargetSchema>;

export const WebViewConsoleEntrySchema = z.object({
  id: z.number(),
  timestamp: z.string(),
  level: z.enum(["debug", "info", "warn", "error"]),
  text: z.string(),
  url: z.string().optional(),
  line: z.number().optional(),
});
export type WebViewConsoleEntry = z.infer<typeof WebViewConsoleEntrySchema>;

export const WebViewNetworkEntrySchema = z.object({
  requestId: z.string(),
  timestamp: z.string(),
  method: z.string(),
  url: z.string(),
  status: z.number().optional(),
  statusText: z.string().optional(),
  mimeType: z.string().optional(),
  durationMs: z.number().optional(),
  failed: z.boolean().default(false),
  errorText: z.string().optional(),
});
export type WebViewNetworkEntry = z.infer<typeof WebViewNetworkEntrySchema>;

export const WebViewEvalResultSchema = z.object({
  success: z.boolean(),
  targetId: z.string(),
  platform: PlatformSchema,
  resultType: z.string().optional(),
  value: z.unknown().optional(),
  exception: z.string().optional(),
  message: z.string(),
});
export type WebViewEvalResult = z.infer<typeof WebViewEvalResultSchema>;

export const WebViewInspectResultSchema = z.object({
  success: z.boolean(),
  targetId: z.string(),
  platform: PlatformSchema,
  backend: z.string(),
  consoleEntries: z.array(WebViewConsoleEntrySchema),
  networkEntries: z.array(WebViewNetworkEntrySchema),
  domMatches: z
    .array(
      z.object({
        tag: z.string(),
        id: z.string().optional(),
        classes: z.string().optional(),
        text: z.string().optional(),
        outerHtml: z.string(),
      }),
    )
    .optional(),
  message: z.string(),
});
export type WebViewInspectResult = z.infer<typeof WebViewInspectResultSchema>;
