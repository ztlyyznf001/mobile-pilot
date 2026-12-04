import { z } from "zod";
import { PlatformSchema } from "./device.js";

export const UiBoundsSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});
export type UiBounds = z.infer<typeof UiBoundsSchema>;

export const UiElementSchema = z.object({
  /** 1-based Set-of-Mark short index used by ui_act(targetId) */
  id: z.number().int().positive(),
  role: z.string(),
  text: z.string().optional(),
  label: z.string().optional(),
  value: z.string().optional(),
  identifier: z.string().optional(),
  bounds: UiBoundsSchema,
  center: z.object({ x: z.number(), y: z.number() }),
  clickable: z.boolean(),
  enabled: z.boolean(),
  focused: z.boolean().optional(),
  selected: z.boolean().optional(),
  depth: z.number().int().nonnegative(),
});
export type UiElement = z.infer<typeof UiElementSchema>;

export const UiSnapshotResultSchema = z.object({
  success: z.boolean(),
  deviceId: z.string(),
  platform: PlatformSchema,
  backend: z.string(),
  currentScreen: z.string().optional(),
  screenWidth: z.number().optional(),
  screenHeight: z.number().optional(),
  rawNodeCount: z.number(),
  prunedCount: z.number(),
  elements: z.array(UiElementSchema),
  compactTree: z.string(),
  screenshotPath: z.string().optional(),
  annotatedScreenshotPath: z.string().optional(),
  warnings: z.array(z.string()).default([]),
  message: z.string(),
});
export type UiSnapshotResult = z.infer<typeof UiSnapshotResultSchema>;

export const UiActionTypeSchema = z.enum([
  "tap",
  "double_tap",
  "long_press",
  "swipe",
  "scroll_until",
  "type_text",
  "press_key",
  "alert",
]);
export type UiActionType = z.infer<typeof UiActionTypeSchema>;

export const UiActResultSchema = z.object({
  success: z.boolean(),
  deviceId: z.string(),
  platform: PlatformSchema,
  action: UiActionTypeSchema,
  backend: z.string(),
  resolvedTarget: z.string().optional(),
  message: z.string(),
});
export type UiActResult = z.infer<typeof UiActResultSchema>;

export const UiAssertResultSchema = z.object({
  passed: z.boolean(),
  deviceId: z.string(),
  platform: PlatformSchema,
  matchedElement: UiElementSchema.optional(),
  elapsedMs: z.number(),
  attempts: z.number(),
  message: z.string(),
});
export type UiAssertResult = z.infer<typeof UiAssertResultSchema>;
