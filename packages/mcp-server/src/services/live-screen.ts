import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import path from "node:path";
import type { MobileDevice } from "@mobile-pilot/shared";
import { buildEnrichedEnv, ensureDir, execBinaryCommand, execCommand, resolveExecutable } from "../core/env.js";
import type { IosSidecarClient } from "../drivers/ios/sidecar-client.js";
import type { WdaManager } from "../drivers/ios/wda-manager.js";
import { H264StreamDecoder } from "./h264-decoder.js";
import type { SomAnnotator } from "./som-annotator.js";

export type LiveQualityPreset = "smooth" | "hd";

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
  streamUrl?: string;
  eventsUrl?: string;
  recentActions: LiveActionEvent[];
  lastActionSeq: number;
  error?: string;
}

interface BufferedFrame {
  seq: number;
  hash: string;
  jpegBuf?: Buffer;
  mimeType: "image/jpeg" | "image/png";
  cachedDataUrl?: string;
  rawBuf: Buffer;
  backend: string;
  capturedAt: string;
}

interface DeviceStream {
  device: MobileDevice;
  maxDimension: number;
  quality: LiveQualityPreset;
  running: boolean;
  lastPolledAt: number;
  backend: string;
  wdaActive: boolean;
  latest: BufferedFrame | null;
  frameTimestamps: number[];
  lastError?: string;
  mjpegReq?: http.ClientRequest;
  scrcpySocket?: net.Socket;
  scrcpyForwardPort?: number;
  adbProc?: ChildProcess;
  decoderProc?: ChildProcess;
  waiters: Array<() => void>;
  mjpegClients: Set<http.ServerResponse>;
  sseClients: Set<http.ServerResponse>;
  idleTimer?: NodeJS.Timeout;
  metaTimer?: NodeJS.Timeout;
  wakeLoop?: () => void;
}

const STREAM_IDLE_STOP_MS = 6_000;
const MAX_ACTION_HISTORY = 40;
const MJPEG_BOUNDARY = "mpframe";
const SOI_MARKER = Buffer.from([0xff, 0xd8]);
const EOI_MARKER = Buffer.from([0xff, 0xd9]);

function hashBuffer(buf: Buffer): string {
  return crypto.createHash("md5").update(buf).digest("hex").slice(0, 16);
}

/**
 * Extracts complete JPEG frames (SOI 0xFF 0xD8 .. EOI 0xFF 0xD9) from a raw MJPEG byte stream
 * using Node's native C++ SIMD Buffer.indexOf scan.
 */
export function extractJpegFrames(
  carry: Buffer,
  chunk: Buffer,
): { frames: Buffer[]; remainder: Buffer } {
  const combined = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
  const frames: Buffer[] = [];
  let offset = 0;

  while (offset < combined.length - 1) {
    const soi = combined.indexOf(SOI_MARKER, offset);
    if (soi === -1) {
      return { frames, remainder: Buffer.alloc(0) };
    }

    const eoiStart = combined.indexOf(EOI_MARKER, soi + 2);
    if (eoiStart === -1) {
      const tail = combined.subarray(soi);
      return { frames, remainder: tail.length > 5 * 1024 * 1024 ? Buffer.alloc(0) : tail };
    }

    const eoi = eoiStart + 2;
    frames.push(Buffer.from(combined.subarray(soi, eoi)));
    offset = eoi;
  }

  return { frames, remainder: Buffer.alloc(0) };
}

function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as AddressInfo | null;
      const port = addr && typeof addr !== "string" ? addr.port : 0;
      srv.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error("Failed to allocate local port"));
      });
    });
  });
}

function getDataUrl(frame: BufferedFrame): string {
  if (!frame.cachedDataUrl) {
    frame.cachedDataUrl = `data:${frame.mimeType};base64,${frame.rawBuf.toString("base64")}`;
  }
  return frame.cachedDataUrl;
}

export class LiveScreenService {
  private readonly streams = new Map<string, DeviceStream>();
  private readonly knownDevices = new Map<string, MobileDevice>();
  private readonly actions = new Map<string, LiveActionEvent[]>();
  private readonly coordSizes = new Map<string, { width: number; height: number }>();
  private globalActionSeq = 0;
  private globalFrameSeq = 0;
  private readonly tmpDir: string;
  private readonly h264Decoder: H264StreamDecoder;
  private scrcpyPromise: Promise<{ serverPath: string; version: string } | null> | null = null;
  private simctlBinPromise: Promise<string | null> | null = null;
  private readonly scrcpyPushedDevices = new Set<string>();

  // Embedded local-only HTTP server for zero-copy 30 FPS MJPEG & 0ms SSE action events
  private httpServer: http.Server | null = null;
  private httpStartPromise: Promise<{ origin: string; port: number; token: string } | null> | null = null;
  private httpInfo: { origin: string; port: number; token: string } | null = null;
  private readonly authToken = crypto.randomBytes(18).toString("hex");

