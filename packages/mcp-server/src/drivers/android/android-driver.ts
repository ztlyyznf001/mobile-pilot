import fs from "node:fs";
import path from "node:path";
import type {
  ConnectionType,
  DeeplinkResult,
  DeviceKind,
  DeviceState,
  DoctorCheckItem,
  InstallResult,
  LifecycleAction,
  LifecycleResult,
  MobileDevice,
  ScreenshotResult,
} from "@mobile-pilot/shared";
import { ensureDir, execBinaryCommand, execCommand, resolveExecutable } from "../../core/env.js";
import type { LaunchOptions, PlatformDriver } from "../types.js";

function classifyAndroidDevice(serial: string): { kind: DeviceKind; connection: ConnectionType } {
  if (serial.startsWith("emulator-")) {
    return { kind: "emulator", connection: "local" };
  }
  if (serial.includes(":") || serial.includes("_adb-tls-connect")) {
    return { kind: "physical", connection: "wifi" };
  }
  return { kind: "physical", connection: "usb" };
}

function mapAdbState(raw: string): DeviceState {
  switch (raw) {
    case "device":
      return "connected";
    case "unauthorized":
      return "unauthorized";
    case "offline":
      return "offline";
    default:
      return "unknown";
  }
}

export class AndroidDriver implements PlatformDriver {
  readonly platform = "android" as const;

  private async getProp(serial: string, prop: string): Promise<string | undefined> {
    const res = await execCommand("adb", ["-s", serial, "shell", "getprop", prop], {
      timeoutMs: 5_000,
    });
    const val = res.exitCode === 0 ? res.stdout.trim() : "";
    return val || undefined;
  }

  async listDevices(): Promise<MobileDevice[]> {
    const adb = resolveExecutable("adb");
    if (!adb) return [];

    const res = await execCommand(adb, ["devices", "-l"], { timeoutMs: 10_000 });
    if (res.exitCode !== 0) return [];

    const lines = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("List of devices") && !l.startsWith("*"));

    const devices = await Promise.all(
      lines.map(async (line): Promise<MobileDevice | null> => {
        const parts = line.split(/\s+/);
        const serial = parts[0];
        const rawState = parts[1];
        if (!serial || !rawState) return null;

        const { kind, connection } = classifyAndroidDevice(serial);
        const state = mapAdbState(rawState);
        const meta: Record<string, string> = {};
        for (const token of parts.slice(2)) {
          const idx = token.indexOf(":");
          if (idx > 0) {
            meta[token.slice(0, idx)] = token.slice(idx + 1);
          }
        }

        let model = meta.model?.replace(/_/g, " ");
        let osVersion: string | undefined;
        let abi: string | undefined;

        if (state === "connected") {
          const [marketName, propModel, release, cpuAbi] = await Promise.all([
            this.getProp(serial, "ro.product.marketname"),
            model ? Promise.resolve(model) : this.getProp(serial, "ro.product.model"),
            this.getProp(serial, "ro.build.version.release"),
            this.getProp(serial, "ro.product.cpu.abi"),
          ]);
          model = marketName || propModel || model;
          osVersion = release ? `Android ${release}` : undefined;
          abi = cpuAbi;
        }

        const degradedReasons: string[] = [];
        if (state === "unauthorized") {
          degradedReasons.push("Accept the USB debugging authorization prompt on the Android device");
        } else if (state === "offline") {
          degradedReasons.push("Device is offline — reconnect USB or run adb reconnect");
        }

        return {
          id: serial,
          udid: serial,
          platform: "android",
          kind,
          name: model ?? serial,
          model,
          osVersion,
          abi,
          connection,
          state: kind === "emulator" && state === "connected" ? "booted" : state,
          capabilities: {
            build: true,
            install: state === "connected",
            launch: state === "connected",
            logs: state === "connected",
            screenshot: state === "connected",
            uiAutomation: false,
            webview: state === "connected",
            sandbox: state === "connected",
            degradedReasons,
          },
        };
      }),
    );

