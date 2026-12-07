import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { MobileDevice } from "@mobile-pilot/shared";
import { buildEnrichedEnv, ensureDir, execCommand, resolveExecutable } from "../../core/env.js";

export interface WdaConfig {
  wdaProjectPath?: string;
  teamId?: string;
  bundleIdPrefix?: string;
  defaultPort?: number;
}

interface ManagedWdaProcess {
  deviceId: string;
  port: number;
  mjpegPort: number;
  baseUrl: string;
  sessionId?: string;
  runnerProc?: ChildProcess;
  forwardProc?: ChildProcess;
  mjpegForwardProc?: ChildProcess;
}

export class WdaManager {
  private readonly configPath: string;
  private readonly derivedDir: string;
  private readonly srcDir: string;
  private readonly sessions = new Map<string, ManagedWdaProcess>();
  private readonly startingPromises = new Map<
    string,
    Promise<{ ready: boolean; baseUrl: string; message: string }>
  >();
  private readonly autoStartAttemptedAt = new Map<string, number>();
  private readonly statusCache = new Map<
    string,
    { ready: boolean; baseUrl: string; osVersion?: string; expiresAt: number }
  >();

  constructor(
    private readonly dataDir: string,
    private readonly sidecarRoot?: string,
  ) {
    this.configPath = path.join(dataDir, "wda-config.json");
    this.derivedDir = ensureDir(path.join(dataDir, "wda-derived"));
    this.srcDir = path.join(dataDir, "wda-src");
  }

  async detectLocalTeamId(): Promise<string | undefined> {
    const res = await execCommand("security", ["find-identity", "-v", "-p", "codesigning"], {
      timeoutMs: 6_000,
    });
    if (res.exitCode !== 0) return undefined;
    for (const line of res.stdout.split(/\r?\n/)) {
      if (!/Apple Development|iPhone Developer/i.test(line)) continue;
      const m = line.match(/\(([A-Z0-9]{10})\)/);
      if (m?.[1]) return m[1];
    }
    return undefined;
  }

  /**
   * One-click bootstrap: shallow-clones appium/WebDriverAgent into ${dataDir}/wda-src
   * if absent, auto-detects Apple Development Team ID for physical devices, prebuilds,
   * and starts WDA.
   */
  async bootstrap(
    device: MobileDevice,
    options: {
      teamId?: string;
      port?: number;
      repoUrl?: string;
    } = {},
  ): Promise<{ ready: boolean; baseUrl: string; wdaProjectPath?: string; teamId?: string; message: string }> {
    const existingCfg = this.getConfig();
    let projectPath = existingCfg.wdaProjectPath;

    if (!projectPath || !fs.existsSync(projectPath)) {
      const defaultProj = path.join(this.srcDir, "WebDriverAgent.xcodeproj");
      if (!fs.existsSync(defaultProj)) {
        const repoUrl = options.repoUrl ?? "https://github.com/appium/WebDriverAgent.git";
        fs.rmSync(this.srcDir, { recursive: true, force: true });
        const cloneRes = await execCommand(
          "git",
          ["clone", "--depth", "1", repoUrl, this.srcDir],
          { timeoutMs: 120_000 },
        );
        if (cloneRes.exitCode !== 0 || !fs.existsSync(defaultProj)) {
          return {
            ready: false,
            baseUrl: this.getBaseUrl(device),
            message: `Failed to clone WebDriverAgent from ${repoUrl}: ${(cloneRes.stderr || cloneRes.stdout).trim()}`,
          };
        }
      }
      projectPath = defaultProj;
    }

    let teamId = options.teamId ?? existingCfg.teamId;
    if (device.kind === "physical" && !teamId) {
      teamId = await this.detectLocalTeamId();
    }

    const res = await this.ensureStarted(device, {
      wdaProjectPath: projectPath,
      teamId,
      port: options.port,
    });

    return {
      ...res,
      wdaProjectPath: projectPath,
      teamId,
    };
  }

