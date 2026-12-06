import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { MobileDevice } from "@mobile-pilot/shared";
import { ensureDir, execBinaryCommand, execCommand, resolveExecutable } from "../core/env.js";
import type { IosSidecarClient } from "../drivers/ios/sidecar-client.js";
import type { WdaManager } from "../drivers/ios/wda-manager.js";
import type { SomAnnotator } from "./som-annotator.js";

export interface LiveActionEvent {
  seq: number;
  deviceId: string;
  actor: "agent" | "user";
  action: string;
  label?: string;
  x?: number;
  y?: number;
  endX?: number;
  endY?: number;
  timestamp: number;
}

export interface LiveFrameResponse {
  ok: boolean;
  deviceId: string;
  unchanged: boolean;
  seq: number;
  backend: string;
  fps: number;
  wdaActive: boolean;
  coordWidth: number;
  coordHeight: number;
  imageDataUrl?: string;
  capturedAt?: string;
  recentActions: LiveActionEvent[];
  lastActionSeq: number;
  error?: string;
}

interface BufferedFrame {
  seq: number;
  hash: string;
  dataUrl: string;
  backend: string;
  capturedAt: string;
}

interface DeviceStream {
  device: MobileDevice;
  maxDimension: number;
  running: boolean;
  lastPolledAt: number;
  backend: string;
  wdaActive: boolean;
  latest: BufferedFrame | null;
  frameTimestamps: number[];
  lastError?: string;
  mjpegReq?: http.ClientRequest;
  waiters: Array<() => void>;
  idleTimer?: NodeJS.Timeout;
  wakeLoop?: () => void;
}

const STREAM_IDLE_STOP_MS = 6_000;
const MAX_ACTION_HISTORY = 40;

function hashBuffer(buf: Buffer): string {
  // Fast MD5 on compressed JPEG (~30-80KB takes <0.1ms)
  return crypto.createHash("md5").update(buf).digest("hex").slice(0, 16);
}

/**
 * Extracts complete JPEG frames (SOI 0xFF 0xD8 .. EOI 0xFF 0xD9) from a raw MJPEG byte stream.
 */
export function extractJpegFrames(
  carry: Buffer,
  chunk: Buffer,
): { frames: Buffer[]; remainder: Buffer } {
  const combined = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
  const frames: Buffer[] = [];
  let offset = 0;

  while (offset < combined.length - 1) {
    // Find SOI (FF D8)
    let soi = -1;
    for (let i = offset; i < combined.length - 1; i++) {
      if (combined[i] === 0xff && combined[i + 1] === 0xd8) {
        soi = i;
        break;
      }
    }
    if (soi === -1) {
      return { frames, remainder: Buffer.alloc(0) };
    }

    // Find EOI (FF D9) after SOI
    let eoi = -1;
    for (let i = soi + 2; i < combined.length - 1; i++) {
      if (combined[i] === 0xff && combined[i + 1] === 0xd9) {
        eoi = i + 2;
        break;
      }
    }
    if (eoi === -1) {
      // Incomplete frame — keep from SOI onward (cap at 5MB to guard against corrupted streams)
      const tail = combined.subarray(soi);
      return { frames, remainder: tail.length > 5 * 1024 * 1024 ? Buffer.alloc(0) : tail };
    }

    frames.push(Buffer.from(combined.subarray(soi, eoi)));
    offset = eoi;
  }

  return { frames, remainder: Buffer.alloc(0) };
}

export class LiveScreenService {
  private readonly streams = new Map<string, DeviceStream>();
  private readonly actions = new Map<string, LiveActionEvent[]>();
  private readonly coordSizes = new Map<string, { width: number; height: number }>();
  private globalActionSeq = 0;
  private globalFrameSeq = 0;
  private readonly tmpDir: string;

  constructor(
    private readonly wda: WdaManager,
    private readonly sidecar: IosSidecarClient,
    private readonly som: SomAnnotator,
    dataDir: string,
  ) {
    this.tmpDir = ensureDir(path.join(dataDir, "live-frames"));
  }

  updateCoordSize(deviceId: string, width?: number, height?: number): void {
    if (width && height && width > 0 && height > 0) {
      this.coordSizes.set(deviceId, { width, height });
    }
  }

