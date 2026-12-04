import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import type {
  NetAssertResult,
  NetMockRule,
  NetTrafficEntry,
} from "@mobile-pilot/shared";
import { execCommand } from "../core/env.js";

const MAX_TRAFFIC_ENTRIES = 500;
const MAX_BODY_CAPTURE = 16 * 1024;

function matchesUrlPattern(url: string, pattern: string): boolean {
  try {
    return new RegExp(pattern, "i").test(url);
  } catch {
    return url.toLowerCase().includes(pattern.toLowerCase());
  }
}

function readStreamLimited(req: http.IncomingMessage, maxBytes = 256 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total <= maxBytes) chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function flattenHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    out[k] = Array.isArray(v) ? v.join(", ") : String(v);
  }
  return out;
}

export interface NetProxyStartOptions {
  port?: number;
  host?: string;
  upstreamBaseUrl?: string;
  androidDeviceId?: string;
  setAndroidGlobalProxy?: boolean;
}

export interface NetAssertOptions {
  urlPattern: string;
  method?: string;
  expectedStatus?: number;
  bodyContains?: string;
  sinceEpochMs?: number;
  minCount?: number;
  maxCount?: number;
  timeoutMs?: number;
}

export class NetMockProxyService {
  private server: http.Server | null = null;
  private listenPort: number | null = null;
  private listenHost = "127.0.0.1";
  private upstreamBaseUrl?: string;
  private rules: NetMockRule[] = [];
  private traffic: NetTrafficEntry[] = [];
  private nextEntryId = 1;
  private ruleSeq = 1;
  private attachedAndroidGlobalProxyDevice?: string;

  get isRunning(): boolean {
    return Boolean(this.server && this.listenPort !== null);
  }

  getStatus(): {
    running: boolean;
    host: string;
    port: number | null;
    baseUrl: string | null;
    upstreamBaseUrl?: string;
    ruleCount: number;
    rules: NetMockRule[];
    trafficCount: number;
    attachedAndroidGlobalProxyDevice?: string;
  } {
    return {
      running: this.isRunning,
      host: this.listenHost,
      port: this.listenPort,
      baseUrl: this.isRunning ? `http://${this.listenHost}:${this.listenPort}` : null,
      upstreamBaseUrl: this.upstreamBaseUrl,
      ruleCount: this.rules.length,
      rules: this.rules,
      trafficCount: this.traffic.length,
      attachedAndroidGlobalProxyDevice: this.attachedAndroidGlobalProxyDevice,
    };
  }

