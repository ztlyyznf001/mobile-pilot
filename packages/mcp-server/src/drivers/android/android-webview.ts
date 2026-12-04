import type {
  MobileDevice,
  WebViewConsoleEntry,
  WebViewEvalResult,
  WebViewNetworkEntry,
  WebViewTarget,
} from "@mobile-pilot/shared";
import { execCommand } from "../../core/env.js";
import type { LogHub } from "../../core/log-hub.js";

export interface DiscoveredSocket {
  socketName: string;
  pid?: number;
}

/**
 * Parses `/proc/net/unix` output from Android to extract debuggable DevTools abstract sockets.
 */
export function parseAndroidDevtoolsSockets(procNetUnix: string): DiscoveredSocket[] {
  const seen = new Set<string>();
  const out: DiscoveredSocket[] = [];

  for (const match of procNetUnix.matchAll(
    /@([a-zA-Z0-9_.-]*(?:devtools_remote|stetho)[a-zA-Z0-9_.-]*)/g,
  )) {
    const socketName = match[1];
    if (!socketName || seen.has(socketName)) continue;
    seen.add(socketName);

    const pidMatch = socketName.match(/_(\d+)$/);
    out.push({
      socketName,
      pid: pidMatch?.[1] ? Number(pidMatch[1]) : undefined,
    });
  }
  return out;
}

interface CdpPending {
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface CdpSessionState {
  target: WebViewTarget;
  ws: WebSocket;
  nextId: number;
  pending: Map<number, CdpPending>;
  consoleSeq: number;
  consoleEntries: WebViewConsoleEntry[];
  networkMap: Map<string, WebViewNetworkEntry & { startTs?: number }>;
  networkOrder: string[];
}

function mapCdpConsoleLevel(type?: string): "debug" | "info" | "warn" | "error" {
  const t = (type ?? "").toLowerCase();
  if (t === "error" || t === "assert") return "error";
  if (t === "warning" || t === "warn") return "warn";
  if (t === "debug" || t === "trace") return "debug";
  return "info";
}

function formatCdpArgs(args?: Array<{ value?: unknown; description?: string; type?: string }>): string {
  if (!Array.isArray(args)) return "";
  return args
    .map((a) => {
      if (a.value !== undefined) {
        return typeof a.value === "string" ? a.value : JSON.stringify(a.value);
      }
      return a.description ?? `[${a.type ?? "unknown"}]`;
    })
    .join(" ");
}

export class AndroidWebViewDriver {
  private readonly forwardedPorts = new Map<string, number>();
  private readonly sessions = new Map<string, CdpSessionState>();

  constructor(private readonly logHub: LogHub) {}

  private async mapPidToProcess(deviceId: string): Promise<Map<number, string>> {
    const map = new Map<number, string>();
    const res = await execCommand("adb", ["-s", deviceId, "shell", "ps", "-A", "-o", "PID,NAME"], {
      timeoutMs: 6_000,
    });
    if (res.exitCode !== 0) return map;
    for (const line of res.stdout.split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\s+(\S+)$/);
      if (m?.[1] && m[2]) {
        map.set(Number(m[1]), m[2]);
      }
    }
    return map;
  }

  private async ensureForwardedPort(deviceId: string, socketName: string): Promise<number | null> {
    const key = `${deviceId}|${socketName}`;
    const existing = this.forwardedPorts.get(key);
    if (existing) return existing;

    const res = await execCommand(
      "adb",
      ["-s", deviceId, "forward", "tcp:0", `localabstract:${socketName}`],
      { timeoutMs: 6_000 },
    );
    const portStr = res.stdout.trim();
    if (res.exitCode === 0 && /^\d+$/.test(portStr)) {
      const port = Number(portStr);
      this.forwardedPorts.set(key, port);
      return port;
    }
    return null;
  }