  recordAction(
    event: Omit<LiveActionEvent, "seq" | "timestamp">,
  ): LiveActionEvent {
    const full: LiveActionEvent = {
      ...event,
      seq: ++this.globalActionSeq,
      timestamp: Date.now(),
    };
    let list = this.actions.get(event.deviceId);
    if (!list) {
      list = [];
      this.actions.set(event.deviceId, list);
    }
    list.push(full);
    if (list.length > MAX_ACTION_HISTORY) {
      list.splice(0, list.length - MAX_ACTION_HISTORY);
    }
    // Wake active stream immediately so sidebar shows the visual effect right away
    const stream = this.streams.get(event.deviceId);
    if (stream?.wakeLoop) {
      stream.wakeLoop();
    }
    return full;
  }

  getActionsSince(deviceId: string, sinceSeq = 0): { events: LiveActionEvent[]; lastSeq: number } {
    const list = this.actions.get(deviceId) ?? [];
    const lastSeq = list.length > 0 ? list[list.length - 1]!.seq : sinceSeq;
    const events = list.filter((e) => e.seq > sinceSeq);
    return { events, lastSeq };
  }

  private pushFrame(stream: DeviceStream, jpegBuf: Buffer, backend: string): void {
    const now = Date.now();
    stream.backend = backend;
    stream.lastError = undefined;
    stream.frameTimestamps.push(now);
    // Keep 2-second rolling window for FPS
    while (stream.frameTimestamps.length > 0 && now - stream.frameTimestamps[0]! > 2_000) {
      stream.frameTimestamps.shift();
    }

    const hash = hashBuffer(jpegBuf);
    if (!stream.latest || stream.latest.hash !== hash) {
      stream.latest = {
        seq: ++this.globalFrameSeq,
        hash,
        dataUrl: `data:image/jpeg;base64,${jpegBuf.toString("base64")}`,
        backend,
        capturedAt: new Date(now).toISOString(),
      };
    }

    if (stream.waiters.length > 0) {
      const waiters = stream.waiters.splice(0, stream.waiters.length);
      for (const wake of waiters) wake();
    }
  }

  private computeFps(stream: DeviceStream): number {
    const now = Date.now();
    while (stream.frameTimestamps.length > 0 && now - stream.frameTimestamps[0]! > 2_000) {
      stream.frameTimestamps.shift();
    }
    if (stream.frameTimestamps.length < 2) {
      return stream.frameTimestamps.length === 1 ? 1 : 0;
    }
    const spanSec = Math.max(0.5, (now - stream.frameTimestamps[0]!) / 1000);
    return Math.round((stream.frameTimestamps.length / spanSec) * 10) / 10;
  }

  /**
   * Connects to WDA's built-in MJPEG server (port 9100 by default) for zero-fork 15+ FPS streaming.
   * Resolves `true` once MJPEG stream ends cleanly, or `false` if unavailable.
   */
  private connectWdaMjpeg(stream: DeviceStream): Promise<boolean> {
    const mjpegPort = this.wda.getMjpegPort(stream.device);
    return new Promise<boolean>((resolve) => {
      let connected = false;
      let carry: Buffer = Buffer.alloc(0);

      const req = http.get(
        {
          host: "127.0.0.1",
          port: mjpegPort,
          path: "/",
          timeout: 2_500,
        },
        (res) => {
          if (res.statusCode && res.statusCode >= 400) {
            res.resume();
            resolve(false);
            return;
          }
          connected = true;
          stream.wdaActive = true;
          res.on("data", (chunk: Buffer) => {
            if (!stream.running) {
              req.destroy();
              return;
            }
            const extracted = extractJpegFrames(carry, chunk);
            carry = extracted.remainder;
            // Only process the newest frame in this chunk to guarantee zero latency buildup
            const newest = extracted.frames[extracted.frames.length - 1];
            if (newest && newest.length > 500) {
              this.pushFrame(stream, newest, "wda-mjpeg");
            }
          });
          res.on("end", () => resolve(connected));
          res.on("error", () => resolve(connected));
        },
      );

      stream.mjpegReq = req;
      req.on("timeout", () => {
        if (!connected) {
          req.destroy();
          resolve(false);
        }
      });
      req.on("error", () => {
        resolve(connected);
      });
    });
  }

