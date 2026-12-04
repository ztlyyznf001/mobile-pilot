import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import type {
  LogEntry,
  LogLevel,
  LogQueryResult,
  MobileDevice,
  Platform,
} from "@mobile-pilot/shared";
import { buildEnrichedEnv, resolveExecutable } from "./env.js";
import { LogRingBuffer, type LogFilterOptions } from "./ring-buffer.js";
import type { IosSidecarClient } from "../drivers/ios/sidecar-client.js";

interface DeviceLogState {
  deviceId: string;
  platform: Platform;
  buffer: LogRingBuffer;
  active: boolean;
  backend: string;
  filterKey?: string;
  child?: ChildProcessWithoutNullStreams;
  sidecarUdid?: string;
}

const LOGCAT_REGEX =
  /^(\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d{3})\s+(\d+)\s+(\d+)\s+([VDIWEFA])\s+([^:]+):\s*(.*)$/;

function mapLogcatLevel(ch: string): LogLevel {
  switch (ch) {
    case "V":
      return "verbose";
    case "D":
      return "debug";
    case "I":
      return "info";
    case "W":
      return "warn";
    case "E":
      return "error";
    case "F":
    case "A":
      return "fatal";
    default:
      return "info";
  }
}

function mapAppleLogLevel(raw?: string): LogLevel {
  const val = (raw ?? "").toLowerCase();
  if (val === "debug") return "debug";
  if (val === "info" || val === "default") return "info";
  if (val === "warning" || val === "warn") return "warn";
  if (val === "error") return "error";
  if (val === "fault") return "fatal";
  return "info";
}

export function parseLogcatLine(
  line: string,
  deviceId: string,
): Omit<LogEntry, "id"> | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("--------- beginning of")) return null;

  const match = trimmed.match(LOGCAT_REGEX);
  const now = Date.now();
  if (!match) {
    return {
      timestamp: new Date(now).toISOString(),
      epochMs: now,
      deviceId,
      platform: "android",
      level: "info",
      source: "native",
      message: trimmed,
    };
  }

  const [, rawTs, pidStr, , levelCh, rawTag, message] = match;
  const year = new Date(now).getFullYear();
  const parsedMs = Date.parse(`${year}-${rawTs?.replace(" ", "T")}`);
  const epochMs = Number.isNaN(parsedMs) ? now : parsedMs;

  return {
    timestamp: new Date(epochMs).toISOString(),
    epochMs,
    deviceId,
    platform: "android",
    level: mapLogcatLevel(levelCh ?? "I"),
    source: "native",
    tag: rawTag?.trim(),
    pid: pidStr ? Number(pidStr) : undefined,
    message: message ?? "",
  };
}

export class LogHub {
  private readonly devices = new Map<string, DeviceLogState>();
  private readonly sidecarUdidToDeviceId = new Map<string, string>();

  constructor(private readonly sidecar: IosSidecarClient) {
    this.sidecar.on("syslog.entry", (params: Record<string, unknown>) => {
      const udid = String(params.udid ?? "");
      const deviceId = this.sidecarUdidToDeviceId.get(udid) ?? udid;
      const state = this.devices.get(deviceId);
      if (!state) return;

      const epochMs =
        typeof params.epochMs === "number" ? params.epochMs : Date.now();
      state.buffer.push({
        timestamp:
          typeof params.timestamp === "string"
            ? params.timestamp
            : new Date(epochMs).toISOString(),
        epochMs,
        deviceId,
        platform: "ios",
        level: mapAppleLogLevel(
          typeof params.level === "string" ? params.level : undefined,
        ),
        source: "native",
        tag: typeof params.tag === "string" ? params.tag : undefined,
        process: typeof params.process === "string" ? params.process : undefined,
        pid: typeof params.pid === "number" ? params.pid : undefined,
        message: String(params.message ?? ""),
      });
    });

    this.sidecar.on("syslog.error", (params: Record<string, unknown>) => {
      const udid = String(params.udid ?? "");
      const deviceId = this.sidecarUdidToDeviceId.get(udid) ?? udid;
      const state = this.devices.get(deviceId);
      if (!state) return;
      state.active = false;
      state.buffer.push({
        timestamp: new Date().toISOString(),
        epochMs: Date.now(),
        deviceId,
        platform: "ios",
        level: "warn",
        source: "system",
        tag: "mobile-pilot",
        message: `iOS syslog stream interrupted: ${String(params.error ?? "unknown error")}`,
      });
    });
  }

  private getOrCreate(deviceId: string, platform: Platform): DeviceLogState {
    let state = this.devices.get(deviceId);
    if (!state) {
      state = {
        deviceId,
        platform,
        buffer: new LogRingBuffer(5000),
        active: false,
        backend: "none",
      };
      this.devices.set(deviceId, state);
    }
    return state;
  }

  ingest(entry: Omit<LogEntry, "id">): LogEntry {
    const state = this.getOrCreate(entry.deviceId, entry.platform);
    return state.buffer.push(entry);
  }

