import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ConnectionType,
  DeeplinkResult,
  DeviceState,
  DoctorCheckItem,
  InstallResult,
  LifecycleAction,
  LifecycleResult,
  MobileDevice,
  ScreenshotResult,
  SidecarCapabilities,
} from "@mobile-pilot/shared";
import { ensureDir, execCommand, resolveExecutable } from "../../core/env.js";
import type { LaunchOptions, PlatformDriver } from "../types.js";
import type { IosSidecarClient } from "./sidecar-client.js";

interface DevicectlDevice {
  identifier?: string;
  deviceProperties?: {
    name?: string;
    osVersionNumber?: string;
    developerModeStatus?: string;
    ddiServicesAvailable?: boolean;
  };
  hardwareProperties?: {
    udid?: string;
    marketingName?: string;
    productType?: string;
    platform?: string;
    reality?: string;
    cpuType?: { name?: string };
  };
  connectionProperties?: {
    transportType?: string;
    tunnelState?: string;
    pairingState?: string;
  };
}

interface SimctlDevice {
  udid: string;
  name: string;
  state: string;
  isAvailable?: boolean;
  deviceTypeIdentifier?: string;
}

export function isPhysicalDevicectlDevice(d: DevicectlDevice): boolean {
  const reality = (d.hardwareProperties?.reality ?? "").toLowerCase();
  if (reality === "simulated" || reality === "virtual") return false;
  const transport = (d.connectionProperties?.transportType ?? "").toLowerCase();
  if (transport === "samemachine") return false;
  const platform = (d.hardwareProperties?.platform ?? "iOS").toLowerCase();
  return platform === "ios" || platform === "ipados";
}

function mapConnectionType(raw?: string): ConnectionType {
  const val = (raw ?? "").toLowerCase();
  if (val.includes("wired") || val.includes("usb")) return "usb";
  if (val.includes("localnetwork") || val.includes("wifi") || val.includes("network")) return "wifi";
  return "unknown";
}

function mapDevicectlState(conn?: DevicectlDevice["connectionProperties"]): DeviceState {
  const tunnel = (conn?.tunnelState ?? "").toLowerCase();
  const pairing = (conn?.pairingState ?? "").toLowerCase();
  if (tunnel === "connected") return "connected";
  if (pairing === "paired" && (tunnel === "disconnected" || tunnel === "unavailable")) {
    return "paired_unconnected";
  }
  if (pairing === "unpaired") return "unauthorized";
  return tunnel ? "unknown" : "connected";
}

function parseSimRuntimeVersion(runtimeKey: string): string | undefined {
  // Example: com.apple.CoreSimulator.SimRuntime.iOS-18-2
  const match = runtimeKey.match(/SimRuntime\.iOS-(\d+)-(\d+)(?:-(\d+))?/i);
  if (!match) return undefined;
  return [match[1], match[2], match[3]].filter(Boolean).join(".");
}

export class IosDriver implements PlatformDriver {
  readonly platform = "ios" as const;
  private devicectlBackoffUntil = 0;

  constructor(private readonly sidecar: IosSidecarClient) {}

  private async fetchRawPhysicalDevices(): Promise<DevicectlDevice[]> {
    if (Date.now() < this.devicectlBackoffUntil) {
      return [];
    }
    const tmpFile = path.join(
      os.tmpdir(),
      `mobile-pilot-devicectl-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.json`,
    );
    try {
      const res = await execCommand(
        "xcrun",
        ["devicectl", "list", "devices", "--json-output", tmpFile],
        { timeoutMs: 4_000 },
      );
      if (res.timedOut) {
        // Back off briefly when CoreDevice daemon is unreachable (e.g. restricted sandbox)
        this.devicectlBackoffUntil = Date.now() + 15_000;
        return [];
      }
      if (res.exitCode !== 0 || !fs.existsSync(tmpFile)) {
        return [];
      }
      const parsed = JSON.parse(fs.readFileSync(tmpFile, "utf8")) as {
        result?: { devices?: DevicectlDevice[] };
      };
      return (parsed.result?.devices ?? []).filter(isPhysicalDevicectlDevice);
    } catch {
      return [];
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }
  }