  private async captureSingleFrame(stream: DeviceStream): Promise<void> {
    const { device, maxDimension } = stream;
    const safeId = device.id.replace(/[^a-zA-Z0-9_-]/g, "_");

    if (device.platform === "ios") {
      // Fast path 1: WDA /screenshot HTTP endpoint
      const wdaStatus = await this.wda.checkStatus(device);
      stream.wdaActive = wdaStatus.ready;
      if (wdaStatus.ready) {
        try {
          const b64 = await this.wda.screenshotBase64(device);
          const rawBuf = Buffer.from(b64, "base64");
          const tmpPng = path.join(this.tmpDir, `live-${safeId}.png`);
          fs.writeFileSync(tmpPng, rawBuf);
          const fast = await this.som.annotate({
            inputPngPath: tmpPng,
            elements: [],
            maxDimension,
          });
          if (fast.success && fast.base64) {
            this.pushFrame(stream, Buffer.from(fast.base64, "base64"), "wda-http");
            return;
          }
        } catch {
          // fall through to simctl/sidecar
        }
      }

      // Fast path 2: iOS Simulator direct JPEG + resident CoreGraphics thumbnail downscale
      if (device.kind === "simulator") {
        const tmpJpg = path.join(this.tmpDir, `live-${safeId}.jpg`);
        const res = await execCommand(
          "xcrun",
          ["simctl", "io", device.id, "screenshot", "--type=jpeg", tmpJpg],
          { timeoutMs: 8_000 },
        );
        if (res.exitCode === 0 && fs.existsSync(tmpJpg)) {
          const fast = await this.som.annotate({
            inputPngPath: tmpJpg,
            elements: [],
            maxDimension,
          });
          if (fast.success && fast.base64) {
            this.pushFrame(stream, Buffer.from(fast.base64, "base64"), "simctl-live");
          } else {
            this.pushFrame(stream, fs.readFileSync(tmpJpg), "simctl-live");
          }
          return;
        }
        stream.lastError = (res.stderr || res.stdout).trim() || "simctl screenshot failed";
        return;
      }

      // Fast path 3: Physical iOS via pymobiledevice3 sidecar
      try {
        const shot = await this.sidecar.takeScreenshot(device.udid ?? device.id);
        const tmpImg = path.join(this.tmpDir, `live-${safeId}.png`);
        fs.writeFileSync(tmpImg, Buffer.from(shot.base64, "base64"));
        const fast = await this.som.annotate({
          inputPngPath: tmpImg,
          elements: [],
          maxDimension,
        });
        if (fast.success && fast.base64) {
          this.pushFrame(stream, Buffer.from(fast.base64, "base64"), `sidecar-${shot.backend}`);
        } else {
          this.pushFrame(stream, Buffer.from(shot.base64, "base64"), `sidecar-${shot.backend}`);
        }
      } catch (err) {
        stream.lastError = err instanceof Error ? err.message : String(err);
      }
      return;
    }

    // Android: direct in-memory `adb exec-out screencap -p` -> resident CoreGraphics JPEG downscale
    const adb = resolveExecutable("adb");
    if (!adb) {
      stream.lastError = "adb not found";
      return;
    }
    const cap = await execBinaryCommand(adb, ["-s", device.id, "exec-out", "screencap", "-p"], {
      timeoutMs: 8_000,
    });
    if (cap.exitCode === 0 && cap.stdout.length > 100) {
      const tmpPng = path.join(this.tmpDir, `live-${safeId}.png`);
      fs.writeFileSync(tmpPng, cap.stdout);
      const fast = await this.som.annotate({
        inputPngPath: tmpPng,
        elements: [],
        maxDimension,
      });
      if (fast.success && fast.base64) {
        this.pushFrame(stream, Buffer.from(fast.base64, "base64"), "adb-screencap");
      } else {
        // Non-macOS fallback: send PNG directly as data URL
        const now = Date.now();
        stream.backend = "adb-screencap-png";
        stream.frameTimestamps.push(now);
        const hash = hashBuffer(cap.stdout);
        if (!stream.latest || stream.latest.hash !== hash) {
          stream.latest = {
            seq: ++this.globalFrameSeq,
            hash,
            dataUrl: `data:image/png;base64,${cap.stdout.toString("base64")}`,
            backend: "adb-screencap-png",
            capturedAt: new Date(now).toISOString(),
          };
        }
        const waiters = stream.waiters.splice(0, stream.waiters.length);
        for (const wake of waiters) wake();
      }
      return;
    }
    stream.lastError = cap.stderr.trim() || "adb screencap failed";
  }

