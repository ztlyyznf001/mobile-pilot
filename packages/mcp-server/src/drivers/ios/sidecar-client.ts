import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import type {
  JsonRpcNotification,
  JsonRpcResponse,
  SidecarCapabilities,
} from "@mobile-pilot/shared";
import { buildEnrichedEnv, resolveExecutable } from "../../core/env.js";

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class IosSidecarClient extends EventEmitter {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private readonly sidecarDir: string;
  private readonly dataVenvDir?: string;
  private lastStderr: string[] = [];
  private capsCache: { value: SidecarCapabilities; expiresAt: number } | null = null;
  private capsInFlight: Promise<SidecarCapabilities> | null = null;

  constructor(pluginRoot: string, dataDir?: string) {
    super();
    this.sidecarDir = IosSidecarClient.resolveSidecarDir(pluginRoot);
    this.dataVenvDir = dataDir ? path.join(dataDir, "ios-sidecar-venv") : undefined;
  }

  private static resolveSidecarDir(pluginRoot: string): string {
    const candidates = [
      process.env.MOBILE_PILOT_SIDECAR_DIR,
      path.join(pluginRoot, "packages", "ios-sidecar"),
      path.join(pluginRoot, "ios-sidecar"),
    ].filter((p): p is string => Boolean(p));

    for (const dir of candidates) {
      if (fs.existsSync(path.join(dir, "mobile_pilot_ios", "server.py"))) {
        return dir;
      }
    }
    return candidates[0] ?? path.join(pluginRoot, "packages", "ios-sidecar");
  }

  private resolveLaunchCommand(): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
    const env = buildEnrichedEnv({
      PYTHONUNBUFFERED: "1",
      PYTHONPATH: this.sidecarDir,
    });

    const customPython = process.env.MOBILE_PILOT_IOS_PYTHON;
    if (customPython && fs.existsSync(customPython)) {
      return {
        command: customPython,
        args: ["-m", "mobile_pilot_ios.server"],
        env,
      };
    }

    const pythonCandidates = [
      this.dataVenvDir ? path.join(this.dataVenvDir, "bin", "python") : undefined,
      path.join(this.sidecarDir, ".venv", "bin", "python"),
    ].filter((p): p is string => Boolean(p));

    for (const venvPython of pythonCandidates) {
      if (fs.existsSync(venvPython)) {
        return {
          command: venvPython,
          args: ["-m", "mobile_pilot_ios.server"],
          env,
        };
      }
    }

    const python3 = resolveExecutable("python3", env) ?? "/usr/bin/python3";
    return {
      command: python3,
      args: ["-m", "mobile_pilot_ios.server"],
      env,
    };
  }

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return this.proc;
    }

    const { command, args, env } = this.resolveLaunchCommand();
    const child = spawn(command, args, {
      cwd: this.sidecarDir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc = child;
    this.lastStderr = [];

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => this.handleLine(line));

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim()) {
          this.lastStderr.push(line);
          if (this.lastStderr.length > 50) this.lastStderr.shift();
        }
      }
    });

    child.on("exit", (code, signal) => {
      const reason = `iOS sidecar exited (code=${code}, signal=${signal})${
        this.lastStderr.length ? `: ${this.lastStderr.slice(-3).join(" | ")}` : ""
      }`;
      for (const [id, call] of this.pending.entries()) {
        clearTimeout(call.timer);
        call.reject(new Error(reason));
        this.pending.delete(id);
      }
      if (this.proc === child) {
        this.proc = null;
      }
      this.emit("exit", { code, signal, stderr: this.lastStderr });
    });

    child.on("error", (err) => {
      for (const [id, call] of this.pending.entries()) {
        clearTimeout(call.timer);
        call.reject(err);
        this.pending.delete(id);
      }
      if (this.proc === child) {
        this.proc = null;
      }
    });

    return child;
  }

  private handleLine(raw: string): void {
    const trimmed = raw.trim();
    if (!trimmed) return;
    let parsed: JsonRpcResponse | JsonRpcNotification;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }

    if ("id" in parsed && parsed.id !== null && parsed.id !== undefined) {
      const id = Number(parsed.id);
      const call = this.pending.get(id);
      if (!call) return;
      clearTimeout(call.timer);
      this.pending.delete(id);
      if (parsed.error) {
        call.reject(new Error(`[sidecar ${parsed.error.code}] ${parsed.error.message}`));
      } else {
        call.resolve(parsed.result);
      }
      return;
    }

    if ("method" in parsed && typeof parsed.method === "string") {
      this.emit("notification", parsed);
      this.emit(parsed.method, parsed.params ?? {});
    }
  }

  async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15_000,
  ): Promise<T> {
    const child = this.ensureStarted();
    const id = this.nextId++;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`iOS sidecar RPC '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (val) => resolve(val as T),
        reject,
        timer,
      });

      const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
      child.stdin.write(payload, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  async getCapabilities(forceRefresh = false): Promise<SidecarCapabilities> {
    if (!forceRefresh && this.capsCache && Date.now() < this.capsCache.expiresAt) {
      return this.capsCache.value;
    }
    if (this.capsInFlight) {
      return this.capsInFlight;
    }
    const task = this.call<SidecarCapabilities>("capabilities", {}, 5_000)
      .then((caps) => {
        this.capsCache = { value: caps, expiresAt: Date.now() + 5_000 };
        return caps;
      })
      .finally(() => {
        this.capsInFlight = null;
      });
    this.capsInFlight = task;
    return task;
  }

  async checkTunnel(tunneldUrl?: string): Promise<{
    reachable: boolean;
    tunneldUrl: string;
    devices: Array<{ udid: string; address: string; port: number }>;
  }> {
    return this.call("check_tunnel", tunneldUrl ? { tunneldUrl } : {}, 5_000);
  }

  async startSyslog(udid: string, processFilter?: string): Promise<void> {
    await this.call("syslog_start", { udid, processFilter }, 10_000);
  }

  async stopSyslog(udid: string): Promise<void> {
    if (!this.proc) return;
    await this.call("syslog_stop", { udid }, 5_000).catch(() => {});
  }

  async takeScreenshot(udid: string): Promise<{
    udid: string;
    mimeType: string;
    backend: string;
    byteSize: number;
    base64: string;
  }> {
    return this.call("screenshot", { udid }, 20_000);
  }

  async listCrashes(
    udid: string,
    processFilter?: string,
    limit = 10,
  ): Promise<{ udid: string; backend: string; files: string[] }> {
    return this.call("list_crashes", { udid, processFilter, limit }, 20_000);
  }

  async pullCrash(
    udid: string,
    remotePath: string,
    outputDir: string,
  ): Promise<{ udid: string; backend: string; remotePath: string; localPath: string; exists: boolean }> {
    return this.call("pull_crash", { udid, remotePath, outputDir }, 25_000);
  }

  async webinspectorList(udid: string): Promise<{
    udid: string;
    backend: string;
    targets: Array<{
      id: string;
      platform: "ios";
      deviceId: string;
      appId: string;
      appName?: string;
      bundleId?: string;
      pid?: number;
      pageId: number;
      title: string;
      url: string;
      type: "page" | "webview" | "service_worker" | "other";
      backend: string;
    }>;
  }> {
    return this.call("webinspector_list", { udid }, 20_000);
  }

  async webinspectorEval(
    udid: string,
    appId: string,
    pageId: number,
    expression: string,
  ): Promise<{
    success: boolean;
    backend: string;
    resultType?: string;
    value?: unknown;
    exception?: string;
  }> {
    return this.call("webinspector_eval", { udid, appId, pageId, expression }, 20_000);
  }

  async webinspectorDom(
    udid: string,
    appId: string,
    pageId: number,
    selector: string,
    limit = 20,
  ): Promise<{
    success: boolean;
    backend: string;
    domMatches: Array<{
      tag: string;
      id?: string;
      classes?: string;
      text?: string;
      outerHtml: string;
    }>;
    exception?: string;
  }> {
    return this.call("webinspector_dom", { udid, appId, pageId, selector, limit }, 20_000);
  }

  async simulateLocation(
    udid: string,
    options: { latitude?: number; longitude?: number; clear?: boolean },
  ): Promise<{ success: boolean; backend: string }> {
    return this.call("simulate_location", { udid, ...options }, 15_000);
  }

  get sidecarRoot(): string {
    return this.sidecarDir;
  }

  get venvDir(): string {
    if (this.dataVenvDir && fs.existsSync(path.join(this.dataVenvDir, "bin", "python"))) {
      return this.dataVenvDir;
    }
    const localVenv = path.join(this.sidecarDir, ".venv");
    if (fs.existsSync(path.join(localVenv, "bin", "python"))) {
      return localVenv;
    }
    return this.dataVenvDir ?? localVenv;
  }

  get pymobiledevice3Bin(): string {
    return path.join(this.venvDir, "bin", "pymobiledevice3");
  }

  get syncCommand(): string {
    if (this.dataVenvDir) {
      return `UV_PROJECT_ENVIRONMENT="${this.dataVenvDir}" uv sync --directory "${this.sidecarDir}"`;
    }
    return `uv sync --directory "${this.sidecarDir}"`;
  }

  get tunneldCommand(): string {
    return `sudo "${this.pymobiledevice3Bin}" remote tunneld`;
  }

  get hasVenv(): boolean {
    return fs.existsSync(path.join(this.venvDir, "bin", "python"));
  }

  dispose(): void {
    if (this.proc && !this.proc.killed) {
      this.proc.kill("SIGTERM");
    }
    this.proc = null;
    for (const [id, call] of this.pending.entries()) {
      clearTimeout(call.timer);
      call.reject(new Error("iOS sidecar disposed"));
      this.pending.delete(id);
    }
  }
}