  async listTargets(device: MobileDevice): Promise<WebViewTarget[]> {
    const [unixRes, pidMap] = await Promise.all([
      execCommand("adb", ["-s", device.id, "shell", "cat", "/proc/net/unix"], { timeoutMs: 8_000 }),
      this.mapPidToProcess(device.id),
    ]);
    if (unixRes.exitCode !== 0) return [];

    const sockets = parseAndroidDevtoolsSockets(unixRes.stdout);
    const targets: WebViewTarget[] = [];

    for (const sock of sockets) {
      const port = await this.ensureForwardedPort(device.id, sock.socketName);
      if (!port) continue;

      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3_000);
        const resp = await fetch(`http://127.0.0.1:${port}/json/list`, {
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (!resp.ok) continue;

        const pages = (await resp.json()) as Array<{
          id?: string;
          title?: string;
          url?: string;
          type?: string;
          webSocketDebuggerUrl?: string;
        }>;
        const appName = sock.pid ? pidMap.get(sock.pid) : undefined;

        for (const page of pages) {
          if (!page.id) continue;
          const rawType = (page.type ?? "page").toLowerCase();
          const mappedType: WebViewTarget["type"] =
            rawType === "service_worker"
              ? "service_worker"
              : rawType === "page"
                ? sock.socketName.includes("webview")
                  ? "webview"
                  : "page"
                : "other";

          // Rewrite ws URL to use our forwarded localhost port
          let wsUrl = page.webSocketDebuggerUrl;
          if (wsUrl) {
            wsUrl = wsUrl.replace(/^ws:\/\/[^/]+/, `ws://127.0.0.1:${port}`);
          } else {
            wsUrl = `ws://127.0.0.1:${port}/devtools/page/${page.id}`;
          }

          targets.push({
            id: `android:${device.id}:${sock.socketName}:${page.id}`,
            platform: "android",
            deviceId: device.id,
            appName,
            bundleId: appName?.split(":")[0],
            pid: sock.pid,
            title: page.title || "(untitled)",
            url: page.url || "",
            type: mappedType,
            socketName: sock.socketName,
            wsUrl,
            backend: "android-cdp",
          });
        }
      } catch {
        // Stale socket or closed WebView — remove cached forward
        this.forwardedPorts.delete(`${device.id}|${sock.socketName}`);
      }
    }

    return targets;
  }