  async listPhysicalDevices(sidecarCaps?: SidecarCapabilities | null): Promise<MobileDevice[]> {
    const rawDevices = await this.fetchRawPhysicalDevices();
    if (rawDevices.length === 0) return [];

    let effectiveCaps = sidecarCaps;
    if (effectiveCaps === undefined) {
      try {
        effectiveCaps = await this.sidecar.getCapabilities();
      } catch {
        effectiveCaps = null;
      }
    }
    return this.mapPhysicalDevices(rawDevices, effectiveCaps);
  }

  private mapPhysicalDevices(
    rawDevices: DevicectlDevice[],
    sidecarCaps: SidecarCapabilities | null,
  ): MobileDevice[] {
    const tunnelUdids = new Set((sidecarCaps?.tunnelDevices ?? []).map((d) => d.udid));
    const devices: MobileDevice[] = [];
    for (const d of rawDevices) {
      const udid = d.hardwareProperties?.udid ?? d.identifier ?? "";
      if (!udid) continue;

      const state = mapDevicectlState(d.connectionProperties);
      const degradedReasons: string[] = [];

      if (d.deviceProperties?.developerModeStatus === "disabled") {
        degradedReasons.push("iOS Developer Mode is disabled on device");
      }
      const hasTunnel = tunnelUdids.has(udid);
      if (!sidecarCaps?.pymobiledevice3Installed) {
        degradedReasons.push("pymobiledevice3 not installed (syslog/physical screenshot limited)");
      } else if (!hasTunnel) {
        degradedReasons.push("pymobiledevice3 tunneld not active for iOS 17+ DVT/syslog");
      }

      devices.push({
        id: udid,
        udid,
        platform: "ios",
        kind: "physical",
        name: d.deviceProperties?.name ?? d.hardwareProperties?.marketingName ?? udid,
        model: d.hardwareProperties?.marketingName ?? d.hardwareProperties?.productType,
        osVersion: d.deviceProperties?.osVersionNumber,
        abi: d.hardwareProperties?.cpuType?.name ?? "arm64",
        connection: mapConnectionType(d.connectionProperties?.transportType),
        state,
        capabilities: {
          build: true,
          install: state === "connected",
          launch: state === "connected",
          logs: state === "connected",
          screenshot: Boolean(sidecarCaps?.pymobiledevice3Installed && hasTunnel),
          uiAutomation: false,
          webview: Boolean(sidecarCaps?.pymobiledevice3Installed && hasTunnel),
          sandbox: state === "connected",
          degradedReasons,
        },
      });
    }
    return devices;
  }

  async listSimulators(): Promise<MobileDevice[]> {
    // Query only booted simulators (2x faster and ~10x smaller JSON than 'available')
    const res = await execCommand("xcrun", ["simctl", "list", "devices", "booted", "--json"], {
      timeoutMs: 5_000,
    });
    if (res.exitCode !== 0) return [];
    try {
      const parsed = JSON.parse(res.stdout) as { devices?: Record<string, SimctlDevice[]> };
      const devices: MobileDevice[] = [];
      for (const [runtime, list] of Object.entries(parsed.devices ?? {})) {
        if (!runtime.includes("SimRuntime.iOS")) continue;
        const osVersion = parseSimRuntimeVersion(runtime);
        for (const sim of list) {
          if (sim.isAvailable === false) continue;
          if (sim.state.toLowerCase() !== "booted") continue;
          devices.push({
            id: sim.udid,
            udid: sim.udid,
            platform: "ios",
            kind: "simulator",
            name: sim.name,
            model: sim.name,
            osVersion,
            abi: process.arch === "arm64" ? "arm64" : "x86_64",
            connection: "local",
            state: "booted",
            capabilities: {
              build: true,
              install: true,
              launch: true,
              logs: true,
              screenshot: true,
              uiAutomation: false,
              webview: false,
              sandbox: true,
              degradedReasons: [],
            },
          });
        }
      }
      return devices;
    } catch {
      return [];
    }
  }