  async start(opts: NetProxyStartOptions = {}): Promise<ReturnType<NetMockProxyService["getStatus"]> & { notes: string[] }> {
    if (this.server) {
      if (opts.upstreamBaseUrl !== undefined) {
        this.upstreamBaseUrl = opts.upstreamBaseUrl.replace(/\/$/, "") || undefined;
      }
      return { ...this.getStatus(), notes: ["Proxy already running; updated upstreamBaseUrl if provided."] };
    }

    const host = opts.host ?? "127.0.0.1";
    const desiredPort = opts.port ?? 0;
    this.listenHost = host;
    this.upstreamBaseUrl = opts.upstreamBaseUrl?.replace(/\/$/, "");

    const srv = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    // Transparent HTTPS CONNECT tunneling + optional domain-level abort fault injection
    srv.on("connect", (req, clientSocket, head) => {
      this.handleConnectTunnel(req, clientSocket as net.Socket, head);
    });

    await new Promise<void>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(desiredPort, host, () => {
        srv.off("error", reject);
        resolve();
      });
    });

    const addr = srv.address() as AddressInfo;
    this.server = srv;
    this.listenPort = addr.port;
    const notes: string[] = [];

    if (opts.androidDeviceId) {
      const rev = await execCommand("adb", [
        "-s",
        opts.androidDeviceId,
        "reverse",
        `tcp:${addr.port}`,
        `tcp:${addr.port}`,
      ]);
      if (rev.exitCode === 0) {
        notes.push(`Reversed Android device tcp:${addr.port} -> host tcp:${addr.port}`);
      } else {
        notes.push(`adb reverse failed: ${(rev.stderr || rev.stdout).trim()}`);
      }

      if (opts.setAndroidGlobalProxy) {
        const proxySet = await execCommand("adb", [
          "-s",
          opts.androidDeviceId,
          "shell",
          "settings",
          "put",
          "global",
          "http_proxy",
          `127.0.0.1:${addr.port}`,
        ]);
        if (proxySet.exitCode === 0) {
          this.attachedAndroidGlobalProxyDevice = opts.androidDeviceId;
          notes.push(`Configured Android global http_proxy=127.0.0.1:${addr.port} (will auto-clear on stop)`);
        }
      }
    }

    return { ...this.getStatus(), notes };
  }

  async stop(): Promise<{ stopped: boolean; clearedAndroidProxy: boolean }> {
    let clearedAndroidProxy = false;
    if (this.attachedAndroidGlobalProxyDevice) {
      const devId = this.attachedAndroidGlobalProxyDevice;
      this.attachedAndroidGlobalProxyDevice = undefined;
      const res = await execCommand("adb", [
        "-s",
        devId,
        "shell",
        "settings",
        "put",
        "global",
        "http_proxy",
        ":0",
      ]);
      clearedAndroidProxy = res.exitCode === 0;
    }

    if (!this.server) {
      return { stopped: false, clearedAndroidProxy };
    }

    const srv = this.server;
    this.server = null;
    this.listenPort = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    return { stopped: true, clearedAndroidProxy };
  }

  addRule(input: {
    id?: string;
    method?: string;
    urlPattern: string;
    status?: number;
    headers?: Record<string, string>;
    body?: string;
    delayMs?: number;
    abort?: boolean;
    times?: number;
  }): NetMockRule {
    const id = input.id?.trim() || `rule-${this.ruleSeq++}`;
    const rule: NetMockRule = {
      id,
      method: input.method?.toUpperCase(),
      urlPattern: input.urlPattern,
      status: input.status ?? 200,
      headers: input.headers,
      body: input.body,
      delayMs: input.delayMs,
      abort: Boolean(input.abort),
      times: input.times,
      hits: 0,
    };
    // Replace existing rule with same ID or prepend so newest rule has highest priority
    this.rules = [rule, ...this.rules.filter((r) => r.id !== id)];
    return rule;
  }

  removeRule(id: string): boolean {
    const before = this.rules.length;
    this.rules = this.rules.filter((r) => r.id !== id);
    return this.rules.length < before;
  }

  clearRules(): void {
    this.rules = [];
  }

  clearTraffic(): void {
    this.traffic = [];
  }

  listTraffic(filter: {
    urlPattern?: string;
    method?: string;
    minStatus?: number;
    sinceEpochMs?: number;
    limit?: number;
  } = {}): NetTrafficEntry[] {
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const matched = this.traffic.filter((t) => {
      if (filter.sinceEpochMs !== undefined && t.epochMs < filter.sinceEpochMs) return false;
      if (filter.method && t.method.toUpperCase() !== filter.method.toUpperCase()) return false;
      if (filter.minStatus !== undefined && (t.status ?? 0) < filter.minStatus) return false;
      if (filter.urlPattern && !matchesUrlPattern(t.url, filter.urlPattern)) return false;
      return true;
    });
    return matched.slice(-limit);
  }

  private pushTraffic(entry: Omit<NetTrafficEntry, "id">): NetTrafficEntry {
    const full: NetTrafficEntry = { id: this.nextEntryId++, ...entry };
    if (this.traffic.length >= MAX_TRAFFIC_ENTRIES) {
      this.traffic.shift();
    }
    this.traffic.push(full);
    return full;
  }

  private findMatchingRule(method: string, url: string): NetMockRule | undefined {
    for (const rule of this.rules) {
      if (rule.times !== undefined && rule.hits >= rule.times) continue;
      if (rule.method && rule.method !== "*" && rule.method !== method.toUpperCase()) continue;
      if (matchesUrlPattern(url, rule.urlPattern)) {
        rule.hits++;
        return rule;
      }
    }
    return undefined;
  }

  private resolveTargetUrl(req: http.IncomingMessage): string | null {
    const rawUrl = req.url ?? "/";
    if (/^https?:\/\//i.test(rawUrl)) {
      return rawUrl;
    }
    if (this.upstreamBaseUrl) {
      return `${this.upstreamBaseUrl}${rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`}`;
    }
    return null;
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const start = Date.now();
    const method = (req.method ?? "GET").toUpperCase();
    const targetUrl = this.resolveTargetUrl(req) ?? `http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`;
    const reqHeaders = flattenHeaders(req.headers);
    const reqBuf = await readStreamLimited(req);
    const reqBodyStr = reqBuf.length > 0 ? reqBuf.subarray(0, MAX_BODY_CAPTURE).toString("utf8") : undefined;

    const rule = this.findMatchingRule(method, targetUrl);
    if (rule) {
      if (rule.delayMs && rule.delayMs > 0) {
        await new Promise((r) => setTimeout(r, rule.delayMs));
      }
      if (rule.abort) {
        this.pushTraffic({
          timestamp: new Date(start).toISOString(),
          epochMs: start,
          method,
          url: targetUrl,
          requestHeaders: reqHeaders,
          requestBody: reqBodyStr,
          durationMs: Date.now() - start,
          mocked: true,
          matchedRuleId: rule.id,
          aborted: true,
          error: "Connection aborted by mock rule",
        });
        res.socket?.destroy();
        return;
      }

      const bodyStr = rule.body ?? "";
      const respHeaders: Record<string, string> = {
        "x-mobile-pilot-mocked": rule.id,
        ...(bodyStr.trim().startsWith("{") || bodyStr.trim().startsWith("[")
          ? { "content-type": "application/json; charset=utf-8" }
          : { "content-type": "text/plain; charset=utf-8" }),
        ...(rule.headers ?? {}),
      };
      res.writeHead(rule.status, respHeaders);
      res.end(bodyStr);

      this.pushTraffic({
        timestamp: new Date(start).toISOString(),
        epochMs: start,
        method,
        url: targetUrl,
        requestHeaders: reqHeaders,
        requestBody: reqBodyStr,
        status: rule.status,
        responseHeaders: respHeaders,
        responseBody: bodyStr.slice(0, MAX_BODY_CAPTURE),
        durationMs: Date.now() - start,
        mocked: true,
        matchedRuleId: rule.id,
        aborted: false,
      });
      return;
    }

    // No mock rule matched — forward to upstream if resolvable
    const forwardUrl = this.resolveTargetUrl(req);
    if (!forwardUrl) {
      const msg = JSON.stringify({
        error: "No matching mock rule and no upstreamBaseUrl configured on Mobile Pilot proxy.",
        url: targetUrl,
      });
      res.writeHead(502, { "content-type": "application/json" });
      res.end(msg);
      this.pushTraffic({
        timestamp: new Date(start).toISOString(),
        epochMs: start,
        method,
        url: targetUrl,
        requestHeaders: reqHeaders,
        requestBody: reqBodyStr,
        status: 502,
        responseBody: msg,
        durationMs: Date.now() - start,
        mocked: false,
        aborted: false,
        error: "No upstream configured",
      });
      return;
    }

    try {
      const outHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(reqHeaders)) {
        const lower = k.toLowerCase();
        if (lower === "host" || lower === "connection" || lower === "proxy-connection" || lower === "content-length") {
          continue;
        }
        outHeaders[k] = v;
      }

      const upstreamRes = await fetch(forwardUrl, {
        method,
        headers: outHeaders,
        body: method === "GET" || method === "HEAD" || reqBuf.length === 0 ? undefined : new Uint8Array(reqBuf),
        redirect: "manual",
      });

      const respBuf = Buffer.from(await upstreamRes.arrayBuffer());
      const respHeaders: Record<string, string> = {};
      upstreamRes.headers.forEach((v, k) => {
        if (k.toLowerCase() === "transfer-encoding" || k.toLowerCase() === "content-encoding") return;
        respHeaders[k] = v;
      });
      respHeaders["content-length"] = String(respBuf.length);

      res.writeHead(upstreamRes.status, respHeaders);
      res.end(respBuf);

      this.pushTraffic({
        timestamp: new Date(start).toISOString(),
        epochMs: start,
        method,
        url: forwardUrl,
        requestHeaders: reqHeaders,
        requestBody: reqBodyStr,
        status: upstreamRes.status,
        responseHeaders: respHeaders,
        responseBody: respBuf.subarray(0, MAX_BODY_CAPTURE).toString("utf8"),
        durationMs: Date.now() - start,
        mocked: false,
        aborted: false,
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      res.writeHead(502, { "content-type": "text/plain" });
      res.end(`Upstream proxy error: ${errMsg}`);
      this.pushTraffic({
        timestamp: new Date(start).toISOString(),
        epochMs: start,
        method,
        url: forwardUrl,
        requestHeaders: reqHeaders,
        requestBody: reqBodyStr,
        status: 502,
        durationMs: Date.now() - start,
        mocked: false,
        aborted: false,
        error: errMsg,
      });
    }
  }

  private handleConnectTunnel(
    req: http.IncomingMessage,
    clientSocket: net.Socket,
    head: Buffer,
  ): void {
    const start = Date.now();
    const target = req.url ?? "";
    const [host, portStr] = target.split(":");
    const port = Number(portStr || 443);

    const rule = this.findMatchingRule("CONNECT", `https://${target}`);
    if (rule?.abort) {
      this.pushTraffic({
        timestamp: new Date(start).toISOString(),
        epochMs: start,
        method: "CONNECT",
        url: `https://${target}`,
        durationMs: Date.now() - start,
        mocked: true,
        matchedRuleId: rule.id,
        aborted: true,
        error: "HTTPS tunnel blocked by abort rule",
      });
      clientSocket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
      clientSocket.destroy();
      return;
    }

    const upstream = net.connect(port, host ?? "localhost", () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
      this.pushTraffic({
        timestamp: new Date(start).toISOString(),
        epochMs: start,
        method: "CONNECT",
        url: `https://${target}`,
        status: 200,
        durationMs: Date.now() - start,
        mocked: false,
        aborted: false,
      });
    });

    upstream.on("error", (err) => {
      this.pushTraffic({
        timestamp: new Date(start).toISOString(),
        epochMs: start,
        method: "CONNECT",
        url: `https://${target}`,
        status: 502,
        durationMs: Date.now() - start,
        mocked: false,
        aborted: false,
        error: err.message,
      });
      clientSocket.destroy();
    });
    clientSocket.on("error", () => upstream.destroy());
  }

  async assertTraffic(opts: NetAssertOptions): Promise<NetAssertResult> {
    const start = Date.now();
    const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 4_000, 100), 30_000);
    const minCount = opts.minCount ?? 1;

    const findMatches = (): NetTrafficEntry[] =>
      this.traffic.filter((entry) => {
        if (opts.sinceEpochMs !== undefined && entry.epochMs < opts.sinceEpochMs) return false;
        if (opts.method && entry.method.toUpperCase() !== opts.method.toUpperCase()) return false;
        if (!matchesUrlPattern(entry.url, opts.urlPattern)) return false;
        if (opts.expectedStatus !== undefined && entry.status !== opts.expectedStatus) return false;
        if (opts.bodyContains) {
          const hay = `${entry.requestBody ?? ""}\n${entry.responseBody ?? ""}`;
          if (!hay.toLowerCase().includes(opts.bodyContains.toLowerCase())) return false;
        }
        return true;
      });

    while (true) {
      const matches = findMatches();
      const meetsMin = matches.length >= minCount;
      const meetsMax = opts.maxCount === undefined || matches.length <= opts.maxCount;

      if (meetsMin && meetsMax && (opts.maxCount === undefined || Date.now() - start >= 300)) {
        return {
          passed: true,
          urlPattern: opts.urlPattern,
          matchedCount: matches.length,
          elapsedMs: Date.now() - start,
          matches: matches.slice(-15),
          message: `Network assertion passed: ${matches.length} request(s) matched '${opts.urlPattern}'`,
        };
      }

      if (Date.now() - start >= timeoutMs) {
        const finalMatches = findMatches();
        const finalOk =
          finalMatches.length >= minCount &&
          (opts.maxCount === undefined || finalMatches.length <= opts.maxCount);
        return {
          passed: finalOk,
          urlPattern: opts.urlPattern,
          matchedCount: finalMatches.length,
          elapsedMs: Date.now() - start,
          matches: finalMatches.slice(-15),
          message: finalOk
            ? `Network assertion passed: ${finalMatches.length} request(s) matched '${opts.urlPattern}'`
            : `Network assertion failed after ${timeoutMs}ms: expected ${minCount}${
                opts.maxCount !== undefined ? `..${opts.maxCount}` : "+"
              } match(es) for '${opts.urlPattern}', found ${finalMatches.length}`,
        };
      }

      await new Promise((r) => setTimeout(r, 200));
    }
  }
}