  getConfig(): WdaConfig {
    try {
      if (fs.existsSync(this.configPath)) {
        return JSON.parse(fs.readFileSync(this.configPath, "utf8")) as WdaConfig;
      }
    } catch {
      // ignore corrupted config
    }
    return {
      defaultPort: Number(process.env.MOBILE_PILOT_WDA_PORT || 8100),
      bundleIdPrefix: "com.mobilepilot.wda",
    };
  }

  saveConfig(patch: Partial<WdaConfig>): WdaConfig {
    const merged = { ...this.getConfig(), ...patch };
    ensureDir(path.dirname(this.configPath));
    fs.writeFileSync(this.configPath, JSON.stringify(merged, null, 2), "utf8");
    return merged;
  }

  private getBaseUrl(device: MobileDevice): string {
    const existing = this.sessions.get(device.id);
    if (existing) return existing.baseUrl;
    if (process.env.MOBILE_PILOT_WDA_URL) {
      return process.env.MOBILE_PILOT_WDA_URL.replace(/\/$/, "");
    }
    const port = this.getConfig().defaultPort ?? 8100;
    return `http://127.0.0.1:${port}`;
  }

  getMjpegPort(device: MobileDevice): number {
    const existing = this.sessions.get(device.id);
    if (existing?.mjpegPort) return existing.mjpegPort;
    return Number(process.env.MOBILE_PILOT_WDA_MJPEG_PORT || 9100);
  }

  hasPrebuilt(device: MobileDevice): boolean {
    const cfg = this.getConfig();
    const projectPath = cfg.wdaProjectPath ?? path.join(this.srcDir, "WebDriverAgent.xcodeproj");
    if (!fs.existsSync(projectPath)) return false;
    if (device.kind === "physical" && !cfg.teamId) return false;
    const derivedPath = path.join(
      this.derivedDir,
      device.kind === "simulator" ? "simulator" : "device",
    );
    const productsDir = path.join(derivedPath, "Build", "Products");
    if (!fs.existsSync(productsDir)) return false;
    try {
      return fs.readdirSync(productsDir).some((f) => f.endsWith(".xctestrun"));
    } catch {
      return false;
    }
  }

  /**
   * Non-intrusive background auto-start when WDA has already been compiled once for this target.
   * Launches prebuilt `test-without-building` (~2-3s) so iOS live mirror upgrades to 60 FPS automatically.
   */
  async tryAutoStart(device: MobileDevice): Promise<boolean> {
    if (!this.hasPrebuilt(device)) return false;
    const current = await this.checkStatus(device);
    if (current.ready) return true;

    const lastAttempt = this.autoStartAttemptedAt.get(device.id) ?? 0;
    if (Date.now() - lastAttempt < 60_000) return false;
    this.autoStartAttemptedAt.set(device.id, Date.now());

    const cfg = this.getConfig();
    const projectPath = cfg.wdaProjectPath ?? path.join(this.srcDir, "WebDriverAgent.xcodeproj");
    const res = await this.ensureStarted(device, { wdaProjectPath: projectPath });
    return res.ready;
  }

  async configureMjpegStream(
    device: MobileDevice,
    options: { framerate?: number; scalingFactor?: number; quality?: number } = {},
  ): Promise<void> {
    const sid = await this.ensureSessionId(device);
    await this.request(
      device,
      "POST",
      `/session/${sid}/appium/settings`,
      {
        settings: {
          mjpegServerFramerate: options.framerate ?? 60,
          mjpegScalingFactor: options.scalingFactor ?? 34,
          mjpegServerScreenshotQuality: options.quality ?? 35,
        },
      },
      5_000,
    );
  }

  invalidateStatus(deviceId?: string): void {
    if (deviceId) {
      this.statusCache.delete(deviceId);
    } else {
      this.statusCache.clear();
    }
  }

