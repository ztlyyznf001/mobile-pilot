import fs from "node:fs";
import path from "node:path";
import type { MobileDevice, PrepareTestResult } from "@mobile-pilot/shared";
import { ensureDir, execCommand } from "../core/env.js";
import { evaluateGuardrail } from "../core/guardrails.js";
import type { LogHub } from "../core/log-hub.js";
import { detectMobileProject } from "../core/project-detector.js";
import type { AndroidUiDriver } from "../drivers/android/android-ui.js";
import type { DeviceRegistry } from "../drivers/device-registry.js";
import type { UiAutomationService } from "./ui-automation.js";

export interface PrepareTestOptions {
  device: MobileDevice;
  workspaceRoot?: string;
  bundleId?: string;
  clearData?: boolean;
  permissions?: string[];
  userDefaults?: Record<string, string | number | boolean>;
  launchArgs?: string[];
  launchEnv?: Record<string, string>;
  deeplink?: string;
  waitIdle?: boolean;
  confirmCrossPackage?: boolean;
}

export class TestFixtureService {
  constructor(
    private readonly registry: DeviceRegistry,
    private readonly androidUi: AndroidUiDriver,
    private readonly ui: UiAutomationService,
    private readonly logHub: LogHub,
  ) {}

  async prepare(opts: PrepareTestOptions): Promise<PrepareTestResult> {
    const { device } = opts;
    const project = opts.workspaceRoot ? detectMobileProject(opts.workspaceRoot) : undefined;
    const bundleId =
      opts.bundleId ??
      (device.platform === "ios"
        ? project?.ios?.defaultBundleId
        : project?.android?.defaultApplicationId);

    if (!bundleId) {
      throw new Error("app_prepare_test requires 'bundleId' or 'workspaceRoot'.");
    }

    const actionToGuard = opts.clearData ? "clear_data" : "restart";
    const guard = evaluateGuardrail({
      action: actionToGuard,
      bundleId,
      allowedPackages: project?.allowedPackages ?? [],
      confirmCrossPackage: opts.confirmCrossPackage,
    });
    if (!guard.allowed) {
      throw new Error(guard.reason ?? "Blocked by guardrail");
    }

    const driver = this.registry.getDriver(device.platform);

    // 1. Stop running app
    await driver.lifecycle(device, bundleId, "stop").catch(() => {});

    // 2. Optional clean slate clearData
    let clearedData = false;
    if (opts.clearData) {
      const clr = await driver.lifecycle(device, bundleId, "clear_data");
      clearedData = clr.success;
    }

    // 3. Batch grant runtime permissions
    const permissionsGranted: string[] = [];
    const permissionsFailed: string[] = [];
    for (const perm of opts.permissions ?? []) {
      if (device.platform === "android") {
        const res = await this.androidUi.managePermission(device, bundleId, "grant", perm);
        if (res.success) permissionsGranted.push(perm);
        else permissionsFailed.push(`${perm}: ${res.message}`);
      } else if (device.kind === "simulator") {
        const res = await execCommand("xcrun", ["simctl", "privacy", device.id, "grant", perm, bundleId], {
          timeoutMs: 10_000,
        });
        if (res.exitCode === 0) permissionsGranted.push(perm);
        else permissionsFailed.push(`${perm}: ${(res.stderr || res.stdout).trim()}`);
      } else {
        permissionsFailed.push(`${perm}: physical iOS requires interactive alert acceptance`);
      }
    }

    // 4. Optional UserDefaults injection (iOS Simulator plist via /usr/bin/plutil)
    const prefsInjected: string[] = [];
    if (opts.userDefaults && Object.keys(opts.userDefaults).length > 0) {
      if (device.platform === "ios" && device.kind === "simulator") {
        const containerRes = await execCommand(
          "xcrun",
          ["simctl", "get_app_container", device.id, bundleId, "data"],
          { timeoutMs: 8_000 },
        );
        if (containerRes.exitCode === 0 && containerRes.stdout.trim()) {
          const prefsDir = ensureDir(path.join(containerRes.stdout.trim(), "Library", "Preferences"));
          const plistPath = path.join(prefsDir, `${bundleId}.plist`);
          if (!fs.existsSync(plistPath)) {
            await execCommand("/usr/bin/plutil", ["-create", "binary1", plistPath]);
          }
          for (const [k, v] of Object.entries(opts.userDefaults)) {
            const typeFlag =
              typeof v === "boolean"
                ? "-bool"
                : typeof v === "number"
                  ? Number.isInteger(v)
                    ? "-integer"
                    : "-float"
                  : "-string";
            const strVal = typeof v === "boolean" ? (v ? "YES" : "NO") : String(v);
            const r = await execCommand("/usr/bin/plutil", [
              "-replace",
              k,
              typeFlag,
              strVal,
              plistPath,
            ]);
            if (r.exitCode === 0) prefsInjected.push(`${k}=${strVal}`);
          }
        }
      }
    }

    // 5. Reset log cursor and launch app
    this.logHub.clearBuffer(device.id);
    const launchRes = await driver.lifecycle(device, bundleId, "launch", {
      args: opts.launchArgs,
      env: opts.launchEnv,
    });
    if (!launchRes.success) {
      throw new Error(`Launch failed during app_prepare_test: ${launchRes.message}`);
    }

    const logStart = await this.logHub.startCollector(device, {
      pid: launchRes.pid,
      processFilter: bundleId.split(".").at(-1),
      forceRestart: device.platform === "ios" && device.kind === "simulator",
    });

    // 6. Optional deep link jump directly to target test screen
    let deeplinkOpened: string | undefined;
    if (opts.deeplink) {
      await new Promise((r) => setTimeout(r, 600));
      const dl = await driver.openDeeplink(device, opts.deeplink, bundleId);
      if (dl.success) deeplinkOpened = opts.deeplink;
    }

    // 7. Optional wait for UI settle
    if (opts.waitIdle ?? true) {
      await this.ui.waitIdle(device, { timeoutMs: 4_500 }).catch(() => {});
    }

    const startupLogs = this.logHub.query(device, {
      minLevel: "error",
      limit: 10,
    });

    return {
      success: true,
      deviceId: device.id,
      platform: device.platform,
      bundleId,
      pid: launchRes.pid,
      clearedData,
      permissionsGranted,
      permissionsFailed,
      prefsInjected,
      deeplinkOpened,
      logCollectorActive: logStart.active,
      startupErrorCount: startupLogs.entries.length,
      startupErrors: startupLogs.entries.map((e) => `[${e.level}] ${e.message.slice(0, 180)}`),
      message:
        `Prepared ${bundleId} on ${device.name}` +
        `${clearedData ? " (cleared data)" : ""}` +
        `${permissionsGranted.length ? ` (granted: ${permissionsGranted.join(",")})` : ""}` +
        `${prefsInjected.length ? ` (prefs: ${prefsInjected.length})` : ""}` +
        `${deeplinkOpened ? ` -> ${deeplinkOpened}` : ""}`,
    };
  }
}