    return devices.filter((d): d is MobileDevice => d !== null);
  }

  async doctorChecks(): Promise<DoctorCheckItem[]> {
    const checks: DoctorCheckItem[] = [];
    const adb = resolveExecutable("adb");

    if (!adb) {
      checks.push({
        id: "android.adb",
        category: "android",
        name: "Android Debug Bridge (adb)",
        status: "error",
        detail: "adb not found in PATH or ~/Library/Android/sdk/platform-tools",
        fixCommand: "brew install android-platform-tools",
      });
    } else {
      const ver = await execCommand(adb, ["version"], { timeoutMs: 5_000 });
      checks.push({
        id: "android.adb",
        category: "android",
        name: "Android Debug Bridge (adb)",
        status: ver.exitCode === 0 ? "ok" : "error",
        detail:
          ver.exitCode === 0
            ? `${ver.stdout.split("\n")[0]?.trim()} (${adb})`
            : ver.stderr.trim(),
      });
    }

    const scrcpy = resolveExecutable("scrcpy");
    checks.push({
      id: "android.scrcpy",
      category: "android",
      name: "scrcpy (optional frame accelerator)",
      status: scrcpy ? "ok" : "info",
      detail: scrcpy ? `Installed at ${scrcpy}` : "Not installed (adb screencap active)",
      fixCommand: scrcpy ? undefined : "brew install scrcpy",
    });

    const java = resolveExecutable("java");
    if (java) {
      const jver = await execCommand(java, ["-version"], { timeoutMs: 5_000 });
      const firstLine = (jver.stderr || jver.stdout).split("\n")[0]?.trim() ?? "available";
      checks.push({
        id: "android.java",
        category: "android",
        name: "JDK (Gradle builds)",
        status: jver.exitCode === 0 ? "ok" : "warn",
        detail: firstLine,
      });
    } else {
      checks.push({
        id: "android.java",
        category: "android",
        name: "JDK (Gradle builds)",
        status: "warn",
        detail: "java not found in PATH (needed for Gradle Android builds)",
        fixCommand: "brew install --cask zulu@17",
      });
    }

    const androidHome = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
    checks.push({
      id: "android.sdk",
      category: "android",
      name: "ANDROID_HOME / Android SDK",
      status: androidHome && fs.existsSync(androidHome) ? "ok" : "info",
      detail: androidHome
        ? `ANDROID_HOME=${androidHome}`
        : "ANDROID_HOME not explicitly set (will use ~/Library/Android/sdk if present)",
    });

    return checks;
  }

  async pairWifi(address: string, pairingCode: string): Promise<{ success: boolean; message: string }> {
    const res = await execCommand("adb", ["pair", address, pairingCode], { timeoutMs: 20_000 });
    return {
      success: res.exitCode === 0 && !res.stdout.toLowerCase().includes("failed"),
      message: (res.stdout || res.stderr).trim(),
    };
  }

  async connectWifi(address: string): Promise<{ success: boolean; message: string }> {
    const res = await execCommand("adb", ["connect", address], { timeoutMs: 15_000 });
    const out = (res.stdout || res.stderr).trim();
    return {
      success: res.exitCode === 0 && /connected to|already connected/i.test(out),
      message: out,
    };
  }

  async reversePort(
    deviceId: string,
    devicePort: number,
    hostPort: number,
  ): Promise<{ success: boolean; message: string }> {
    const res = await execCommand(
      "adb",
      ["-s", deviceId, "reverse", `tcp:${devicePort}`, `tcp:${hostPort}`],
      { timeoutMs: 10_000 },
    );
    return {
      success: res.exitCode === 0,
      message:
        res.exitCode === 0
          ? `Reversed device tcp:${devicePort} -> host tcp:${hostPort} on ${deviceId}`
          : (res.stderr || res.stdout).trim(),
    };
  }

  async installApp(
    device: MobileDevice,
    artifactPath: string,
    bundleId?: string,
  ): Promise<InstallResult> {
    const start = Date.now();
    if (!fs.existsSync(artifactPath)) {
      return {
        success: false,
        deviceId: device.id,
        platform: "android",
        artifactPath,
        bundleId,
        durationMs: 0,
        message: `APK not found: ${artifactPath}`,
      };
    }

    const res = await execCommand(
      "adb",
      ["-s", device.id, "install", "-r", "-t", "-g", artifactPath],
      { timeoutMs: 180_000 },
    );
    const out = `${res.stdout}\n${res.stderr}`.trim();
    const ok = res.exitCode === 0 && out.includes("Success");
    return {
      success: ok,
      deviceId: device.id,
      platform: "android",
      artifactPath,
      bundleId,
      durationMs: Date.now() - start,
      message: ok ? `Installed ${path.basename(artifactPath)} on ${device.name}` : out,
    };
  }

  async lifecycle(
    device: MobileDevice,
    bundleId: string,
    action: LifecycleAction,
    options?: LaunchOptions,
  ): Promise<LifecycleResult> {
    if (action === "restart") {
      await this.lifecycle(device, bundleId, "stop", options);
      return this.lifecycle(device, bundleId, "launch", options);
    }

    if (action === "launch") {
      const res = options?.activity
        ? await execCommand(
            "adb",
            ["-s", device.id, "shell", "am", "start", "-n", `${bundleId}/${options.activity}`],
            { timeoutMs: 20_000 },
          )
        : await execCommand(
            "adb",
            [
              "-s",
              device.id,
              "shell",
              "monkey",
              "-p",
              bundleId,
              "-c",
              "android.intent.category.LAUNCHER",
              "1",
            ],
            { timeoutMs: 20_000 },
          );

      const pidRes = await execCommand("adb", ["-s", device.id, "shell", "pidof", "-s", bundleId], {
        timeoutMs: 5_000,
      });
      const pid = /^\d+$/.test(pidRes.stdout.trim()) ? Number(pidRes.stdout.trim()) : undefined;

      return {
        success: res.exitCode === 0 && !res.stdout.includes("No activities found"),
        deviceId: device.id,
        platform: "android",
        bundleId,
        action,
        pid,
        message:
          res.exitCode === 0
            ? `Launched ${bundleId} on ${device.name}${pid ? ` (PID ${pid})` : ""}`
            : (res.stderr || res.stdout).trim(),
      };
    }

    if (action === "stop") {
      const res = await execCommand("adb", ["-s", device.id, "shell", "am", "force-stop", bundleId]);
      return {
        success: res.exitCode === 0,
        deviceId: device.id,
        platform: "android",
        bundleId,
        action,
        message: res.exitCode === 0 ? `Stopped ${bundleId}` : (res.stderr || res.stdout).trim(),
      };
    }

    if (action === "clear_data") {
      const res = await execCommand("adb", ["-s", device.id, "shell", "pm", "clear", bundleId]);
      const ok = res.exitCode === 0 && res.stdout.includes("Success");
      return {
        success: ok,
        deviceId: device.id,
        platform: "android",
        bundleId,
        action,
        message: ok ? `Cleared data for ${bundleId}` : (res.stderr || res.stdout).trim(),
      };
    }

    // uninstall
    const res = await execCommand("adb", ["-s", device.id, "uninstall", bundleId]);
    const ok = res.exitCode === 0 && res.stdout.includes("Success");
    return {
      success: ok,
      deviceId: device.id,
      platform: "android",
      bundleId,
      action,
      message: ok ? `Uninstalled ${bundleId}` : (res.stderr || res.stdout).trim(),
    };
  }

  async openDeeplink(
    device: MobileDevice,
    url: string,
    bundleId?: string,
  ): Promise<DeeplinkResult> {
    const args = [
      "-s",
      device.id,
      "shell",
      "am",
      "start",
      "-W",
      "-a",
      "android.intent.action.VIEW",
      "-d",
      url,
    ];
    if (bundleId) args.push(bundleId);

    const res = await execCommand("adb", args, { timeoutMs: 20_000 });
    const out = `${res.stdout}\n${res.stderr}`.trim();
    const ok = res.exitCode === 0 && !out.includes("Error:");
    return {
      success: ok,
      deviceId: device.id,
      platform: "android",
      url,
      message: ok ? `Opened ${url} on ${device.name}` : out,
    };
  }

  async takeScreenshot(device: MobileDevice, outputPath: string): Promise<ScreenshotResult> {
    ensureDir(path.dirname(outputPath));
    const res = await execBinaryCommand(
      "adb",
      ["-s", device.id, "exec-out", "screencap", "-p"],
      { timeoutMs: 15_000 },
    );

    const isPng =
      res.exitCode === 0 &&
      res.stdout.length > 8 &&
      res.stdout[0] === 0x89 &&
      res.stdout[1] === 0x50 &&
      res.stdout[2] === 0x4e &&
      res.stdout[3] === 0x47;

    if (!isPng) {
      return {
        success: false,
        deviceId: device.id,
        platform: "android",
        backend: "adb-screencap",
        message: res.stderr.trim() || "adb screencap did not return a valid PNG stream",
      };
    }

    fs.writeFileSync(outputPath, res.stdout);
    // Extract PNG dimensions from IHDR chunk (bytes 16..24)
    const width = res.stdout.length >= 24 ? res.stdout.readUInt32BE(16) : undefined;
    const height = res.stdout.length >= 24 ? res.stdout.readUInt32BE(20) : undefined;

    return {
      success: true,
      deviceId: device.id,
      platform: "android",
      filePath: outputPath,
      mimeType: "image/png",
      width,
      height,
      byteSize: res.stdout.length,
      backend: "adb-screencap",
      message: `Captured Android screenshot (${width ?? "?"}x${height ?? "?"}, ${res.stdout.length} bytes)`,
    };
  }
}
