import { z } from "zod";
import { PlatformSchema } from "./device.js";

export const IosProjectInfoSchema = z.object({
  rootDir: z.string(),
  workspacePath: z.string().optional(),
  projectPath: z.string().optional(),
  packageSwiftPath: z.string().optional(),
  schemes: z.array(z.string()).default([]),
  bundleIds: z.array(z.string()).default([]),
  defaultScheme: z.string().optional(),
  defaultBundleId: z.string().optional(),
  teamId: z.string().optional(),
  usesCocoaPods: z.boolean().default(false),
  usesSpm: z.boolean().default(false),
});
export type IosProjectInfo = z.infer<typeof IosProjectInfoSchema>;

export const AndroidProjectInfoSchema = z.object({
  rootDir: z.string(),
  gradlewPath: z.string().optional(),
  modules: z.array(z.string()).default([]),
  applicationIds: z.array(z.string()).default([]),
  defaultModule: z.string().optional(),
  defaultApplicationId: z.string().optional(),
  defaultVariant: z.string().optional(),
  flavors: z.array(z.string()).default([]),
});
export type AndroidProjectInfo = z.infer<typeof AndroidProjectInfoSchema>;

export const MobileProjectConfigSchema = z.object({
  ios: z
    .object({
      workspace: z.string().optional(),
      project: z.string().optional(),
      scheme: z.string().optional(),
      configuration: z.string().optional(),
      bundleId: z.string().optional(),
      teamId: z.string().optional(),
    })
    .optional(),
  android: z
    .object({
      rootDir: z.string().optional(),
      module: z.string().optional(),
      variant: z.string().optional(),
      applicationId: z.string().optional(),
      launchActivity: z.string().optional(),
    })
    .optional(),
  allowedBundleIds: z.array(z.string()).optional(),
});
export type MobileProjectConfig = z.infer<typeof MobileProjectConfigSchema>;

export const DetectedProjectSchema = z.object({
  workspaceRoot: z.string(),
  configSource: z.enum(["mobdev.json", "mobile-dev-adapter.md", "auto"]),
  platforms: z.array(PlatformSchema),
  ios: IosProjectInfoSchema.optional(),
  android: AndroidProjectInfoSchema.optional(),
  allowedPackages: z.array(z.string()),
});
export type DetectedProject = z.infer<typeof DetectedProjectSchema>;

export const GuardrailLevelSchema = z.enum(["L0_READ", "L1_PROJECT_WRITE", "L2_SENSITIVE"]);
export type GuardrailLevel = z.infer<typeof GuardrailLevelSchema>;

export interface GuardrailDecision {
  allowed: boolean;
  level: GuardrailLevel;
  reason?: string;
  requiresConfirmation?: boolean;
  blockedPermanently?: boolean;
}
