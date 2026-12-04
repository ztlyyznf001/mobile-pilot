import { describe, expect, it } from "vitest";
import { evaluateGuardrail, isSystemCriticalPackage } from "../src/core/guardrails.js";

describe("guardrails", () => {
  it("permanently blocks destructive actions on system packages even with confirmCrossPackage", () => {
    expect(isSystemCriticalPackage("com.apple.Preferences")).toBe(true);
    expect(isSystemCriticalPackage("com.android.systemui")).toBe(true);

    const res = evaluateGuardrail({
      action: "uninstall",
      bundleId: "com.android.systemui",
      allowedPackages: ["com.android.systemui"],
      confirmCrossPackage: true,
    });
    expect(res.allowed).toBe(false);
    expect(res.blockedPermanently).toBe(true);
  });

  it("allows project-scoped destructive actions automatically", () => {
    const res = evaluateGuardrail({
      action: "clear_data",
      bundleId: "com.echo.demo.debug",
      allowedPackages: ["com.echo.demo"],
    });
    expect(res.allowed).toBe(true);
    expect(res.level).toBe("L1_PROJECT_WRITE");
  });

  it("intercepts cross-package uninstall unless confirmed", () => {
    const denied = evaluateGuardrail({
      action: "uninstall",
      bundleId: "com.tencent.mm",
      allowedPackages: ["com.echo.demo"],
    });
    expect(denied.allowed).toBe(false);
    expect(denied.requiresConfirmation).toBe(true);

    const approved = evaluateGuardrail({
      action: "uninstall",
      bundleId: "com.tencent.mm",
      allowedPackages: ["com.echo.demo"],
      confirmCrossPackage: true,
    });
    expect(approved.allowed).toBe(true);
  });
});