  async listDevices(): Promise<MobileDevice[]> {
    // Run physical + simulator discovery immediately in parallel; only touch Python sidecar if physical iOS devices exist
    const [rawPhysical, simulators] = await Promise.all([
      this.fetchRawPhysicalDevices(),
      this.listSimulators(),
    ]);
    let physical: MobileDevice[] = [];
    if (rawPhysical.length > 0) {
      let sidecarCaps: SidecarCapabilities | null = null;
      try {
        sidecarCaps = await this.sidecar.getCapabilities();
      } catch {
        sidecarCaps = null;
      }
      physical = this.mapPhysicalDevices(rawPhysical, sidecarCaps);
    }
    const simIds = new Set(simulators.map((s) => s.id));
    const filteredPhysical = physical.filter((p) => !simIds.has(p.id));
    return [...filteredPhysical, ...simulators];
  }

  async doctorChecks(): Promise<DoctorCheckItem[]> {
    const [xcodeRes, devicectlRes, devicectlPath, signRes, sidecarResult] = await Promise.all([
      execCommand("xcodebuild", ["-version"], { timeoutMs: 6_000 }),
      execCommand("xcrun", ["devicectl", "--help"], { timeoutMs: 5_000 }),
      execCommand("xcrun", ["-f", "devicectl"], { timeoutMs: 4_000 }),
      execCommand("security", ["find-identity", "-v", "-p", "codesigning"], { timeoutMs: 5_000 }),
      this.sidecar
        .getCapabilities(true)
        .then((caps) => ({ ok: true as const, caps }))
        .catch((err) => ({ ok: false as const, err })),
    ]);

    const checks: DoctorCheckItem[] = [];

    if (xcodeRes.exitCode === 0) {
      checks.push({
        id: "ios.xcode",
        category: "ios",
        name: "Xcode & xcodebuild",
        status: "ok",
        detail: xcodeRes.stdout.trim().replace(/\n/g, " / "),
      });
    } else {
      checks.push({
        id: "ios.xcode",
        category: "ios",
        name: "Xcode & xcodebuild",
        status: "error",
        detail: xcodeRes.stderr.trim() || "xcodebuild unavailable",
        fixCommand: "xcode-select --install",
      });
    }

    checks.push({
      id: "ios.devicectl",
      category: "ios",
      name: "CoreDevice (xcrun devicectl)",
      status: devicectlRes.exitCode === 0 ? "ok" : "error",
      detail:
        devicectlRes.exitCode === 0
          ? `Available (${devicectlPath.stdout.trim() || "ready"})`
          : devicectlRes.stderr.trim() || "devicectl unavailable (requires Xcode 15+)",
    });

    const certLines = signRes.stdout
      .split("\n")
      .filter((l) => l.includes("Apple Development") || l.includes("iPhone Developer"));
    checks.push({
      id: "ios.codesign",
      category: "ios",
      name: "Apple Development Signing Identities",
      status: certLines.length > 0 ? "ok" : "warn",
      detail:
        certLines.length > 0
          ? `Found ${certLines.length} signing identity(ies)`
          : "No Apple Development certificate found in keychain (needed for physical device builds & WDA)",
      fixHint: "Open Xcode -> Settings -> Accounts -> Manage Certificates to add an Apple Development cert.",
    });

    const xcbeautify = resolveExecutable("xcbeautify");
    checks.push({
      id: "ios.xcbeautify",
      category: "ios",
      name: "xcbeautify (optional)",
      status: xcbeautify ? "ok" : "info",
      detail: xcbeautify
        ? `Installed at ${xcbeautify}`
        : "Not installed (built-in Xcode diagnostic parser is active)",
      fixCommand: xcbeautify ? undefined : "brew install xcbeautify",
    });

    // Sidecar checks
    if (sidecarResult.ok) {
      const caps = sidecarResult.caps;
      checks.push({
        id: "sidecar.python",
        category: "sidecar",
        name: "iOS Python Sidecar",
        status: caps.pymobiledevice3Installed ? "ok" : "warn",
        detail: caps.pymobiledevice3Installed
          ? `Python ${caps.pythonVersion}, pymobiledevice3 ${caps.pymobiledevice3Version}`
          : `Python ${caps.pythonVersion} running, but pymobiledevice3 is NOT installed yet`,
        fixCommand: caps.pymobiledevice3Installed
          ? undefined
          : this.sidecar.syncCommand,
      });

      checks.push({
        id: "sidecar.tunneld",
        category: "sidecar",
        name: "iOS 17+ RSD Tunnel (pymobiledevice3 tunneld)",
        status: caps.tunneldReachable ? "ok" : "warn",
        detail: caps.tunneldReachable
          ? `Reachable at ${caps.tunneldUrl} (${caps.tunnelDevices.length} tunnel(s) active)`
          : `Not running at ${caps.tunneldUrl} (needed for iOS 17+ live syslog, physical screenshot & WebInspector)`,
        fixCommand: caps.tunneldReachable
          ? undefined
          : this.sidecar.tunneldCommand,
      });
    } else {
      checks.push({
        id: "sidecar.python",
        category: "sidecar",
        name: "iOS Python Sidecar",
        status: "error",
        detail: sidecarResult.err instanceof Error ? sidecarResult.err.message : String(sidecarResult.err),
        fixCommand: this.sidecar.syncCommand,
      });
    }

    return checks;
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
        platform: "ios",
        artifactPath,
        bundleId,
        durationMs: 0,
        message: `Artifact not found: ${artifactPath}`,
      };
    }

    const res =
      device.kind === "simulator"
        ? await execCommand("xcrun", ["simctl", "install", device.id, artifactPath], {
            timeoutMs: 120_000,
          })
        : await execCommand(
            "xcrun",
            ["devicectl", "device", "install", "app", "--device", device.id, artifactPath],
            { timeoutMs: 180_000 },
          );

    return {
      success: res.exitCode === 0,
      deviceId: device.id,
      platform: "ios",
      artifactPath,
      bundleId,
      durationMs: Date.now() - start,
      message:
        res.exitCode === 0
          ? `Installed ${path.basename(artifactPath)} on ${device.name}`
          : (res.stderr || res.stdout).trim(),
    };
  }

  private async findPhysicalPid(deviceId: string, bundleId: string): Promise<number | undefined> {
    const tmpFile = path.join(os.tmpdir(), `mobile-pilot-procs-${process.pid}-${Date.now()}.json`);
    try {
      const res = await execCommand(
        "xcrun",
        ["devicectl", "device", "info", "processes", "--device", deviceId, "--json-output", tmpFile],
        { timeoutMs: 12_000 },
      );
      if (res.exitCode !== 0 || !fs.existsSync(tmpFile)) return undefined;
      const parsed = JSON.parse(fs.readFileSync(tmpFile, "utf8")) as {
        result?: {
          runningProcesses?: Array<{ processIdentifier?: number; executable?: string }>;
        };
      };
      const lower = bundleId.toLowerCase();
      const shortName = lower.split(".").at(-1) ?? lower;
      const match = (parsed.result?.runningProcesses ?? []).find((p) => {
        const exe = (p.executable ?? "").toLowerCase();
        return exe.includes(lower) || exe.endsWith(`/${shortName}`);
      });
      return match?.processIdentifier;
    } catch {
      return undefined;
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }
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

    if (device.kind === "simulator") {
      if (action === "launch") {
        const args = ["simctl", "launch", device.id, bundleId, ...(options?.args ?? [])];
        const env: NodeJS.ProcessEnv = {};
        for (const [k, v] of Object.entries(options?.env ?? {})) {
          env[`SIMCTL_CHILD_${k}`] = v;
        }
        const res = await execCommand("xcrun", args, { env, timeoutMs: 30_000 });
        const pidMatch = res.stdout.match(/:\s*(\d+)/);
        return {
          success: res.exitCode === 0,
          deviceId: device.id,
          platform: "ios",
          bundleId,
          action,
          pid: pidMatch?.[1] ? Number(pidMatch[1]) : undefined,
          message: res.exitCode === 0 ? `Launched ${bundleId} on simulator` : (res.stderr || res.stdout).trim(),
        };
      }
      if (action === "stop") {
        const res = await execCommand("xcrun", ["simctl", "terminate", device.id, bundleId]);
        return {
          success: res.exitCode === 0,
          deviceId: device.id,
          platform: "ios",
          bundleId,
          action,
          message: res.exitCode === 0 ? `Stopped ${bundleId}` : (res.stderr || res.stdout).trim(),
        };
      }
      if (action === "uninstall") {
        const res = await execCommand("xcrun", ["simctl", "uninstall", device.id, bundleId]);
        return {
          success: res.exitCode === 0,
          deviceId: device.id,
          platform: "ios",
          bundleId,
          action,
          message: res.exitCode === 0 ? `Uninstalled ${bundleId}` : (res.stderr || res.stdout).trim(),
        };
      }
      if (action === "clear_data") {
        const container = await execCommand("xcrun", [
          "simctl",
          "get_app_container",
          device.id,
          bundleId,
          "data",
        ]);
        if (container.exitCode !== 0 || !container.stdout.trim()) {
          return {
            success: false,
            deviceId: device.id,
            platform: "ios",
            bundleId,
            action,
            message: `Cannot locate simulator data container: ${container.stderr.trim()}`,
          };
        }
        const dataDir = container.stdout.trim();
        for (const sub of ["Documents", "Library/Caches", "Library/Preferences", "tmp"]) {
          const target = path.join(dataDir, sub);
          if (fs.existsSync(target)) {
            for (const item of fs.readdirSync(target)) {
              fs.rmSync(path.join(target, item), { recursive: true, force: true });
            }
          }
        }
        return {
          success: true,
          deviceId: device.id,
          platform: "ios",
          bundleId,
          action,
          message: `Cleared app data directories for ${bundleId} on simulator`,
        };
      }
    }

    // Physical iOS device via xcrun devicectl
    if (action === "launch") {
      const cmdArgs = [
        "devicectl",
        "device",
        "process",
        "launch",
        "--device",
        device.id,
        "--terminate-existing",
      ];
      if (options?.env && Object.keys(options.env).length > 0) {
        cmdArgs.push("--environment-variables", JSON.stringify(options.env));
      }
      cmdArgs.push(bundleId, ...(options?.args ?? []));
      const res = await execCommand("xcrun", cmdArgs, { timeoutMs: 45_000 });
      const pidMatch = res.stdout.match(/PID:\s*(\d+)/i);
      return {
        success: res.exitCode === 0,
        deviceId: device.id,
        platform: "ios",
        bundleId,
        action,
        pid: pidMatch?.[1] ? Number(pidMatch[1]) : undefined,
        message:
          res.exitCode === 0
            ? `Launched ${bundleId} on ${device.name}`
            : (res.stderr || res.stdout).trim(),
      };
    }

    if (action === "stop") {
      const pid = await this.findPhysicalPid(device.id, bundleId);
      if (!pid) {
        return {
          success: true,
          deviceId: device.id,
          platform: "ios",
          bundleId,
          action,
          message: `${bundleId} is not currently running on ${device.name}`,
        };
      }
      const res = await execCommand("xcrun", [
        "devicectl",
        "device",
        "process",
        "terminate",
        "--device",
        device.id,
        "--pid",
        String(pid),
      ]);
      return {
        success: res.exitCode === 0,
        deviceId: device.id,
        platform: "ios",
        bundleId,
        action,
        pid,
        message:
          res.exitCode === 0
            ? `Terminated ${bundleId} (PID ${pid})`
            : (res.stderr || res.stdout).trim(),
      };
    }

    if (action === "uninstall") {
      const res = await execCommand("xcrun", [
        "devicectl",
        "device",
        "uninstall",
        "app",
        "--device",
        device.id,
        bundleId,
      ]);
      return {
        success: res.exitCode === 0,
        deviceId: device.id,
        platform: "ios",
        bundleId,
        action,
        message:
          res.exitCode === 0
            ? `Uninstalled ${bundleId} from ${device.name}`
            : (res.stderr || res.stdout).trim(),
      };
    }

    // clear_data on physical iOS isn't directly supported by devicectl without uninstall+reinstall
    return {
      success: false,
      deviceId: device.id,
      platform: "ios",
      bundleId,
      action,
      message:
        "Physical iOS devices do not provide an OS-level 'pm clear'. Use uninstall + install (or clear sandbox files via Phase 2 sandbox tools).",
    };
  }

  async openDeeplink(
    device: MobileDevice,
    url: string,
    bundleId?: string,
  ): Promise<DeeplinkResult> {
    if (device.kind === "simulator") {
      const res = await execCommand("xcrun", ["simctl", "openurl", device.id, url], {
        timeoutMs: 15_000,
      });
      return {
        success: res.exitCode === 0,
        deviceId: device.id,
        platform: "ios",
        url,
        message: res.exitCode === 0 ? `Opened ${url} on simulator` : (res.stderr || res.stdout).trim(),
      };
    }

    // Physical iOS: devicectl process launch --payload-url (Xcode 16+)
    if (!bundleId) {
      return {
        success: false,
        deviceId: device.id,
        platform: "ios",
        url,
        message:
          "On physical iOS devices, devicectl requires bundleId alongside --payload-url to open a deep link.",
      };
    }

    const res = await execCommand(
      "xcrun",
      [
        "devicectl",
        "device",
        "process",
        "launch",
        "--device",
        device.id,
        "--payload-url",
        url,
        bundleId,
      ],
      { timeoutMs: 25_000 },
    );

    return {
      success: res.exitCode === 0,
      deviceId: device.id,
      platform: "ios",
      url,
      message:
        res.exitCode === 0
          ? `Dispatched deep link ${url} to ${bundleId} on ${device.name}`
          : (res.stderr || res.stdout).trim(),
    };
  }

  async takeScreenshot(device: MobileDevice, outputPath: string): Promise<ScreenshotResult> {
    ensureDir(path.dirname(outputPath));

    if (device.kind === "simulator") {
      const res = await execCommand(
        "xcrun",
        ["simctl", "io", device.id, "screenshot", "--type=png", outputPath],
        { timeoutMs: 15_000 },
      );
      if (res.exitCode !== 0 || !fs.existsSync(outputPath)) {
        return {
          success: false,
          deviceId: device.id,
          platform: "ios",
          backend: "simctl-io",
          message: (res.stderr || res.stdout).trim() || "Simulator screenshot failed",
        };
      }
      const stat = fs.statSync(outputPath);
      return {
        success: true,
        deviceId: device.id,
        platform: "ios",
        filePath: outputPath,
        mimeType: "image/png",
        byteSize: stat.size,
        backend: "simctl-io",
        message: `Captured simulator screenshot (${stat.size} bytes)`,
      };
    }

    // Physical iOS screenshot via pymobiledevice3 sidecar
    try {
      const shot = await this.sidecar.takeScreenshot(device.udid ?? device.id);
      const buf = Buffer.from(shot.base64, "base64");
      fs.writeFileSync(outputPath, buf);
      return {
        success: true,
        deviceId: device.id,
        platform: "ios",
        filePath: outputPath,
        mimeType: shot.mimeType,
        byteSize: buf.length,
        backend: shot.backend,
        message: `Captured physical iOS screenshot via ${shot.backend} (${buf.length} bytes)`,
      };
    } catch (err) {
      return {
        success: false,
        deviceId: device.id,
        platform: "ios",
        backend: "pymobiledevice3-sidecar",
        message:
          `Physical iOS screenshot requires pymobiledevice3 + active tunneld (iOS 17+). ` +
          `Details: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}
