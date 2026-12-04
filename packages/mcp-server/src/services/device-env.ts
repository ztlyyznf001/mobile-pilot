import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  DeviceEnvAction,
  DeviceEnvResult,
  MobileDevice,
} from "@mobile-pilot/shared";
import { execCommand } from "../core/env.js";
import type { DeviceRegistry } from "../drivers/device-registry.js";
import type { IosSidecarClient } from "../drivers/ios/sidecar-client.js";
import type { WdaManager } from "../drivers/ios/wda-manager.js";

const IOS_CONTENT_SIZES = [
  "extra-small",
  "small",
  "medium",
  "large",
  "extra-large",
  "extra-extra-large",
  "extra-extra-extra-large",
  "accessibility-medium",
  "accessibility-large",
  "accessibility-extra-large",
  "accessibility-extra-extra-large",
  "accessibility-extra-extra-extra-large",
] as const;

export function mapScaleToIosContentSize(scale?: number, category?: string): string {
  if (category && (IOS_CONTENT_SIZES as readonly string[]).includes(category)) {
    return category;
  }
  const s = scale ?? 1.0;
  if (s <= 0.82) return "extra-small";
  if (s <= 0.9) return "small";
  if (s <= 0.96) return "medium";
  if (s <= 1.05) return "large";
  if (s <= 1.18) return "extra-large";
  if (s <= 1.32) return "extra-extra-large";
  if (s <= 1.48) return "extra-extra-extra-large";
  if (s <= 1.65) return "accessibility-medium";
  if (s <= 1.85) return "accessibility-large";
  return "accessibility-extra-large";
}

export interface DeviceEnvParams {
  action: DeviceEnvAction;
  // appearance
  mode?: "dark" | "light" | "online" | "offline" | "override" | "clear";
  // location
  latitude?: number;
  longitude?: number;
  clear?: boolean;
  // status_bar
  time?: string;
  batteryLevel?: number;
  wifiBars?: number;
  cellularBars?: number;
  // push & background_foreground
  bundleId?: string;
  title?: string;
  body?: string;
  badge?: number;
  payload?: Record<string, unknown>;
  // biometric
  biometricKind?: "faceid" | "touchid";
  biometricOutcome?: "match" | "nonmatch" | "enroll" | "unenroll";
  // font_scale
  scale?: number;
  contentSizeCategory?: string;
  // background_foreground
  backgroundSeconds?: number;
}

export class DeviceEnvService {
  constructor(
    private readonly registry: DeviceRegistry,
    private readonly sidecar: IosSidecarClient,
    private readonly wda: WdaManager,
  ) {}

  async apply(device: MobileDevice, params: DeviceEnvParams): Promise<DeviceEnvResult> {
    switch (params.action) {
      case "appearance":
        return this.setAppearance(device, params.mode === "dark" ? "dark" : "light");
      case "location":
        return this.setLocation(device, {
          latitude: params.latitude,
          longitude: params.longitude,
          clear: params.clear || params.mode === "clear",
        });
      case "status_bar":
        return this.setStatusBar(device, {
          clear: params.clear || params.mode === "clear",
          time: params.time ?? "9:41",
          batteryLevel: params.batteryLevel ?? 100,
          wifiBars: params.wifiBars ?? 3,
          cellularBars: params.cellularBars ?? 4,
        });
      case "push":
        return this.sendPush(device, {
          bundleId: params.bundleId,
          title: params.title ?? "Mobile Pilot Notification",
          body: params.body ?? "Simulated push notification payload",
          badge: params.badge,
          payload: params.payload,
        });
      case "biometric":
        return this.triggerBiometric(device, {
          kind: params.biometricKind ?? "faceid",
          outcome: params.biometricOutcome ?? "match",
        });
      case "font_scale":
        return this.setFontScale(device, params.scale, params.contentSizeCategory);
      case "background_foreground":
        return this.cycleBackgroundForeground(
          device,
          params.bundleId,
          params.backgroundSeconds ?? 2,
        );
      case "network_mode":
        return this.setNetworkMode(device, params.mode === "offline" ? "offline" : "online");
    }
  }