  async checkStatus(
    device: MobileDevice,
    forceRefresh = false,
  ): Promise<{ ready: boolean; baseUrl: string; osVersion?: string }> {
    const baseUrl = this.getBaseUrl(device);
    if (!forceRefresh) {
      const cached = this.statusCache.get(device.id);
      if (cached && cached.baseUrl === baseUrl && Date.now() < cached.expiresAt) {
        return { ready: cached.ready, baseUrl: cached.baseUrl, osVersion: cached.osVersion };
      }
    }
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 500);
      const res = await fetch(`${baseUrl}/status`, { signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) {
        this.statusCache.set(device.id, { ready: false, baseUrl, expiresAt: Date.now() + 2_000 });
        return { ready: false, baseUrl };
      }
      const body = (await res.json()) as {
        value?: { ready?: boolean; os?: { version?: string } };
      };
      const ready = body.value?.ready !== false;
      const osVersion = body.value?.os?.version;
      this.statusCache.set(device.id, {
        ready,
        baseUrl,
        osVersion,
        expiresAt: Date.now() + (ready ? 5_000 : 2_000),
      });
      return {
        ready,
        baseUrl,
        osVersion,
      };
    } catch {
      this.statusCache.set(device.id, { ready: false, baseUrl, expiresAt: Date.now() + 2_000 });
      return { ready: false, baseUrl };
    }
  }

  /**
   * Builds and caches WebDriverAgentRunner (once per team/SDK) and launches it on
   * the target iOS physical device or simulator, forwarding port 8100 over USB when physical.
   */
  async ensureStarted(
    device: MobileDevice,
    overrides?: { wdaProjectPath?: string; teamId?: string; port?: number },
  ): Promise<{ ready: boolean; baseUrl: string; message: string }> {
    const inflight = this.startingPromises.get(device.id);
    if (inflight) return inflight;

    const run = this.ensureStartedImpl(device, overrides).finally(() => {
      this.startingPromises.delete(device.id);
    });
    this.startingPromises.set(device.id, run);
    return run;
  }

  private async ensureStartedImpl(
    device: MobileDevice,
    overrides?: { wdaProjectPath?: string; teamId?: string; port?: number },
  ): Promise<{ ready: boolean; baseUrl: string; message: string }> {
    this.invalidateStatus(device.id);
    const current = await this.checkStatus(device, true);
    if (current.ready) {
      return { ready: true, baseUrl: current.baseUrl, message: `Connected to running WDA at ${current.baseUrl}` };
    }

    const cfg = overrides ? this.saveConfig(overrides) : this.getConfig();
    const projectPath = cfg.wdaProjectPath;
    if (!projectPath || !fs.existsSync(projectPath)) {
      return {
        ready: false,
        baseUrl: current.baseUrl,
        message:
          "WebDriverAgent (WDA) is not running and no local WebDriverAgent.xcodeproj path is configured. " +
          "Clone https://github.com/appium/WebDriverAgent and configure via device_connect(action='ios_wda_start', wdaProjectPath='.../WebDriverAgent.xcodeproj', teamId='YOUR_TEAM_ID'), or start WDA externally on port 8100.",
      };
    }

    const port = overrides?.port ?? cfg.defaultPort ?? 8100;
    const mjpegPort = Number(process.env.MOBILE_PILOT_WDA_MJPEG_PORT || 9100);
    const baseUrl = `http://127.0.0.1:${port}`;
    const env = buildEnrichedEnv();
    const derivedPath = ensureDir(
      path.join(this.derivedDir, device.kind === "simulator" ? "simulator" : "device"),
    );

    const dest =
      device.kind === "simulator"
        ? `platform=iOS Simulator,id=${device.id}`
        : `platform=iOS,id=${device.udid ?? device.id}`;

    const commonArgs = [
      "-project",
      projectPath,
      "-scheme",
      "WebDriverAgentRunner",
      "-destination",
      dest,
      "-derivedDataPath",
      derivedPath,
    ];

    if (device.kind === "physical") {
      commonArgs.push("-allowProvisioningUpdates");
      if (cfg.teamId) {
        commonArgs.push(`DEVELOPMENT_TEAM=${cfg.teamId}`);
      }
      if (cfg.bundleIdPrefix) {
        commonArgs.push(`PRODUCT_BUNDLE_IDENTIFIER=${cfg.bundleIdPrefix}.runner`);
      }
    }

    // Check if prebuilt xctestrun exists; build once if missing
    const hasPrebuilt =
      fs.existsSync(path.join(derivedPath, "Build", "Products")) &&
      fs
        .readdirSync(path.join(derivedPath, "Build", "Products"))
        .some((f) => f.endsWith(".xctestrun"));

    if (!hasPrebuilt) {
      const buildRes = await execCommand("xcodebuild", [...commonArgs, "build-for-testing"], {
        timeoutMs: 300_000,
        maxBuffer: 30 * 1024 * 1024,
      });
      if (buildRes.exitCode !== 0) {
        return {
          ready: false,
          baseUrl,
          message: `WDA build-for-testing failed: ${(buildRes.stderr || buildRes.stdout).slice(-800)}`,
        };
      }
    }

    // Launch WDA runner in background with MJPEG live stream port enabled
    const runner = spawn(
      resolveExecutable("xcodebuild", env) ?? "xcodebuild",
      [...commonArgs, "test-without-building"],
      {
        env: { ...env, USE_PORT: String(port), MJPEG_SERVER_PORT: String(mjpegPort) },
        stdio: "ignore",
      },
    );

    // For physical iOS devices, forward both WDA HTTP (8100) and MJPEG stream (9100) over USB
    let forwardProc: ChildProcess | undefined;
    let mjpegForwardProc: ChildProcess | undefined;
    if (device.kind === "physical") {
      const pmd3Candidates = [
        path.join(this.dataDir, "ios-sidecar-venv", "bin", "pymobiledevice3"),
        this.sidecarRoot ? path.join(this.sidecarRoot, ".venv", "bin", "pymobiledevice3") : undefined,
        resolveExecutable("pymobiledevice3", env),
      ].filter((p): p is string => Boolean(p));
      const pmd3Bin = pmd3Candidates.find((p) => fs.existsSync(p));
      if (pmd3Bin) {
        forwardProc = spawn(
          pmd3Bin,
          ["usbmux", "forward", String(port), "8100", "--serial", device.udid ?? device.id],
          { env, stdio: "ignore" },
        );
        mjpegForwardProc = spawn(
          pmd3Bin,
          ["usbmux", "forward", String(mjpegPort), String(mjpegPort), "--serial", device.udid ?? device.id],
          { env, stdio: "ignore" },
        );
      } else {
        const iproxy = resolveExecutable("iproxy", env);
        if (iproxy) {
          forwardProc = spawn(iproxy, [`${port}:8100`, "-u", device.udid ?? device.id], {
            env,
            stdio: "ignore",
          });
          mjpegForwardProc = spawn(iproxy, [`${mjpegPort}:${mjpegPort}`, "-u", device.udid ?? device.id], {
            env,
            stdio: "ignore",
          });
        }
      }
    }

    this.sessions.set(device.id, {
      deviceId: device.id,
      port,
      mjpegPort,
      baseUrl,
      runnerProc: runner,
      forwardProc,
      mjpegForwardProc,
    });

    // Wait up to 20s for /status ready
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const status = await this.checkStatus(device, true);
      if (status.ready) {
        return { ready: true, baseUrl, message: `Started managed WDA at ${baseUrl}` };
      }
      await new Promise((r) => setTimeout(r, 750));
    }

    return {
      ready: false,
      baseUrl,
      message: `WDA runner launched but did not respond at ${baseUrl}/status within 20s (check device trust, iproxy port forwarding, or signing).`,
    };
  }

  private async request<T = unknown>(
    device: MobileDevice,
    method: "GET" | "POST" | "DELETE",
    endpoint: string,
    body?: unknown,
    timeoutMs = 15_000,
  ): Promise<T> {
    const baseUrl = this.getBaseUrl(device);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${baseUrl}${endpoint}`, {
        method,
        headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const json = (await res.json()) as { value?: T; sessionId?: string };
      if (!res.ok) {
        this.invalidateStatus(device.id);
        throw new Error(`WDA HTTP ${res.status}: ${JSON.stringify(json).slice(0, 400)}`);
      }
      return (json.value ?? json) as T;
    } catch (err) {
      this.invalidateStatus(device.id);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private async ensureSessionId(device: MobileDevice): Promise<string> {
    const existing = this.sessions.get(device.id);
    if (existing?.sessionId) return existing.sessionId;

    // Try status first (WDA often exposes an existing sessionId)
    const baseUrl = this.getBaseUrl(device);
    const statusRes = await fetch(`${baseUrl}/status`);
    if (statusRes.ok) {
      const sJson = (await statusRes.json()) as { sessionId?: string };
      if (sJson.sessionId) {
        this.sessions.set(device.id, {
          deviceId: device.id,
          port: existing?.port ?? 8100,
          mjpegPort: existing?.mjpegPort ?? this.getMjpegPort(device),
          baseUrl,
          sessionId: sJson.sessionId,
          runnerProc: existing?.runnerProc,
          forwardProc: existing?.forwardProc,
          mjpegForwardProc: existing?.mjpegForwardProc,
        });
        return sJson.sessionId;
      }
    }

    const res = await fetch(`${baseUrl}/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ capabilities: {} }),
    });
    const data = (await res.json()) as { sessionId?: string; value?: { sessionId?: string } };
    const sessionId = data.sessionId ?? data.value?.sessionId;
    if (!sessionId) {
      throw new Error(`Failed to establish WDA session: ${JSON.stringify(data).slice(0, 300)}`);
    }
    this.sessions.set(device.id, {
      deviceId: device.id,
      port: existing?.port ?? 8100,
      mjpegPort: existing?.mjpegPort ?? this.getMjpegPort(device),
      baseUrl,
      sessionId,
      runnerProc: existing?.runnerProc,
      forwardProc: existing?.forwardProc,
      mjpegForwardProc: existing?.mjpegForwardProc,
    });
    return sessionId;
  }

  async getSourceJson(device: MobileDevice): Promise<unknown> {
    return this.request(device, "GET", "/source?format=json", undefined, 20_000);
  }

  async getActiveAppInfo(device: MobileDevice): Promise<{ bundleId?: string; name?: string } | null> {
    try {
      return await this.request(device, "GET", "/wda/activeAppInfo", undefined, 5_000);
    } catch {
      return null;
    }
  }

  async screenshotBase64(device: MobileDevice): Promise<string> {
    return this.request<string>(device, "GET", "/screenshot", undefined, 15_000);
  }

  async tap(device: MobileDevice, x: number, y: number): Promise<void> {
    const sid = await this.ensureSessionId(device);
    await this.request(device, "POST", `/session/${sid}/actions`, {
      actions: [
        {
          type: "pointer",
          id: "finger1",
          parameters: { pointerType: "touch" },
          actions: [
            { type: "pointerMove", duration: 0, x: Math.round(x), y: Math.round(y) },
            { type: "pointerDown", button: 0 },
            { type: "pause", duration: 60 },
            { type: "pointerUp", button: 0 },
          ],
        },
      ],
    });
  }

  async doubleTap(device: MobileDevice, x: number, y: number): Promise<void> {
    const sid = await this.ensureSessionId(device);
    await this.request(device, "POST", `/session/${sid}/actions`, {
      actions: [
        {
          type: "pointer",
          id: "finger1",
          parameters: { pointerType: "touch" },
          actions: [
            { type: "pointerMove", duration: 0, x: Math.round(x), y: Math.round(y) },
            { type: "pointerDown", button: 0 },
            { type: "pause", duration: 40 },
            { type: "pointerUp", button: 0 },
            { type: "pause", duration: 80 },
            { type: "pointerDown", button: 0 },
            { type: "pause", duration: 40 },
            { type: "pointerUp", button: 0 },
          ],
        },
      ],
    });
  }

  async longPress(device: MobileDevice, x: number, y: number, durationMs = 800): Promise<void> {
    const sid = await this.ensureSessionId(device);
    await this.request(device, "POST", `/session/${sid}/actions`, {
      actions: [
        {
          type: "pointer",
          id: "finger1",
          parameters: { pointerType: "touch" },
          actions: [
            { type: "pointerMove", duration: 0, x: Math.round(x), y: Math.round(y) },
            { type: "pointerDown", button: 0 },
            { type: "pause", duration: durationMs },
            { type: "pointerUp", button: 0 },
          ],
        },
      ],
    });
  }

  async swipe(
    device: MobileDevice,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    durationMs = 350,
  ): Promise<void> {
    const sid = await this.ensureSessionId(device);
    await this.request(device, "POST", `/session/${sid}/actions`, {
      actions: [
        {
          type: "pointer",
          id: "finger1",
          parameters: { pointerType: "touch" },
          actions: [
            { type: "pointerMove", duration: 0, x: Math.round(x1), y: Math.round(y1) },
            { type: "pointerDown", button: 0 },
            { type: "pointerMove", duration: durationMs, x: Math.round(x2), y: Math.round(y2) },
            { type: "pointerUp", button: 0 },
          ],
        },
      ],
    });
  }

  async typeText(device: MobileDevice, text: string): Promise<void> {
    const sid = await this.ensureSessionId(device);
    await this.request(device, "POST", `/session/${sid}/wda/keys`, {
      value: Array.from(text),
    });
  }

  async pressKey(device: MobileDevice, key: string): Promise<void> {
    const normalized = key.toLowerCase();
    if (normalized === "home") {
      await this.request(device, "POST", "/wda/homescreen", {});
      return;
    }
    if (normalized === "volume_up" || normalized === "volume_down") {
      const sid = await this.ensureSessionId(device);
      await this.request(device, "POST", `/session/${sid}/wda/pressButton`, {
        name: normalized === "volume_up" ? "volumeUp" : "volumeDown",
      });
      return;
    }
    if (normalized === "enter") {
      await this.typeText(device, "\n");
      return;
    }
    if (normalized === "backspace" || normalized === "delete") {
      await this.typeText(device, "\b");
      return;
    }
    throw new Error(`Unsupported iOS WDA key: ${key}`);
  }

  async handleAlert(device: MobileDevice, action: "accept" | "dismiss"): Promise<void> {
    const sid = await this.ensureSessionId(device);
    await this.request(device, "POST", `/session/${sid}/alert/${action}`, {});
  }

  async getClipboard(device: MobileDevice): Promise<string> {
    const sid = await this.ensureSessionId(device);
    const b64 = await this.request<string>(device, "POST", `/session/${sid}/wda/getPasteboard`, {
      contentType: "plaintext",
    });
    return Buffer.from(b64 ?? "", "base64").toString("utf8");
  }

  async setClipboard(device: MobileDevice, text: string): Promise<void> {
    const sid = await this.ensureSessionId(device);
    await this.request(device, "POST", `/session/${sid}/wda/setPasteboard`, {
      contentType: "plaintext",
      content: Buffer.from(text, "utf8").toString("base64"),
    });
  }

  dispose(): void {
    for (const s of this.sessions.values()) {
      if (s.runnerProc && !s.runnerProc.killed) s.runnerProc.kill("SIGTERM");
      if (s.forwardProc && !s.forwardProc.killed) s.forwardProc.kill("SIGTERM");
      if (s.mjpegForwardProc && !s.mjpegForwardProc.killed) s.mjpegForwardProc.kill("SIGTERM");
    }
    this.sessions.clear();
  }
}
