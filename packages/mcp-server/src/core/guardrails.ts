import type { GuardrailDecision, GuardrailLevel } from "@mobile-pilot/shared";

const SYSTEM_CRITICAL_PREFIXES = [
  "com.apple.",
  "com.android.systemui",
  "com.android.settings",
  "com.android.providers.",
  "com.android.phone",
  "com.google.android.gms",
  "com.google.android.gsf",
];

const SYSTEM_CRITICAL_EXACT = new Set(["android", "system"]);

export type SensitiveAction =
  | "install"
  | "launch"
  | "stop"
  | "restart"
  | "deeplink"
  | "uninstall"
  | "clear_data"
  | "sandbox_write";

const DESTRUCTIVE_ACTIONS = new Set<SensitiveAction>(["uninstall", "clear_data", "sandbox_write"]);

export function isSystemCriticalPackage(bundleId: string): boolean {
  const normalized = bundleId.trim().toLowerCase();
  if (SYSTEM_CRITICAL_EXACT.has(normalized)) return true;
  return SYSTEM_CRITICAL_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export interface GuardrailCheckInput {
  action: SensitiveAction;
  bundleId: string;
  allowedPackages: string[];
  confirmCrossPackage?: boolean;
}

export function evaluateGuardrail(input: GuardrailCheckInput): GuardrailDecision {
  const { action, bundleId, allowedPackages, confirmCrossPackage } = input;
  const trimmed = bundleId.trim();

  if (!trimmed) {
    return {
      allowed: false,
      level: "L2_SENSITIVE",
      reason: "bundleId / applicationId is required for this operation.",
    };
  }

  // Always block destructive actions on OS/system packages
  if (isSystemCriticalPackage(trimmed) && DESTRUCTIVE_ACTIONS.has(action)) {
    return {
      allowed: false,
      level: "L2_SENSITIVE",
      blockedPermanently: true,
      reason: `Blocked: destructive action '${action}' is permanently forbidden on system package '${trimmed}'.`,
    };
  }

  const normalizedAllowed = new Set(allowedPackages.map((p) => p.trim().toLowerCase()));
  const matchesProject =
    normalizedAllowed.has(trimmed.toLowerCase()) ||
    Array.from(normalizedAllowed).some(
      (allowed) => trimmed.toLowerCase().startsWith(`${allowed}.`),
    );

  // Non-destructive actions (launch, stop, restart, install, deeplink)
  if (!DESTRUCTIVE_ACTIONS.has(action)) {
    if (matchesProject || normalizedAllowed.size === 0) {
      return { allowed: true, level: "L1_PROJECT_WRITE" };
    }
    if (confirmCrossPackage) {
      return { allowed: true, level: "L2_SENSITIVE" };
    }
    return {
      allowed: false,
      level: "L2_SENSITIVE",
      requiresConfirmation: true,
      reason:
        `Package '${trimmed}' is outside detected project packages [${allowedPackages.join(", ")}]. ` +
        `Ask the user for confirmation and re-run with confirmCrossPackage=true, or add it to .mobdev.json allowedBundleIds.`,
    };
  }

  // Destructive actions (uninstall, clear_data, sandbox_write)
  if (matchesProject) {
    return { allowed: true, level: "L1_PROJECT_WRITE" };
  }

  if (confirmCrossPackage) {
    return { allowed: true, level: "L2_SENSITIVE" };
  }

  const level: GuardrailLevel = "L2_SENSITIVE";
  return {
    allowed: false,
    level,
    requiresConfirmation: true,
    reason:
      `Guardrail intercepted destructive action '${action}' on '${trimmed}' ` +
      `(detected project packages: ${allowedPackages.length > 0 ? allowedPackages.join(", ") : "none"}). ` +
      `Obtain explicit user confirmation and retry with confirmCrossPackage=true.`,
  };
}