  private async setAppearance(
    device: MobileDevice,
    mode: "dark" | "light",
  ): Promise<DeviceEnvResult> {
    if (device.platform === "android") {
      const res = await execCommand("adb", [
        "-s",
        device.id,
        "shell",
        "cmd",
        "uimode",
        "night",
        mode === "dark" ? "yes" : "no",
      ]);
      return {
        success: res.exitCode === 0,
        deviceId: device.id,
        platform: "android",
        action: "appearance",
        backend: "adb-uimode",
        detail: { mode },
        message:
          res.exitCode === 0
            ? `Switched Android appearance to ${mode} mode`
            : (res.stderr || res.stdout).trim(),
      };
    }

    if (device.kind !== "simulator") {
      return {
        success: false,
        deviceId: device.id,
        platform: "ios",
        action: "appearance",
        backend: "ios-physical",
        message:
          "Programmatic dark/light toggle is supported on iOS Simulator (`simctl ui appearance`) and Android. On physical iOS devices, toggle via Control Center or Settings -> Display & Brightness.",
      };
    }

    const res = await execCommand("xcrun", ["simctl", "ui", device.id, "appearance", mode]);
    return {
      success: res.exitCode === 0,
      deviceId: device.id,
      platform: "ios",
      action: "appearance",
      backend: "simctl-ui",
      detail: { mode },
      message:
        res.exitCode === 0
          ? `Switched iOS Simulator appearance to ${mode} mode`
          : (res.stderr || res.stdout).trim(),
    };
  }