  private async ensureSession(target: WebViewTarget): Promise<CdpSessionState> {
    const existing = this.sessions.get(target.id);
    if (existing && existing.ws.readyState === WebSocket.OPEN) {
      return existing;
    }

    if (!target.wsUrl) {
      throw new Error(`WebView target ${target.id} has no CDP WebSocket URL`);
    }

    const ws = new WebSocket(target.wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`CDP WebSocket connect timeout: ${target.wsUrl}`)), 6_000);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket connection failed: ${target.wsUrl}`));
      });
    });

    const state: CdpSessionState = {
      target,
      ws,
      nextId: 1,
      pending: new Map(),
      consoleSeq: 1,
      consoleEntries: [],
      networkMap: new Map(),
      networkOrder: [],
    };

    ws.addEventListener("message", (evt) => {
      let msg: { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string } };
      try {
        msg = JSON.parse(String(evt.data));
      } catch {
        return;
      }

      if (msg.id !== undefined) {
        const p = state.pending.get(msg.id);
        if (!p) return;
        clearTimeout(p.timer);
        state.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message ?? "CDP error"));
        else p.resolve(msg.result);
        return;
      }

      this.handleCdpEvent(state, msg.method ?? "", msg.params ?? {});
    });

    ws.addEventListener("close", () => {
      for (const [id, p] of state.pending.entries()) {
        clearTimeout(p.timer);
        p.reject(new Error("CDP WebSocket closed"));
        state.pending.delete(id);
      }
      if (this.sessions.get(target.id) === state) {
        this.sessions.delete(target.id);
      }
    });

    this.sessions.set(target.id, state);

    // Enable Runtime, Log, Network domains for live capture
    await Promise.allSettled([
      this.sendCdp(state, "Runtime.enable"),
      this.sendCdp(state, "Log.enable"),
      this.sendCdp(state, "Network.enable"),
    ]);

    return state;
  }

  private handleCdpEvent(
    state: CdpSessionState,
    method: string,
    params: Record<string, unknown>,
  ): void {
    const nowIso = new Date().toISOString();

    if (method === "Runtime.consoleAPICalled") {
      const level = mapCdpConsoleLevel(String(params.type ?? "log"));
      const text = formatCdpArgs(
        params.args as Array<{ value?: unknown; description?: string; type?: string }> | undefined,
      );
      const entry: WebViewConsoleEntry = {
        id: state.consoleSeq++,
        timestamp: nowIso,
        level,
        text,
      };
      state.consoleEntries.push(entry);
      if (state.consoleEntries.length > 500) state.consoleEntries.shift();

      this.logHub.ingest({
        timestamp: nowIso,
        epochMs: Date.now(),
        deviceId: state.target.deviceId,
        platform: "android",
        level,
        source: "webview",
        tag: state.target.title.slice(0, 40),
        process: state.target.appName,
        pid: state.target.pid,
        message: text,
      });
      return;
    }

    if (method === "Log.entryAdded") {
      const e = params.entry as { level?: string; text?: string; url?: string; lineNumber?: number } | undefined;
      if (!e?.text) return;
      const level = mapCdpConsoleLevel(e.level);
      state.consoleEntries.push({
        id: state.consoleSeq++,
        timestamp: nowIso,
        level,
        text: e.text,
        url: e.url,
        line: e.lineNumber,
      });
      if (state.consoleEntries.length > 500) state.consoleEntries.shift();
      return;
    }

    if (method === "Network.requestWillBeSent") {
      const requestId = String(params.requestId ?? "");
      const req = params.request as { method?: string; url?: string } | undefined;
      if (!requestId || !req?.url) return;
      state.networkMap.set(requestId, {
        requestId,
        timestamp: nowIso,
        method: req.method ?? "GET",
        url: req.url,
        failed: false,
        startTs: typeof params.timestamp === "number" ? params.timestamp : undefined,
      });
      state.networkOrder.push(requestId);
      while (state.networkOrder.length > 300) {
        const old = state.networkOrder.shift();
        if (old) state.networkMap.delete(old);
      }
      return;
    }

    if (method === "Network.responseReceived") {
      const requestId = String(params.requestId ?? "");
      const resp = params.response as { status?: number; statusText?: string; mimeType?: string } | undefined;
      const entry = state.networkMap.get(requestId);
      if (entry && resp) {
        entry.status = resp.status;
        entry.statusText = resp.statusText;
        entry.mimeType = resp.mimeType;
        if (entry.startTs !== undefined && typeof params.timestamp === "number") {
          entry.durationMs = Math.max(0, Math.round((params.timestamp - entry.startTs) * 1000));
        }
        if (resp.status !== undefined && resp.status >= 400) {
          entry.failed = true;
        }
      }
      return;
    }

    if (method === "Network.loadingFailed") {
      const requestId = String(params.requestId ?? "");
      const entry = state.networkMap.get(requestId);
      if (entry) {
        entry.failed = true;
        entry.errorText = String(params.errorText ?? "Network request failed");
      }
    }
  }

  private sendCdp<T = unknown>(
    state: CdpSessionState,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 10_000,
  ): Promise<T> {
    const id = state.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        state.pending.delete(id);
        reject(new Error(`CDP method '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      state.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      state.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(target: WebViewTarget, expression: string): Promise<WebViewEvalResult> {
    const state = await this.ensureSession(target);
    const res = await this.sendCdp<{
      result?: { type?: string; value?: unknown; description?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(state, "Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });

    if (res.exceptionDetails) {
      const exc =
        res.exceptionDetails.exception?.description ??
        res.exceptionDetails.text ??
        "JavaScript evaluation threw an exception";
      return {
        success: false,
        targetId: target.id,
        platform: "android",
        exception: exc,
        message: exc,
      };
    }

    return {
      success: true,
      targetId: target.id,
      platform: "android",
      resultType: res.result?.type,
      value: res.result?.value !== undefined ? res.result.value : res.result?.description,
      message: "Evaluated JavaScript expression via Android CDP",
    };
  }

  async inspect(
    target: WebViewTarget,
    options: { selector?: string; limit?: number } = {},
  ): Promise<{
    consoleEntries: WebViewConsoleEntry[];
    networkEntries: WebViewNetworkEntry[];
    domMatches?: Array<{ tag: string; id?: string; classes?: string; text?: string; outerHtml: string }>;
  }> {
    const state = await this.ensureSession(target);
    const limit = Math.min(Math.max(options.limit ?? 40, 1), 200);

    let domMatches:
      | Array<{ tag: string; id?: string; classes?: string; text?: string; outerHtml: string }>
      | undefined;

    if (options.selector) {
      const safeSel = JSON.stringify(options.selector);
      const evalRes = await this.evaluate(
        target,
        `(() => Array.from(document.querySelectorAll(${safeSel})).slice(0, 20).map(el => ({
          tag: el.tagName.toLowerCase(),
          id: el.id || undefined,
          classes: typeof el.className === 'string' && el.className ? el.className : undefined,
          text: (el.innerText || el.textContent || '').trim().slice(0, 200) || undefined,
          outerHtml: (el.outerHTML || '').slice(0, 600)
        })))()`,
      );
      if (evalRes.success && Array.isArray(evalRes.value)) {
        domMatches = evalRes.value as typeof domMatches;
      }
    }

    const consoleEntries = state.consoleEntries.slice(-limit);
    const networkEntries: WebViewNetworkEntry[] = state.networkOrder
      .slice(-limit)
      .map((id) => state.networkMap.get(id))
      .filter((e): e is WebViewNetworkEntry & { startTs?: number } => Boolean(e))
      .map(({ startTs: _ignore, ...clean }) => clean);

    return { consoleEntries, networkEntries, domMatches };
  }

  dispose(): void {
    for (const s of this.sessions.values()) {
      try {
        s.ws.close();
      } catch {
        // ignore
      }
    }
    this.sessions.clear();
  }
}