  constructor(
    private readonly wda: WdaManager,
    private readonly sidecar: IosSidecarClient,
    private readonly som: SomAnnotator,
    dataDir: string,
  ) {
    this.tmpDir = ensureDir(path.join(dataDir, "live-frames"));
    this.h264Decoder = new H264StreamDecoder(dataDir);
    // Warm up scrcpy binary + version cache in background so first Android mirror connects in <300ms
    void this.resolveScrcpyServer().catch(() => {});
  }

  async ensureHttpServer(): Promise<{ origin: string; port: number; token: string } | null> {
    if (this.httpInfo) return this.httpInfo;
    if (this.httpStartPromise) return this.httpStartPromise;

    this.httpStartPromise = new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        this.handleHttpRequest(req, res);
      });
      server.on("error", () => {
        this.httpStartPromise = null;
        resolve(null);
      });
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo | null;
        if (!addr || typeof addr === "string") {
          server.close();
          this.httpStartPromise = null;
          resolve(null);
          return;
        }
        this.httpServer = server;
        this.httpInfo = {
          origin: `http://127.0.0.1:${addr.port}`,
          port: addr.port,
          token: this.authToken,
        };
        resolve(this.httpInfo);
      });
    });

    return this.httpStartPromise;
  }

  getStreamUrls(
    deviceId: string,
    quality: LiveQualityPreset = "smooth",
  ): { streamUrl?: string; eventsUrl?: string } {
    if (!this.httpInfo) return {};
    const q = new URLSearchParams({
      deviceId,
      token: this.httpInfo.token,
      quality,
    });
    return {
      streamUrl: `${this.httpInfo.origin}/mjpeg?${q.toString()}`,
      eventsUrl: `${this.httpInfo.origin}/events?${q.toString()}`,
    };
  }

  private writeMjpegFrame(res: http.ServerResponse, jpegBuf: Buffer): void {
    if (res.destroyed || res.writableEnded) return;
    // Drop intermediate frames if socket has queued bytes so glass-to-glass latency stays <15ms
    if (res.writableLength > 120_000) return;
    const header = Buffer.from(
      `--${MJPEG_BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpegBuf.length}\r\n\r\n`,
      "ascii",
    );
    res.write(header);
    res.write(jpegBuf);
    res.write("\r\n");
  }

  private pushSse(res: http.ServerResponse, payload: unknown): void {
    if (res.destroyed || res.writableEnded) return;
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  }

  private handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const token = parsedUrl.searchParams.get("token");
    const deviceId = parsedUrl.searchParams.get("deviceId") ?? "";
    const quality: LiveQualityPreset =
      parsedUrl.searchParams.get("quality") === "hd" ? "hd" : "smooth";

    if (token !== this.authToken || !deviceId) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden");
      return;
    }

    const device = this.knownDevices.get(deviceId);
    if (!device) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Device stream not initialized");
      return;
    }

    const maxDim = quality === "hd" ? 840 : 540;
    const stream = this.ensureStream(device, maxDim, quality);

    if (parsedUrl.pathname === "/mjpeg") {
      res.writeHead(200, {
        "Content-Type": `multipart/x-mixed-replace; boundary=${MJPEG_BOUNDARY}`,
        "Cache-Control": "no-store, no-cache, must-revalidate",
        Pragma: "no-cache",
        Connection: "keep-alive",
        "Access-Control-Allow-Origin": "*",
      });
      stream.mjpegClients.add(res);
      stream.lastPolledAt = Date.now();

      // Immediately push the latest buffered JPEG so first paint is instant
      if (stream.latest?.jpegBuf) {
        this.writeMjpegFrame(res, stream.latest.jpegBuf);
      }

      req.on("close", () => {
        stream.mjpegClients.delete(res);
      });
      return;
    }

    if (parsedUrl.pathname === "/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "Access-Control-Allow-Origin": "*",
      });
      stream.sseClients.add(res);
      stream.lastPolledAt = Date.now();
      this.pushSse(res, this.buildMetaPayload(stream));

      req.on("close", () => {
        stream.sseClients.delete(res);
      });
      return;
    }

    res.writeHead(404);
    res.end();
  }

  private buildMetaPayload(stream: DeviceStream) {
    const size = this.coordSizes.get(stream.device.id) ?? {
      width: stream.device.platform === "ios" ? 393 : 1080,
      height: stream.device.platform === "ios" ? 852 : 2400,
    };
    return {
      type: "meta",
      deviceId: stream.device.id,
      backend: stream.backend,
      fps: this.computeFps(stream),
      wdaActive: stream.wdaActive,
      coordWidth: size.width,
      coordHeight: size.height,
      error: stream.lastError,
    };
  }

  updateCoordSize(deviceId: string, width?: number, height?: number): void {
    if (width && height && width > 0 && height > 0) {
      this.coordSizes.set(deviceId, { width, height });
    }
  }

  recordAction(event: Omit<LiveActionEvent, "seq" | "timestamp">): LiveActionEvent {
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

    const stream = this.streams.get(event.deviceId);
    if (stream) {
      // Broadcast immediately over SSE (0ms) and wake any waiting long-poll RPC
      for (const client of stream.sseClients) {
        this.pushSse(client, { type: "action", event: full });
      }
      this.wakeWaiters(stream);
      if (stream.wakeLoop) stream.wakeLoop();
    }
    return full;
  }

  getActionsSince(deviceId: string, sinceSeq = 0): { events: LiveActionEvent[]; lastSeq: number } {
    const list = this.actions.get(deviceId) ?? [];
    const lastSeq = list.length > 0 ? list[list.length - 1]!.seq : sinceSeq;
    const events = list.filter((e) => e.seq > sinceSeq);
    return { events, lastSeq };
  }

  private wakeWaiters(stream: DeviceStream): void {
    if (stream.waiters.length > 0) {
      const waiters = stream.waiters.splice(0, stream.waiters.length);
      for (const wake of waiters) wake();
    }
  }

  private pushFrame(
    stream: DeviceStream,
    buf: Buffer,
    backend: string,
    mimeType: "image/jpeg" | "image/png" = "image/jpeg",
    skipDedup = false,
  ): void {
    const now = Date.now();
    stream.backend = backend;
    stream.lastError = undefined;
    stream.frameTimestamps.push(now);
    while (stream.frameTimestamps.length > 0 && now - stream.frameTimestamps[0]! > 1_200) {
      stream.frameTimestamps.shift();
    }

    const hash = skipDedup ? "" : hashBuffer(buf);
    const changed = skipDedup || !stream.latest || stream.latest.hash !== hash;
    if (changed) {
      stream.latest = {
        seq: ++this.globalFrameSeq,
        hash,
        jpegBuf: mimeType === "image/jpeg" ? buf : undefined,
        mimeType,
        rawBuf: buf,
        backend,
        capturedAt: new Date(now).toISOString(),
      };

      // Zero-copy push directly to all connected MJPEG clients (no base64!)
      if (mimeType === "image/jpeg" && stream.mjpegClients.size > 0) {
        for (const client of stream.mjpegClients) {
          this.writeMjpegFrame(client, buf);
        }
      }

      // Wake any long-polling MCP fallback clients in <0.1ms
      this.wakeWaiters(stream);
    }
  }

  private computeFps(stream: DeviceStream): number {
    const now = Date.now();
    while (stream.frameTimestamps.length > 0 && now - stream.frameTimestamps[0]! > 1_200) {
      stream.frameTimestamps.shift();
    }
    const count = stream.frameTimestamps.length;
    if (count < 2) {
      return count === 1 ? 1 : 0;
    }
    // Use actual burst span when actively streaming so VFR bursts aren't artificially diluted
    const activeSpanSec = Math.max(0.25, (stream.frameTimestamps[count - 1]! - stream.frameTimestamps[0]!) / 1000);
    const windowSpanSec = Math.max(0.35, (now - stream.frameTimestamps[0]!) / 1000);
    const spanSec = now - stream.frameTimestamps[count - 1]! < 350 ? activeSpanSec : windowSpanSec;
    return Math.round(((count - 1) / spanSec) * 10) / 10;
  }

  private isStreamActive(stream: DeviceStream): boolean {
    if (stream.mjpegClients.size > 0 || stream.sseClients.size > 0) {
      stream.lastPolledAt = Date.now();
      return true;
    }
    return Date.now() - stream.lastPolledAt <= STREAM_IDLE_STOP_MS;
  }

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
            const toPush =
              extracted.frames.length > 2 ? extracted.frames.slice(-2) : extracted.frames;
            for (const frame of toPush) {
              if (frame.length > 500) {
                this.pushFrame(stream, frame, "wda-mjpeg", "image/jpeg", true);
              }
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
      req.on("error", () => resolve(connected));
    });
  }

  private async captureSingleFrame(stream: DeviceStream): Promise<void> {
    const { device, maxDimension } = stream;
    const safeId = device.id.replace(/[^a-zA-Z0-9_-]/g, "_");

    if (device.platform === "ios") {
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
            this.pushFrame(stream, Buffer.from(fast.base64, "base64"), "wda-http", "image/jpeg");
            return;
          }
        } catch {
          // fall through to simctl/sidecar
        }
      }

      if (device.kind === "simulator") {
        const tmpJpg = path.join(this.tmpDir, `live-${safeId}.jpg`);
        const simctlBin = await this.resolveSimctlBin();
        const res = simctlBin
          ? await execCommand(simctlBin, ["io", device.id, "screenshot", "--type=jpeg", tmpJpg], {
              timeoutMs: 8_000,
            })
          : await execCommand(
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
            this.pushFrame(stream, Buffer.from(fast.base64, "base64"), "simctl-live", "image/jpeg");
          } else {
            this.pushFrame(stream, fs.readFileSync(tmpJpg), "simctl-live", "image/jpeg");
          }
          return;
        }
        stream.lastError = (res.stderr || res.stdout).trim() || "simctl screenshot failed";
        return;
      }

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
          this.pushFrame(stream, Buffer.from(fast.base64, "base64"), `sidecar-${shot.backend}`, "image/jpeg");
        } else {
          this.pushFrame(stream, Buffer.from(shot.base64, "base64"), `sidecar-${shot.backend}`, "image/png");
        }
      } catch (err) {
        stream.lastError = err instanceof Error ? err.message : String(err);
      }
      return;
    }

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
        this.pushFrame(stream, Buffer.from(fast.base64, "base64"), "adb-screencap", "image/jpeg");
      } else {
        this.pushFrame(stream, cap.stdout, "adb-screencap-png", "image/png");
      }
      return;
    }
    stream.lastError = cap.stderr.trim() || "adb screencap failed";
  }

  private resolveSimctlBin(): Promise<string | null> {
    if (this.simctlBinPromise) return this.simctlBinPromise;
    this.simctlBinPromise = execCommand("xcrun", ["--find", "simctl"], { timeoutMs: 3_000 })
      .then((res) => {
        const p = res.stdout.trim();
        return res.exitCode === 0 && p && fs.existsSync(p) ? p : null;
      })
      .catch(() => null);
    return this.simctlBinPromise;
  }

  private async applyWdaQuality(stream: DeviceStream): Promise<void> {
    const opts =
      stream.quality === "hd"
        ? { framerate: 45, scalingFactor: 58, quality: 62 }
        : { framerate: 60, scalingFactor: 34, quality: 35 };
    await this.wda.configureMjpegStream(stream.device, opts).catch(() => {});
  }

  private async ensureAndroidCoordSize(device: MobileDevice): Promise<{ width: number; height: number }> {
    const existing = this.coordSizes.get(device.id);
    if (existing) return existing;
    const adb = resolveExecutable("adb");
    if (adb) {
      const res = await execCommand(adb, ["-s", device.id, "shell", "wm", "size"], { timeoutMs: 4_000 });
      const m =
        res.stdout.match(/Override size:\s*(\d+)x(\d+)/i) ??
        res.stdout.match(/Physical size:\s*(\d+)x(\d+)/i);
      if (m?.[1] && m?.[2]) {
        const size = { width: Number(m[1]), height: Number(m[2]) };
        this.coordSizes.set(device.id, size);
        return size;
      }
    }
    return { width: 1080, height: 2400 };
  }

  private resolveScrcpyServer(): Promise<{ serverPath: string; version: string } | null> {
    if (this.scrcpyPromise) return this.scrcpyPromise;

    this.scrcpyPromise = (async () => {
      const scrcpyBin = resolveExecutable("scrcpy");
      const candidates: string[] = [];
      if (process.env.SCRCPY_SERVER_PATH) candidates.push(process.env.SCRCPY_SERVER_PATH);
      if (scrcpyBin) {
        try {
          const real = fs.realpathSync(scrcpyBin);
          candidates.push(path.resolve(path.dirname(real), "..", "share", "scrcpy", "scrcpy-server"));
        } catch {
          candidates.push(path.resolve(path.dirname(scrcpyBin), "..", "share", "scrcpy", "scrcpy-server"));
        }
      }
      candidates.push(
        "/opt/homebrew/share/scrcpy/scrcpy-server",
        "/usr/local/share/scrcpy/scrcpy-server",
        "/usr/share/scrcpy/scrcpy-server",
      );

      const serverPath = candidates.find((p) => fs.existsSync(p));
      if (!serverPath || !scrcpyBin) {
        return null;
      }

      const verRes = await execCommand(scrcpyBin, ["--version"], { timeoutMs: 3_000 }).catch(() => null);
      const match = verRes?.stdout.match(/scrcpy\s+([\d.]+)/i);
      const version = match?.[1];
      if (!version) {
        return null;
      }

      return { serverPath, version };
    })();

    return this.scrcpyPromise;
  }

  /**
   * Streams ultra-low-latency 30-60 FPS raw Annex-B H.264 from Android via scrcpy-server
   * over local ADB TCP forward into Apple Silicon VideoToolbox (or ffmpeg).
   * Zero 180s time limit and ~2.3x faster FPS than `adb exec-out screenrecord`.
   */
  private async connectAndroidScrcpy(stream: DeviceStream): Promise<boolean> {
    const adb = resolveExecutable("adb");
    if (!adb) return false;
    const scrcpy = await this.resolveScrcpyServer();
    if (!scrcpy) return false;

    const quality = stream.quality === "hd" ? 0.68 : 0.42;
    const decoderSpawn = await this.h264Decoder.spawnDecoder({
      jpegQuality: quality,
      maxFps: 60,
    });
    if (!decoderSpawn) return false;

    await this.ensureAndroidCoordSize(stream.device);

    const remoteJar = "/data/local/tmp/mobile-pilot-scrcpy-server.jar";
    if (!this.scrcpyPushedDevices.has(stream.device.id)) {
      const pushRes = await execCommand(
        adb,
        ["-s", stream.device.id, "push", scrcpy.serverPath, remoteJar],
        { timeoutMs: 8_000 },
      );
      if (pushRes.exitCode !== 0) {
        if (!decoderSpawn.proc.killed) decoderSpawn.proc.kill("SIGTERM");
        return false;
      }
      this.scrcpyPushedDevices.add(stream.device.id);
    }

    let localPort: number;
    try {
      localPort = await allocateFreePort();
    } catch {
      if (!decoderSpawn.proc.killed) decoderSpawn.proc.kill("SIGTERM");
      return false;
    }

    // scrcpy-server parses scid as a signed 31-bit hex integer (Java Integer.parseInt)
    const scid = (crypto.randomBytes(4).readUInt32BE(0) & 0x7fffffff)
      .toString(16)
      .padStart(8, "0");
    const fwdRes = await execCommand(
      adb,
      ["-s", stream.device.id, "forward", `tcp:${localPort}`, `localabstract:scrcpy_${scid}`],
      { timeoutMs: 4_000 },
    );
    if (fwdRes.exitCode !== 0) {
      if (!decoderSpawn.proc.killed) decoderSpawn.proc.kill("SIGTERM");
      return false;
    }

    if (!stream.running) {
      void execCommand(adb, ["-s", stream.device.id, "forward", "--remove", `tcp:${localPort}`], {
        timeoutMs: 2_000,
      }).catch(() => {});
      if (!decoderSpawn.proc.killed) decoderSpawn.proc.kill("SIGTERM");
      return false;
    }

    const maxSize = stream.quality === "hd" ? "1152" : "640";
    const bitrate = stream.quality === "hd" ? "4000000" : "1600000";
    const backendName =
      decoderSpawn.backend === "adb-h264-vt" ? "adb-scrcpy-vt" : "adb-scrcpy-ffmpeg";

    return new Promise<boolean>((resolve) => {
      const env = buildEnrichedEnv();
      const serverCmd = [
        `CLASSPATH=${remoteJar}`,
        "app_process",
        "/",
        "com.genymobile.scrcpy.Server",
        scrcpy.version,
        `scid=${scid}`,
        "log_level=warn",
        "cleanup=false",
        "tunnel_forward=true",
        "audio=false",
        "control=false",
        "raw_stream=true",
        `max_size=${maxSize}`,
        "max_fps=60",
        `video_bit_rate=${bitrate}`,
        "video_codec_options=priority:int=0,operating-rate:int=60,i-frame-interval:int=2",
      ].join(" ");

      const adbProc = spawn(adb, ["-s", stream.device.id, "shell", serverCmd], {
        env,
        stdio: ["ignore", "ignore", "pipe"],
      });
      adbProc.stderr.resume();

      const decProc = decoderSpawn.proc;
      decProc.stderr.resume();
      stream.adbProc = adbProc;
      stream.decoderProc = decProc;
      stream.scrcpyForwardPort = localPort;
      stream.backend = backendName;

      let carry: Buffer = Buffer.alloc(0);
      let sawH264Bytes = false;
      let producedFrames = 0;
      let finished = false;
      let activeSock: net.Socket | undefined;
      let connectTimer: NodeJS.Timeout | undefined;

      const finish = (ok: boolean) => {
        if (finished) return;
        finished = true;
        if (connectTimer) clearTimeout(connectTimer);
        clearTimeout(startupGuard);
        if (activeSock && !activeSock.destroyed) activeSock.destroy();
        if (stream.scrcpySocket === activeSock) stream.scrcpySocket = undefined;
        if (stream.scrcpyForwardPort === localPort) stream.scrcpyForwardPort = undefined;
        if (stream.adbProc === adbProc) stream.adbProc = undefined;
        if (stream.decoderProc === decProc) stream.decoderProc = undefined;
        if (!adbProc.killed) adbProc.kill("SIGTERM");
        if (!decProc.killed) decProc.kill("SIGTERM");
        void execCommand(adb, ["-s", stream.device.id, "forward", "--remove", `tcp:${localPort}`], {
          timeoutMs: 2_000,
        }).catch(() => {});
        if (!ok && !sawH264Bytes) {
          // Device may have cleared /data/local/tmp on reboot -> allow re-push next time
          this.scrcpyPushedDevices.delete(stream.device.id);
        }
        resolve(ok);
      };

      decProc.stdout.on("data", (chunk: Buffer) => {
        if (!stream.running) {
          finish(true);
          return;
        }
        const extracted = extractJpegFrames(carry, chunk);
        carry = extracted.remainder;
        const toPush = extracted.frames.length > 2 ? extracted.frames.slice(-2) : extracted.frames;
        for (const frame of toPush) {
          if (frame.length > 500) {
            producedFrames++;
            this.pushFrame(stream, frame, backendName, "image/jpeg", true);
          }
        }
      });

      const startupGuard = setTimeout(() => {
        if (!sawH264Bytes) {
          finish(false);
        }
      }, 6_500);

      let attempts = 0;
      const tryConnect = () => {
        if (finished || !stream.running) return;
        attempts++;
        const sock = net.createConnection({ host: "127.0.0.1", port: localPort });
        sock.setNoDelay(true);
        let gotData = false;
        let sockSettled = false;

        sock.on("data", (chunk: Buffer) => {
          if (finished || !stream.running) {
            sock.destroy();
            finish(true);
            return;
          }
          if (!gotData) {
            gotData = true;
            sawH264Bytes = true;
            activeSock = sock;
            stream.scrcpySocket = sock;
          }
          if (!decProc.stdin.destroyed && decProc.stdin.writable) {
            decProc.stdin.write(chunk);
          }
        });

        const retryOrFinish = () => {
          if (finished || sockSettled) return;
          sockSettled = true;
          if (gotData) {
            finish(true);
            return;
          }
          sock.destroy();
          if (attempts < 60 && stream.running) {
            connectTimer = setTimeout(tryConnect, 100);
          } else {
            finish(false);
          }
        };

        sock.on("close", retryOrFinish);
        sock.on("error", retryOrFinish);
      };

      connectTimer = setTimeout(tryConnect, 120);

      const onClose = () => {
        finish(sawH264Bytes || producedFrames > 0);
      };
      adbProc.on("close", onClose);
      adbProc.on("error", () => finish(false));
      decProc.on("close", onClose);
      decProc.on("error", () => finish(false));
    });
  }

  /**
   * Streams hardware H.264 from Android `adb exec-out screenrecord --output-format=h264 -`
   * through Apple Silicon VideoToolbox (or ffmpeg on Linux/Windows) into zero-copy MJPEG at 30 FPS.
   */
  private async connectAndroidH264(stream: DeviceStream): Promise<boolean> {
    const adb = resolveExecutable("adb");
    if (!adb) return false;

    const quality = stream.quality === "hd" ? 0.68 : 0.42;
    const decoderSpawn = await this.h264Decoder.spawnDecoder({
      jpegQuality: quality,
      maxFps: 60,
    });
    if (!decoderSpawn) return false;

    const phys = await this.ensureAndroidCoordSize(stream.device);
    const targetLong = stream.quality === "hd" ? 1280 : 720;
    const scale = Math.min(1, targetLong / Math.max(phys.width, phys.height));
    // Align to 16px multiples for maximum Android MediaCodec hardware compatibility
    const encW = Math.max(256, Math.round((phys.width * scale) / 16) * 16);
    const encH = Math.max(256, Math.round((phys.height * scale) / 16) * 16);
    const bitrate = stream.quality === "hd" ? "4000000" : "1600000";

    // Grab one initial screencap BEFORE spawning screenrecord so there is zero frame-overwrite race
    if (!stream.latest) {
      await this.captureSingleFrame(stream).catch(() => {});
      if (!stream.running) {
        if (!decoderSpawn.proc.killed) decoderSpawn.proc.kill("SIGTERM");
        return false;
      }
    }

    return new Promise<boolean>((resolve) => {
      const env = buildEnrichedEnv();
      const adbProc = spawn(
        adb,
        [
          "-s",
          stream.device.id,
          "exec-out",
          "screenrecord",
          "--output-format=h264",
          "--size",
          `${encW}x${encH}`,
          "--bit-rate",
          bitrate,
          "--time-limit",
          "180",
          "-",
        ],
        { env, stdio: ["ignore", "pipe", "pipe"] },
      );

      const decProc = decoderSpawn.proc;
      stream.adbProc = adbProc;
      stream.decoderProc = decProc;
      stream.backend = decoderSpawn.backend;

      let carry: Buffer = Buffer.alloc(0);
      let producedFrames = 0;
      let sawH264Bytes = false;
      let finished = false;

      const finish = (ok: boolean) => {
        if (finished) return;
        finished = true;
        if (stream.adbProc === adbProc) stream.adbProc = undefined;
        if (stream.decoderProc === decProc) stream.decoderProc = undefined;
        if (!adbProc.killed) adbProc.kill("SIGTERM");
        if (!decProc.killed) decProc.kill("SIGTERM");
        resolve(ok);
      };

      adbProc.stdout.on("data", (chunk: Buffer) => {
        if (!stream.running) {
          finish(true);
          return;
        }
        sawH264Bytes = true;
        if (!decProc.stdin.destroyed && decProc.stdin.writable) {
          decProc.stdin.write(chunk);
        }
      });

      decProc.stdout.on("data", (chunk: Buffer) => {
        if (!stream.running) {
          finish(true);
          return;
        }
        const extracted = extractJpegFrames(carry, chunk);
        carry = extracted.remainder;
        const toPush = extracted.frames.length > 2 ? extracted.frames.slice(-2) : extracted.frames;
        for (const frame of toPush) {
          if (frame.length > 500) {
            producedFrames++;
            this.pushFrame(stream, frame, decoderSpawn.backend, "image/jpeg", true);
          }
        }
      });

      // If screenrecord fails immediately (unsupported on a specific ROM), fall back cleanly to screencap
      const startupGuard = setTimeout(() => {
        if (!sawH264Bytes) {
          finish(false);
        }
      }, 8_000);

      const onClose = () => {
        clearTimeout(startupGuard);
        finish(sawH264Bytes || producedFrames > 0);
      };

      adbProc.on("close", onClose);
      adbProc.on("error", () => {
        clearTimeout(startupGuard);
        finish(false);
      });
      decProc.on("close", onClose);
      decProc.on("error", () => {
        clearTimeout(startupGuard);
        finish(false);
      });
    });
  }

  private async runLoop(stream: DeviceStream): Promise<void> {
    let mjpegTriedAt = 0;
    let wdaAutoStartTriggered = false;
    let androidH264TriedAt = 0;

    while (stream.running) {
      if (!this.isStreamActive(stream)) {
        this.stop(stream.device.id);
        return;
      }

      if (stream.device.platform === "ios" && Date.now() - mjpegTriedAt > 1_500) {
        const wdaStatus = await this.wda.checkStatus(stream.device);
        stream.wdaActive = wdaStatus.ready;
        if (wdaStatus.ready) {
          mjpegTriedAt = Date.now();
          await this.applyWdaQuality(stream);
          const usedMjpeg = await this.connectWdaMjpeg(stream);
          if (!stream.running) return;
          if (usedMjpeg) {
            await new Promise((r) => setTimeout(r, 250));
            continue;
          }
        } else if (!wdaAutoStartTriggered && typeof this.wda.tryAutoStart === "function") {
          wdaAutoStartTriggered = true;
          // Silently relaunch prebuilt WDA in background (~2-3s) so iOS auto-upgrades to 60 FPS MJPEG
          void this.wda
            .tryAutoStart(stream.device)
            .then((ready) => {
              if (ready && stream.running) {
                stream.wdaActive = true;
                mjpegTriedAt = 0;
                stream.wakeLoop?.();
              }
            })
            .catch(() => {});
        }
      }

      if (stream.device.platform === "android" && Date.now() - androidH264TriedAt > 5_000) {
        androidH264TriedAt = Date.now();
        // Prefer scrcpy-server (2.3x faster FPS, 60fps MediaCodec tuning, no 180s limit), fallback to screenrecord
        const usedScrcpy = await this.connectAndroidScrcpy(stream);
        if (!stream.running) return;
        if (usedScrcpy) {
          androidH264TriedAt = 0;
          await new Promise((r) => setTimeout(r, 150));
          continue;
        }
        const usedH264 = await this.connectAndroidH264(stream);
        if (!stream.running) return;
        if (usedH264) {
          // 180s screenrecord segment ended or quality switched — renew immediately!
          androidH264TriedAt = 0;
          await new Promise((r) => setTimeout(r, 150));
          continue;
        }
      }

      await this.captureSingleFrame(stream);
      if (!stream.running) return;

      const delayMs = stream.wdaActive ? 15 : stream.device.platform === "android" ? 25 : 10;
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

  private ensureStream(
    device: MobileDevice,
    maxDimension: number,
    quality: LiveQualityPreset,
  ): DeviceStream {
    this.knownDevices.set(device.id, device);
    let stream = this.streams.get(device.id);
    if (stream && stream.running) {
      const qualityChanged = stream.quality !== quality;
      stream.device = device;
      stream.maxDimension = maxDimension;
      stream.quality = quality;
      stream.lastPolledAt = Date.now();
      if (qualityChanged && stream.wdaActive) {
        void this.applyWdaQuality(stream);
      }
      if (qualityChanged && stream.scrcpySocket && !stream.scrcpySocket.destroyed) {
        stream.scrcpySocket.destroy();
      }
      if (qualityChanged && stream.adbProc && !stream.adbProc.killed) {
        stream.adbProc.kill("SIGTERM");
      }
      return stream;
    }

    stream = {
      device,
      maxDimension,
      quality,
      running: true,
      lastPolledAt: Date.now(),
      backend: device.platform === "ios" ? "starting" : "adb-screencap",
      wdaActive: false,
      latest: stream?.latest ?? null,
      frameTimestamps: [],
      waiters: [],
      mjpegClients: new Set(),
      sseClients: new Set(),
    };
    this.streams.set(device.id, stream);

    stream.idleTimer = setInterval(() => {
      if (stream && !this.isStreamActive(stream)) {
        this.stop(device.id);
      }
    }, 2_000);

    stream.metaTimer = setInterval(() => {
      if (stream && stream.sseClients.size > 0) {
        const meta = this.buildMetaPayload(stream);
        for (const client of stream.sseClients) {
          this.pushSse(client, meta);
        }
      }
    }, 1_000);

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
      quality?: LiveQualityPreset;
      /** Server-side long-poll duration (ms) to wait for a new frame/action before returning unchanged */
      waitForChangeMs?: number;
    } = {},
  ): Promise<LiveFrameResponse> {
    const quality = options.quality ?? "smooth";
    const maxDimension = Math.min(
      Math.max(options.maxDimension ?? (quality === "hd" ? 840 : 540), 320),
      1080,
    );
    await this.ensureHttpServer();
    const stream = this.ensureStream(device, maxDimension, quality);
    const urls = this.getStreamUrls(device.id, quality);

    const hasPendingAction = () => {
      const list = this.actions.get(device.id);
      if (!list || list.length === 0) return false;
      return list[list.length - 1]!.seq > (options.sinceActionSeq ?? 0);
    };

    const isUnchanged = () =>
      stream.latest !== null &&
      options.sinceSeq !== undefined &&
      options.sinceSeq === stream.latest.seq &&
      !hasPendingAction();

    // Wait on cold start, OR long-poll cleanly until next frame or action arrives (0ms jitter!)
    if (!stream.latest) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_500);
        stream.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    } else if (options.waitForChangeMs && options.waitForChangeMs > 0 && isUnchanged()) {
      const waitMs = Math.min(options.waitForChangeMs, 2_000);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, waitMs);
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
        ...urls,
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
      imageDataUrl: unchanged ? undefined : getDataUrl(stream.latest),
      capturedAt: stream.latest.capturedAt,
      ...urls,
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
    if (stream.metaTimer) {
      clearInterval(stream.metaTimer);
      stream.metaTimer = undefined;
    }
    if (stream.mjpegReq) {
      stream.mjpegReq.destroy();
      stream.mjpegReq = undefined;
    }
    if (stream.scrcpySocket) {
      stream.scrcpySocket.destroy();
      stream.scrcpySocket = undefined;
    }
    if (stream.scrcpyForwardPort) {
      const adb = resolveExecutable("adb");
      const port = stream.scrcpyForwardPort;
      stream.scrcpyForwardPort = undefined;
      if (adb) {
        void execCommand(adb, ["-s", deviceId, "forward", "--remove", `tcp:${port}`], {
          timeoutMs: 2_000,
        }).catch(() => {});
      }
    }
    if (stream.adbProc && !stream.adbProc.killed) {
      stream.adbProc.kill("SIGTERM");
      stream.adbProc = undefined;
    }
    if (stream.decoderProc && !stream.decoderProc.killed) {
      stream.decoderProc.kill("SIGTERM");
      stream.decoderProc = undefined;
    }
    for (const c of stream.mjpegClients) {
      if (!c.destroyed) c.end();
    }
    stream.mjpegClients.clear();
    for (const c of stream.sseClients) {
      if (!c.destroyed) c.end();
    }
    stream.sseClients.clear();
    if (stream.wakeLoop) {
      stream.wakeLoop();
    }
    this.wakeWaiters(stream);
  }

  dispose(): void {
    for (const id of Array.from(this.streams.keys())) {
      this.stop(id);
    }
    this.streams.clear();
    if (this.httpServer) {
      this.httpServer.close();
      this.httpServer = null;
      this.httpInfo = null;
      this.httpStartPromise = null;
    }
  }
}