  private async runLoop(stream: DeviceStream): Promise<void> {
    let mjpegTriedAt = 0;

    while (stream.running) {
      if (Date.now() - stream.lastPolledAt > STREAM_IDLE_STOP_MS) {
        this.stop(stream.device.id);
        return;
      }

      // On iOS, try upgrading to WDA 15 FPS MJPEG stream whenever WDA is active
      if (stream.device.platform === "ios" && Date.now() - mjpegTriedAt > 4_000) {
        const wdaStatus = await this.wda.checkStatus(stream.device);
        stream.wdaActive = wdaStatus.ready;
        if (wdaStatus.ready) {
          mjpegTriedAt = Date.now();
          await this.wda.configureMjpegStream(stream.device).catch(() => {});
          const usedMjpeg = await this.connectWdaMjpeg(stream);
          if (!stream.running) return;
          if (usedMjpeg) {
            // MJPEG dropped (e.g. WDA restarted); brief pause then loop
            await new Promise((r) => setTimeout(r, 300));
            continue;
          }
        }
      }

      await this.captureSingleFrame(stream);
      if (!stream.running) return;

      // Sleep briefly between fallback frames, interruptible by immediate action wakeup
      const delayMs = stream.wdaActive ? 40 : stream.device.platform === "android" ? 80 : 120;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          stream.wakeLoop = undefined;
          resolve();
        }, delayMs);
        stream.wakeLoop = () => {
          clearTimeout(timer);
          stream.wakeLoop = undefined;
          resolve();
        };
      });
    }
  }

  private ensureStream(device: MobileDevice, maxDimension: number): DeviceStream {
    let stream = this.streams.get(device.id);
    if (stream && stream.running) {
      stream.device = device;
      stream.maxDimension = maxDimension;
      stream.lastPolledAt = Date.now();
      return stream;
    }

    stream = {
      device,
      maxDimension,
      running: true,
      lastPolledAt: Date.now(),
      backend: device.platform === "ios" ? "starting" : "adb-screencap",
      wdaActive: false,
      latest: stream?.latest ?? null,
      frameTimestamps: [],
      waiters: [],
    };
    this.streams.set(device.id, stream);

    // Watchdog timer stops stream automatically if sidebar closes or switches tabs
    stream.idleTimer = setInterval(() => {
      if (stream && Date.now() - stream.lastPolledAt > STREAM_IDLE_STOP_MS) {
        this.stop(device.id);
      }
    }, 2_000);

    void this.runLoop(stream).catch(() => {
      this.stop(device.id);
    });

    return stream;
  }

  async getLiveFrame(
    device: MobileDevice,
    options: {
      sinceSeq?: number;
      sinceActionSeq?: number;
      maxDimension?: number;
    } = {},
  ): Promise<LiveFrameResponse> {
    const maxDimension = Math.min(Math.max(options.maxDimension ?? 640, 320), 1080);
    const stream = this.ensureStream(device, maxDimension);

    // Wait briefly on cold start until first frame lands
    if (!stream.latest) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_500);
        stream.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    const size = this.coordSizes.get(device.id) ?? {
      width: device.platform === "ios" ? 393 : 1080,
      height: device.platform === "ios" ? 852 : 2400,
    };
    const { events: recentActions, lastSeq: lastActionSeq } = this.getActionsSince(
      device.id,
      options.sinceActionSeq ?? 0,
    );

    if (!stream.latest) {
      return {
        ok: false,
        deviceId: device.id,
        unchanged: true,
        seq: 0,
        backend: stream.backend,
        fps: 0,
        wdaActive: stream.wdaActive,
        coordWidth: size.width,
        coordHeight: size.height,
        recentActions,
        lastActionSeq,
        error: stream.lastError ?? "Waiting for first device frame...",
      };
    }

    const unchanged = options.sinceSeq !== undefined && options.sinceSeq === stream.latest.seq;
    return {
      ok: true,
      deviceId: device.id,
      unchanged,
      seq: stream.latest.seq,
      backend: stream.latest.backend,
      fps: this.computeFps(stream),
      wdaActive: stream.wdaActive,
      coordWidth: size.width,
      coordHeight: size.height,
      imageDataUrl: unchanged ? undefined : stream.latest.dataUrl,
      capturedAt: stream.latest.capturedAt,
      recentActions,
      lastActionSeq,
    };
  }

  stop(deviceId: string): void {
    const stream = this.streams.get(deviceId);
    if (!stream) return;
    stream.running = false;
    if (stream.idleTimer) {
      clearInterval(stream.idleTimer);
      stream.idleTimer = undefined;
    }
    if (stream.mjpegReq) {
      stream.mjpegReq.destroy();
      stream.mjpegReq = undefined;
    }
    if (stream.wakeLoop) {
      stream.wakeLoop();
    }
    const waiters = stream.waiters.splice(0, stream.waiters.length);
    for (const wake of waiters) wake();
  }

  dispose(): void {
    for (const id of Array.from(this.streams.keys())) {
      this.stop(id);
    }
    this.streams.clear();
  }
}