  async startCollector(
    device: MobileDevice,
    options: { processFilter?: string; pid?: number; forceRestart?: boolean } = {},
  ): Promise<{ active: boolean; backend: string; note?: string }> {
    const state = this.getOrCreate(device.id, device.platform);
    const nextFilterKey = `${options.pid ?? ""}|${options.processFilter ?? ""}`;
    if (state.active) {
      const shouldRestart =
        options.forceRestart ||
        (device.platform === "ios" &&
          device.kind === "simulator" &&
          Boolean(options.pid || options.processFilter) &&
          state.filterKey !== nextFilterKey);
      if (!shouldRestart) {
        return { active: true, backend: state.backend };
      }
      await this.stopCollector(device.id);
    }

    const env = buildEnrichedEnv();

    if (device.platform === "android") {
      const adb = resolveExecutable("adb", env) ?? "adb";
      const child = spawn(
        adb,
        ["-s", device.id, "logcat", "-v", "threadtime", "-T", "150"],
        { env, stdio: ["pipe", "pipe", "pipe"] },
      );
      state.child = child;
      state.active = true;
      state.backend = "adb-logcat";

      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const parsed = parseLogcatLine(line, device.id);
        if (parsed) state.buffer.push(parsed);
      });

      child.on("exit", () => {
        if (state.child === child) {
          state.active = false;
          state.child = undefined;
        }
      });

      // Allow initial -T 150 burst to land in buffer
      await new Promise((r) => setTimeout(r, 250));
      return { active: true, backend: state.backend };
    }

    // iOS Simulator: xcrun simctl spawn <udid> log stream --style ndjson
    if (device.kind === "simulator") {
      const xcrun = resolveExecutable("xcrun", env) ?? "xcrun";
      const predicates: string[] = [];
      if (options.pid) {
        predicates.push(`processID == ${options.pid}`);
      }
      if (options.processFilter) {
        const safeProc = options.processFilter.replace(/["\\]/g, "");
        predicates.push(`process CONTAINS[c] "${safeProc}"`);
      }

      // Use debug level when scoped to a process/PID; default to info globally so OS daemons don't flood the ring buffer
      const streamLevel = predicates.length > 0 ? "debug" : "info";
      const args = [
        "simctl",
        "spawn",
        device.id,
        "log",
        "stream",
        "--style",
        "ndjson",
        "--level",
        streamLevel,
      ];
      if (predicates.length > 0) {
        args.push("--predicate", predicates.join(" OR "));
      }
      const child = spawn(xcrun, args, { env, stdio: ["pipe", "pipe", "pipe"] });
      state.child = child;
      state.active = true;
      state.filterKey = nextFilterKey;
      state.backend =
        predicates.length > 0
          ? `simctl-log-stream(scoped:${options.processFilter ?? options.pid})`
          : "simctl-log-stream(info)";

      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) return;
        try {
          const obj = JSON.parse(trimmed) as {
            timestamp?: string;
            messageType?: string;
            subsystem?: string;
            category?: string;
            processImagePath?: string;
            processID?: number;
            eventMessage?: string;
          };
          const proc = obj.processImagePath?.split("/").at(-1);
          const tag = [obj.subsystem, obj.category].filter(Boolean).join(":") || undefined;
          const now = Date.now();
          state.buffer.push({
            timestamp: obj.timestamp ?? new Date(now).toISOString(),
            epochMs: now,
            deviceId: device.id,
            platform: "ios",
            level: mapAppleLogLevel(obj.messageType),
            source: "native",
            tag,
            process: proc,
            pid: obj.processID,
            message: obj.eventMessage ?? "",
          });
        } catch {
          // skip non-JSON preamble
        }
      });

      child.on("exit", () => {
        if (state.child === child) {
          state.active = false;
          state.child = undefined;
        }
      });

      await new Promise((r) => setTimeout(r, 250));
      return { active: true, backend: state.backend };
    }

    // Physical iOS device: use persistent pymobiledevice3 sidecar
    const udid = device.udid ?? device.id;
    try {
      this.sidecarUdidToDeviceId.set(udid, device.id);
      await this.sidecar.startSyslog(udid, options.processFilter);
      state.sidecarUdid = udid;
      state.active = true;
      state.backend = "pymobiledevice3-syslog";
      await new Promise((r) => setTimeout(r, 300));
      return { active: true, backend: state.backend };
    } catch (err) {
      state.active = false;
      state.backend = "unavailable";
      return {
        active: false,
        backend: "unavailable",
        note:
          `Physical iOS live syslog requires pymobiledevice3 sidecar + tunneld (iOS 17+). ` +
          `Details: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async stopCollector(deviceId: string): Promise<boolean> {
    const state = this.devices.get(deviceId);
    if (!state) return false;
    if (state.child && !state.child.killed) {
      state.child.kill("SIGTERM");
      state.child = undefined;
    }
    if (state.sidecarUdid) {
      await this.sidecar.stopSyslog(state.sidecarUdid);
      this.sidecarUdidToDeviceId.delete(state.sidecarUdid);
      state.sidecarUdid = undefined;
    }
    state.active = false;
    return true;
  }

  clearBuffer(deviceId: string): void {
    this.devices.get(deviceId)?.buffer.clear();
  }

  query(device: MobileDevice, filter: LogFilterOptions): LogQueryResult {
    const state = this.getOrCreate(device.id, device.platform);
    const { entries, nextCursor } = state.buffer.query(filter);
    return {
      deviceId: device.id,
      collectorActive: state.active,
      collectorBackend: state.backend,
      totalBuffered: state.buffer.totalBuffered,
      droppedCount: state.buffer.dropped,
      nextCursor,
      returnedCount: entries.length,
      entries,
    };
  }

  async dispose(): Promise<void> {
    await Promise.all(Array.from(this.devices.keys()).map((id) => this.stopCollector(id)));
  }
}