  private async setLocation(
    device: MobileDevice,
    opts: { latitude?: number; longitude?: number; clear?: boolean },
  ): Promise<DeviceEnvResult> {
    if (!opts.clear && (opts.latitude === undefined || opts.longitude === undefined)) {
      return {
        success: false,
        deviceId: device.id,
        platform: device.platform,
        action: "location",
        backend: "validation",
        message: "location requires 'latitude' and 'longitude' (or clear=true).",
      };
    }

    if (device.platform === "ios" && device.kind === "simulator") {
      const args = opts.clear
        ? ["simctl", "location", device.id, "clear"]
        : ["simctl", "location", device.id, "set", `${opts.latitude},${opts.longitude}`];
      const res = await execCommand("xcrun", args);
      return {
        success: res.exitCode === 0,
        deviceId: device.id,
        platform: "ios",
        action: "location",
        backend: "simctl-location",
        detail: opts,
        message:
          res.exitCode === 0
            ? opts.clear
              ? "Cleared simulated iOS Simulator location"
              : `Set iOS Simulator location to (${opts.latitude}, ${opts.longitude})`
            : (res.stderr || res.stdout).trim(),
      };
    }

    if (device.platform === "ios" && device.kind === "physical") {
      try {
        const res = await this.sidecar.simulateLocation(device.udid ?? device.id, opts);
        return {
          success: res.success,
          deviceId: device.id,
          platform: "ios",
          action: "location",
          backend: res.backend,
          detail: opts,
          message: opts.clear
            ? "Cleared physical iOS simulated location"
            : `Set physical iOS location to (${opts.latitude}, ${opts.longitude}) via ${res.backend}`,
        };
      } catch (err) {
        return {
          success: false,
          deviceId: device.id,
          platform: "ios",
          action: "location",
          backend: "pymobiledevice3-sidecar",
          message: `Physical iOS location simulation failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    // Android Emulator supports `adb emu geo fix <lon> <lat>`
    if (device.kind === "emulator" && !opts.clear) {
      const res = await execCommand("adb", [
        "-s",
        device.id,
        "emu",
        "geo",
        "fix",
        String(opts.longitude),
        String(opts.latitude),
      ]);
      return {
        success: res.exitCode === 0,
        deviceId: device.id,
        platform: "android",
        action: "location",
        backend: "adb-emu-geo",
        detail: opts,
        message:
          res.exitCode === 0
            ? `Set Android Emulator GPS to (${opts.latitude}, ${opts.longitude})`
            : (res.stderr || res.stdout).trim(),
      };
    }

    return {
      success: false,
      deviceId: device.id,
      platform: "android",
      action: "location",
      backend: "android-physical",
      message:
        "On physical Android devices, GPS mocking requires enabling a mock location app in Developer Options -> Select mock location app (Android Emulator supports `adb emu geo fix` directly).",
    };
  }

  private async setStatusBar(
    device: MobileDevice,
    opts: { clear: boolean; time: string; batteryLevel: number; wifiBars: number; cellularBars: number },
  ): Promise<DeviceEnvResult> {
    if (device.platform === "ios" && device.kind === "simulator") {
      const args = opts.clear
        ? ["simctl", "status_bar", device.id, "clear"]
        : [
            "simctl",
            "status_bar",
            device.id,
            "override",
            "--time",
            opts.time,
            "--dataNetwork",
            "wifi",
            "--wifiMode",
            "active",
            "--wifiBars",
            String(Math.min(Math.max(opts.wifiBars, 0), 3)),
            "--cellularMode",
            "active",
            "--cellularBars",
            String(Math.min(Math.max(opts.cellularBars, 0), 4)),
            "--batteryState",
            "charged",
            "--batteryLevel",
            String(Math.min(Math.max(opts.batteryLevel, 0), 100)),
          ];
      const res = await execCommand("xcrun", args);
      return {
        success: res.exitCode === 0,
        deviceId: device.id,
        platform: "ios",
        action: "status_bar",
        backend: "simctl-status-bar",
        detail: opts,
        message:
          res.exitCode === 0
            ? opts.clear
              ? "Cleared iOS Simulator status bar override"
              : `Locked iOS Simulator status bar (${opts.time}, ${opts.batteryLevel}% battery, full Wi-Fi)`
            : (res.stderr || res.stdout).trim(),
      };
    }

    if (device.platform === "android") {
      if (opts.clear) {
        const res = await execCommand("adb", [
          "-s",
          device.id,
          "shell",
          "am",
          "broadcast",
          "-a",
          "com.android.systemui.demo",
          "-e",
          "command",
          "exit",
        ]);
        return {
          success: res.exitCode === 0,
          deviceId: device.id,
          platform: "android",
          action: "status_bar",
          backend: "adb-sysui-demo",
          message:
            res.exitCode === 0
              ? "Exited Android SystemUI Demo status bar mode"
              : (res.stderr || res.stdout).trim(),
        };
      }

      const hhmm = opts.time.replace(":", "").padStart(4, "0").slice(0, 4);
      await execCommand("adb", ["-s", device.id, "shell", "settings", "put", "global", "sysui_demo_allowed", "1"]);
      await execCommand("adb", ["-s", device.id, "shell", "am", "broadcast", "-a", "com.android.systemui.demo", "-e", "command", "enter"]);
      await execCommand("adb", ["-s", device.id, "shell", "am", "broadcast", "-a", "com.android.systemui.demo", "-e", "command", "clock", "-e", "hhmm", hhmm]);
      await execCommand("adb", ["-s", device.id, "shell", "am", "broadcast", "-a", "com.android.systemui.demo", "-e", "command", "battery", "-e", "plugged", "false", "-e", "level", String(opts.batteryLevel)]);
      await execCommand("adb", ["-s", device.id, "shell", "am", "broadcast", "-a", "com.android.systemui.demo", "-e", "command", "network", "-e", "wifi", "show", "-e", "level", "4"]);
      return {
        success: true,
        deviceId: device.id,
        platform: "android",
        action: "status_bar",
        backend: "adb-sysui-demo",
        detail: opts,
        message: `Enabled Android SystemUI Demo status bar (${opts.time}, ${opts.batteryLevel}% battery)`,
      };
    }

    return {
      success: false,
      deviceId: device.id,
      platform: "ios",
      action: "status_bar",
      backend: "ios-physical",
      message: "Status bar override is supported on iOS Simulator and Android.",
    };
  }

  private async sendPush(
    device: MobileDevice,
    opts: {
      bundleId?: string;
      title: string;
      body: string;
      badge?: number;
      payload?: Record<string, unknown>;
    },
  ): Promise<DeviceEnvResult> {
    if (device.platform !== "ios" || device.kind !== "simulator") {
      return {
        success: false,
        deviceId: device.id,
        platform: device.platform,
        action: "push",
        backend: "unsupported",
        message:
          "Direct local APNs push injection (`simctl push`) is supported on iOS Simulator. On Android/physical iOS, trigger via backend FCM/APNs or app_deeplink.",
      };
    }
    if (!opts.bundleId) {
      return {
        success: false,
        deviceId: device.id,
        platform: "ios",
        action: "push",
        backend: "simctl-push",
        message: "push requires 'bundleId' (or 'workspaceRoot').",
      };
    }

    const apnsPayload = {
      aps: {
        alert: { title: opts.title, body: opts.body },
        sound: "default",
        ...(opts.badge !== undefined ? { badge: opts.badge } : {}),
      },
      ...(opts.payload ?? {}),
    };
    const tmpFile = path.join(os.tmpdir(), `mp-push-${process.pid}-${Date.now()}.apns`);
    fs.writeFileSync(tmpFile, JSON.stringify(apnsPayload, null, 2), "utf8");
    try {
      const res = await execCommand("xcrun", ["simctl", "push", device.id, opts.bundleId, tmpFile]);
      return {
        success: res.exitCode === 0,
        deviceId: device.id,
        platform: "ios",
        action: "push",
        backend: "simctl-push",
        detail: { bundleId: opts.bundleId, payload: apnsPayload },
        message:
          res.exitCode === 0
            ? `Sent simulated APNs push ("${opts.title}") to ${opts.bundleId}`
            : (res.stderr || res.stdout).trim(),
      };
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }
  }

  private async triggerBiometric(
    device: MobileDevice,
    opts: { kind: "faceid" | "touchid"; outcome: "match" | "nonmatch" | "enroll" | "unenroll" },
  ): Promise<DeviceEnvResult> {
    if (device.platform === "ios" && device.kind === "simulator") {
      if (opts.outcome === "enroll" || opts.outcome === "unenroll") {
        const val = opts.outcome === "enroll" ? "1" : "0";
        const key =
          opts.kind === "faceid"
            ? "com.apple.BiometricKit_Sim.pearl.enrolled"
            : "com.apple.BiometricKit_Sim.fingerTouch.enrolled";
        const res = await execCommand("xcrun", [
          "simctl",
          "spawn",
          device.id,
          "notifyutil",
          "-s",
          key,
          val,
        ]);
        await execCommand("xcrun", [
          "simctl",
          "spawn",
          device.id,
          "notifyutil",
          "-p",
          "com.apple.BiometricKit_Sim.enrollmentChanged",
        ]);
        return {
          success: res.exitCode === 0,
          deviceId: device.id,
          platform: "ios",
          action: "biometric",
          backend: "simctl-notifyutil",
          detail: opts,
          message:
            res.exitCode === 0
              ? `Updated iOS Simulator ${opts.kind} enrollment (${opts.outcome})`
              : (res.stderr || res.stdout).trim(),
        };
      }

      const eventKey =
        opts.kind === "faceid"
          ? opts.outcome === "match"
            ? "com.apple.BiometricKit_Sim.pearl.match"
            : "com.apple.BiometricKit_Sim.pearl.nomatch"
          : opts.outcome === "match"
            ? "com.apple.BiometricKit_Sim.fingerTouch.match"
            : "com.apple.BiometricKit_Sim.fingerTouch.nomatch";

      const res = await execCommand("xcrun", ["simctl", "spawn", device.id, "notifyutil", "-p", eventKey]);
      return {
        success: res.exitCode === 0,
        deviceId: device.id,
        platform: "ios",
        action: "biometric",
        backend: "simctl-notifyutil",
        detail: { ...opts, eventKey },
        message:
          res.exitCode === 0
            ? `Triggered iOS Simulator ${opts.kind} ${opts.outcome}`
            : (res.stderr || res.stdout).trim(),
      };
    }

    if (device.platform === "android" && device.kind === "emulator") {
      const fingerId = opts.outcome === "match" ? "1" : "2";
      const res = await execCommand("adb", ["-s", device.id, "emu", "finger", "touch", fingerId]);
      return {
        success: res.exitCode === 0,
        deviceId: device.id,
        platform: "android",
        action: "biometric",
        backend: "adb-emu-finger",
        detail: { ...opts, fingerId },
        message:
          res.exitCode === 0
            ? `Simulated Android Emulator fingerprint touch (fingerId=${fingerId})`
            : (res.stderr || res.stdout).trim(),
      };
    }

    return {
      success: false,
      deviceId: device.id,
      platform: device.platform,
      action: "biometric",
      backend: "physical-unsupported",
      message: "Biometric simulation is only available on iOS Simulator and Android Emulator (physical Secure Enclave / TEE cannot be spoofed).",
    };
  }

  private async setFontScale(
    device: MobileDevice,
    scale?: number,
    category?: string,
  ): Promise<DeviceEnvResult> {
    if (device.platform === "android") {
      const val = Math.min(Math.max(scale ?? 1.0, 0.7), 2.5);
      const res = await execCommand("adb", [
        "-s",
        device.id,
        "shell",
        "settings",
        "put",
        "system",
        "font_scale",
        String(val),
      ]);
      return {
        success: res.exitCode === 0,
        deviceId: device.id,
        platform: "android",
        action: "font_scale",
        backend: "adb-settings",
        detail: { scale: val },
        message:
          res.exitCode === 0
            ? `Set Android font_scale to ${val}`
            : (res.stderr || res.stdout).trim(),
      };
    }

    if (device.kind !== "simulator") {
      return {
        success: false,
        deviceId: device.id,
        platform: "ios",
        action: "font_scale",
        backend: "ios-physical",
        message: "Dynamic Type content_size override is supported on iOS Simulator and Android.",
      };
    }

    const mapped = mapScaleToIosContentSize(scale, category);
    const res = await execCommand("xcrun", ["simctl", "ui", device.id, "content_size", mapped]);
    return {
      success: res.exitCode === 0,
      deviceId: device.id,
      platform: "ios",
      action: "font_scale",
      backend: "simctl-ui",
      detail: { scale, contentSizeCategory: mapped },
      message:
        res.exitCode === 0
          ? `Set iOS Simulator Dynamic Type content_size to '${mapped}'`
          : (res.stderr || res.stdout).trim(),
    };
  }

  private async cycleBackgroundForeground(
    device: MobileDevice,
    bundleId: string | undefined,
    backgroundSeconds: number,
  ): Promise<DeviceEnvResult> {
    if (!bundleId) {
      return {
        success: false,
        deviceId: device.id,
        platform: device.platform,
        action: "background_foreground",
        backend: "validation",
        message: "background_foreground requires 'bundleId' (or 'workspaceRoot').",
      };
    }

    const waitMs = Math.min(Math.max(Math.round(backgroundSeconds * 1000), 500), 20_000);

    if (device.platform === "android") {
      await execCommand("adb", ["-s", device.id, "shell", "input", "keyevent", "KEYCODE_HOME"]);
      await new Promise((r) => setTimeout(r, waitMs));
      const res = await this.registry.android.lifecycle(device, bundleId, "launch");
      return {
        success: res.success,
        deviceId: device.id,
        platform: "android",
        action: "background_foreground",
        backend: "adb-home-resume",
        detail: { bundleId, backgroundMs: waitMs },
        message: res.success
          ? `Sent ${bundleId} to background for ${waitMs}ms and resumed foreground`
          : res.message,
      };
    }

    // iOS: prefer WDA homescreen; fallback to simctl open SpringBoard / Home
    const wdaStatus = await this.wda.checkStatus(device);
    if (wdaStatus.ready) {
      await this.wda.pressKey(device, "home");
    } else if (device.kind === "simulator") {
      // Launch Preferences briefly to background target app when WDA is off
      await execCommand("xcrun", ["simctl", "launch", device.id, "com.apple.Preferences"]);
    } else {
      return {
        success: false,
        deviceId: device.id,
        platform: "ios",
        action: "background_foreground",
        backend: "ios-wda-required",
        message: "Physical iOS background_foreground requires WDA running (start via ios_wda_start).",
      };
    }

    await new Promise((r) => setTimeout(r, waitMs));

    // Resume without killing the running app process
    if (device.kind === "simulator") {
      const res = await execCommand("xcrun", ["simctl", "launch", device.id, bundleId]);
      return {
        success: res.exitCode === 0,
        deviceId: device.id,
        platform: "ios",
        action: "background_foreground",
        backend: wdaStatus.ready ? "wda-home+simctl-resume" : "simctl-resume",
        detail: { bundleId, backgroundMs: waitMs },
        message:
          res.exitCode === 0
            ? `Sent ${bundleId} to background for ${waitMs}ms and resumed foreground`
            : (res.stderr || res.stdout).trim(),
      };
    }

    const res = await execCommand("xcrun", [
      "devicectl",
      "device",
      "process",
      "launch",
      "--device",
      device.id,
      bundleId,
    ]);
    return {
      success: res.exitCode === 0,
      deviceId: device.id,
      platform: "ios",
      action: "background_foreground",
      backend: "wda-home+devicectl-resume",
      detail: { bundleId, backgroundMs: waitMs },
      message:
        res.exitCode === 0
          ? `Sent ${bundleId} to background for ${waitMs}ms and resumed foreground`
          : (res.stderr || res.stdout).trim(),
    };
  }

  private async setNetworkMode(
    device: MobileDevice,
    mode: "online" | "offline",
  ): Promise<DeviceEnvResult> {
    if (device.platform === "android") {
      const flag = mode === "online" ? "enable" : "disable";
      const [wifi, data] = await Promise.all([
        execCommand("adb", ["-s", device.id, "shell", "svc", "wifi", flag]),
        execCommand("adb", ["-s", device.id, "shell", "svc", "data", flag]),
      ]);
      const ok = wifi.exitCode === 0 || data.exitCode === 0;
      return {
        success: ok,
        deviceId: device.id,
        platform: "android",
        action: "network_mode",
        backend: "adb-svc-net",
        detail: { mode },
        message: ok
          ? `Set Android Wi-Fi & mobile data to ${mode}`
          : `${wifi.stderr} ${data.stderr}`.trim(),
      };
    }

    return {
      success: false,
      deviceId: device.id,
      platform: "ios",
      action: "network_mode",
      backend: "ios-hint",
      message:
        "iOS Simulator shares the Mac's network interface and physical iOS blocks toggling radios via CLI. Use net_mock(action='add_rule', urlPattern='.*', abort=true) or delayMs to simulate offline/timeout faults cleanly without disconnecting your Mac.",
    };
  }
}
