import { z } from "zod";

export const PlatformSchema = z.enum(["ios", "android"]);
export type Platform = z.infer<typeof PlatformSchema>;

export const DeviceKindSchema = z.enum(["physical", "simulator", "emulator"]);
export type DeviceKind = z.infer<typeof DeviceKindSchema>;

export const ConnectionTypeSchema = z.enum(["usb", "wifi", "local", "unknown"]);
export type ConnectionType = z.infer<typeof ConnectionTypeSchema>;

export const DeviceStateSchema = z.enum([
  "connected",
  "booted",
  "shutdown",
  "unauthorized",
  "offline",
  "paired_unconnected",
  "locked",
  "unknown",
]);
export type DeviceState = z.infer<typeof DeviceStateSchema>;

export const DeviceCapabilitiesSchema = z.object({
  build: z.boolean(),
  install: z.boolean(),
  launch: z.boolean(),
  logs: z.boolean(),
  screenshot: z.boolean(),
  uiAutomation: z.boolean(),
  webview: z.boolean(),
  sandbox: z.boolean(),
  degradedReasons: z.array(z.string()).default([]),
});
export type DeviceCapabilities = z.infer<typeof DeviceCapabilitiesSchema>;

export const MobileDeviceSchema = z.object({
  id: z.string(),
  platform: PlatformSchema,
  kind: DeviceKindSchema,
  name: z.string(),
  model: z.string().optional(),
  osVersion: z.string().optional(),
  abi: z.string().optional(),
  connection: ConnectionTypeSchema,
  state: DeviceStateSchema,
  /** iOS UDID (physical) or CoreDevice identifier; Android adb serial */
  udid: z.string().optional(),
  capabilities: DeviceCapabilitiesSchema,
});
export type MobileDevice = z.infer<typeof MobileDeviceSchema>;

export const DoctorStatusSchema = z.enum(["ok", "warn", "error", "info"]);
export type DoctorStatus = z.infer<typeof DoctorStatusSchema>;

export const DoctorCheckItemSchema = z.object({
  id: z.string(),
  category: z.enum(["general", "ios", "android", "sidecar"]),
  name: z.string(),
  status: DoctorStatusSchema,
  detail: z.string(),
  fixCommand: z.string().optional(),
  fixHint: z.string().optional(),
});
export type DoctorCheckItem = z.infer<typeof DoctorCheckItemSchema>;

export const DoctorReportSchema = z.object({
  timestamp: z.string(),
  healthy: z.boolean(),
  summary: z.object({
    ok: z.number(),
    warn: z.number(),
    error: z.number(),
    info: z.number(),
  }),
  checks: z.array(DoctorCheckItemSchema),
  devices: z.array(MobileDeviceSchema),
});
export type DoctorReport = z.infer<typeof DoctorReportSchema>;
