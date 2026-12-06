import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CrashFrame, CrashReportSummary, MobileDevice } from "@mobile-pilot/shared";
import { ensureDir, execCommand, resolveExecutable } from "../core/env.js";
import type { LogHub } from "../core/log-hub.js";
import type { IosSidecarClient } from "../drivers/ios/sidecar-client.js";

interface IpsUsedImage {
  name?: string;
  path?: string;
  uuid?: string;
  base?: number;
  arch?: string;
}

interface IpsFrame {
  imageOffset?: number;
  imageIndex?: number;
  symbol?: string;
  symbolLocation?: number;
  sourceFile?: string;
  sourceLine?: number;
}

interface IpsBody {
  procName?: string;
  procPath?: string;
  bundleInfo?: { CFBundleIdentifier?: string };
  captureTime?: string;
  cpuType?: string;
  exception?: { type?: string; signal?: string; subtype?: string };
  termination?: { indicator?: string; reasons?: string[]; namespace?: string };
  faultingThread?: number;
  threads?: Array<{ frames?: IpsFrame[]; name?: string; triggered?: boolean }>;
  usedImages?: IpsUsedImage[];
}

function formatHex(num: number): string {
  return `0x${num.toString(16)}`;
}

/**
 * Parses Apple IPS v2 JSON crash logs (.ips) into a structured CrashReportSummary.
 */
export function parseIosIpsReport(
  rawContent: string,
  filePath?: string,
): {
  summary: CrashReportSummary;
  appImage?: { name: string; uuid?: string; base?: number; arch?: string };
  unsymbolicatedAddresses: Array<{ frameIdx: number; address: string }>;
} {
  const firstNewline = rawContent.indexOf("\n");
  let header: Record<string, unknown> = {};
  let body: IpsBody | null = null;

  if (firstNewline > 0) {
    try {
      header = JSON.parse(rawContent.slice(0, firstNewline)) as Record<string, unknown>;
      body = JSON.parse(rawContent.slice(firstNewline + 1)) as IpsBody;
    } catch {
      body = null;
    }
  }

  if (!body) {
    // Legacy plaintext .crash fallback
    const procMatch = rawContent.match(/^Process:\s+([^\[\n]+)/m);
    const excMatch = rawContent.match(/^Exception Type:\s+(.+)$/m);
    const lines = rawContent.split(/\r?\n/);
    const frames: CrashFrame[] = [];
    for (const line of lines) {
      const fm = line.match(/^(\d+)\s+(\S+)\s+(0x[0-9a-fA-F]+)\s+(.+)$/);
      if (fm && frames.length < 30) {
        frames.push({
          index: Number(fm[1]),
          binary: fm[2],
          address: fm[3],
          symbol: fm[4]?.trim() ?? "",
          isAppFrame: procMatch?.[1] ? fm[2] === procMatch[1].trim() : false,
        });
      }
    }
    return {
      summary: {
        id: path.basename(filePath ?? `ios-crash-${Date.now()}`),
        platform: "ios",
        kind: "crash",
        process: procMatch?.[1]?.trim() ?? "unknown",
        exceptionType: excMatch?.[1]?.trim(),
        filePath,
        symbolicated: frames.some((f) => f.symbol.includes("+") && !f.symbol.startsWith("0x")),
        frames,
        excerpt: lines.slice(0, 35).join("\n"),
      },
      unsymbolicatedAddresses: [],
    };
  }

  const procName =
    body.procName ?? (typeof header.app_name === "string" ? header.app_name : "unknown");
  const bundleId =
    body.bundleInfo?.CFBundleIdentifier ??
    (typeof header.bundleID === "string" ? header.bundleID : undefined);
  const usedImages = body.usedImages ?? [];
  const faultingIdx =
    body.faultingThread ??
    Math.max(
      0,
      (body.threads ?? []).findIndex((t) => t.triggered),
    );
  const rawFrames = body.threads?.[faultingIdx]?.frames ?? [];

  const appImageObj = usedImages.find(
    (img) => img.name === procName || (img.path && img.path.includes(`/${procName}.app/`)),
  );

  const frames: CrashFrame[] = [];
  const unsymbolicatedAddresses: Array<{ frameIdx: number; address: string }> = [];

  for (let i = 0; i < Math.min(rawFrames.length, 35); i++) {
    const f = rawFrames[i];
    if (!f) continue;
    const img = f.imageIndex !== undefined ? usedImages[f.imageIndex] : undefined;
    const binary = img?.name;
    const absAddr =
      img?.base !== undefined && f.imageOffset !== undefined
        ? formatHex(img.base + f.imageOffset)
        : undefined;
    const isAppFrame = Boolean(binary && binary === procName);
    const sym = f.symbol
      ? `${f.symbol}${f.symbolLocation !== undefined ? ` + ${f.symbolLocation}` : ""}`
      : absAddr ?? `offset+${f.imageOffset ?? 0}`;

    frames.push({
      index: i,
      binary,
      address: absAddr,
      symbol: sym,
      file: f.sourceFile,
      line: f.sourceLine,
      isAppFrame,
    });

    if (isAppFrame && !f.sourceFile && absAddr) {
      unsymbolicatedAddresses.push({ frameIdx: i, address: absAddr });
    }
  }

  const terminationReason = [
    body.termination?.indicator,
    ...(body.termination?.reasons ?? []),
  ]
    .filter(Boolean)
    .join(" | ") || undefined;

  const excerptLines = [
    `Process: ${procName}${bundleId ? ` (${bundleId})` : ""}`,
    `Exception: ${body.exception?.type ?? "unknown"} (${body.exception?.signal ?? ""}) ${body.exception?.subtype ?? ""}`.trim(),
    terminationReason ? `Termination: ${terminationReason}` : "",
    ...frames
      .slice(0, 15)
      .map(
        (fr) =>
          `  #${fr.index} ${fr.binary ?? "?"} ${fr.symbol}${fr.file ? ` (${fr.file}:${fr.line ?? "?"})` : ""}`,
      ),
  ].filter(Boolean);

  return {
    summary: {
      id: path.basename(filePath ?? `${procName}-${Date.now()}.ips`),
      platform: "ios",
      kind: "crash",
      process: procName,
      bundleId,
      timestamp: body.captureTime ?? (typeof header.timestamp === "string" ? header.timestamp : undefined),
      exceptionType: body.exception?.type,
      signal: body.exception?.signal,
      terminationReason,
      filePath,
      symbolicated: frames.some((f) => f.isAppFrame && Boolean(f.file)),
      frames,
      excerpt: excerptLines.join("\n"),
    },
    appImage: appImageObj?.name
      ? {
          name: appImageObj.name,
          uuid: appImageObj.uuid,
          base: appImageObj.base,
          arch: appImageObj.arch ?? (body.cpuType?.toLowerCase().includes("arm") ? "arm64" : "x86_64"),
        }
      : undefined,
    unsymbolicatedAddresses,
  };
}

/**
 * Parses Android crash / ANR text from `dumpsys dropbox` or `logcat` fatal stack traces.
 */
export function parseAndroidCrashText(
  raw: string,
  kind: "crash" | "anr" | "exception" = "crash",
  processHint?: string,
): CrashReportSummary | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const procMatch =
    trimmed.match(/Process:\s*([a-zA-Z0-9_.:]+)/) ??
    trimmed.match(/Cmd line:\s*([a-zA-Z0-9_.:]+)/);
  const process = procMatch?.[1] ?? processHint ?? "unknown";
  const excMatch = trimmed.match(/((?:java|kotlin|android)\.[a-zA-Z0-9_.]+(?:Exception|Error)(?::[^\n]*)?)/);
  const tsMatch = trimmed.match(/(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})/);

  const frames: CrashFrame[] = [];
  let idx = 0;
  for (const m of trimmed.matchAll(/^\s*at\s+([a-zA-Z0-9_.$<>]+)\(([^:)\n]+)(?::(\d+))?\)/gm)) {
    const symbol = m[1] ?? "";
    const file = m[2];
    const line = m[3] ? Number(m[3]) : undefined;
    const pkgPrefix = process.split(":")[0] ?? "";
    const isAppFrame = Boolean(pkgPrefix && symbol.startsWith(pkgPrefix));
    frames.push({
      index: idx++,
      symbol,
      file: file && file !== "Unknown Source" && file !== "Native Method" ? file : undefined,
      line,
      isAppFrame,
    });
    if (frames.length >= 35) break;
  }

  if (frames.length === 0 && !excMatch && kind !== "anr") {
    return null;
  }

  return {
    id: `android-${kind}-${Date.now()}`,
    platform: "android",
    kind,
    process,
    bundleId: process.split(":")[0],
    timestamp: tsMatch?.[1],
    exceptionType: excMatch?.[1]?.trim(),
    symbolicated: frames.some((f) => Boolean(f.file && f.line)),
    frames,
    excerpt: trimmed.split(/\r?\n/).slice(0, 35).join("\n"),
  };
}

function findMatchingDsym(searchRoots: string[], binaryName: string): string | undefined {
  const targetDsym = `${binaryName}.app.dSYM`;
  const targetAlt = `${binaryName}.dSYM`;
  let newest: { file: string; mtimeMs: number } | undefined;

  function walk(dir: string, depth: number): void {
    if (depth > 5 || !fs.existsSync(dir)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const full = path.join(dir, e.name);
      if (e.name === targetDsym || e.name === targetAlt) {
        const dwarfBin = path.join(full, "Contents", "Resources", "DWARF", binaryName);
        if (fs.existsSync(dwarfBin)) {
          const stat = fs.statSync(dwarfBin);
          if (!newest || stat.mtimeMs > newest.mtimeMs) {
            newest = { file: dwarfBin, mtimeMs: stat.mtimeMs };
          }
        }
        continue;
      }
      if (!e.name.endsWith(".dSYM") && !e.name.endsWith(".app") && e.name !== "node_modules") {
        walk(full, depth + 1);
      }
    }
  }

  for (const root of searchRoots) {
    walk(root, 0);
  }
  return newest?.file;
}

function findAndroidMappingFile(workspaceRoot?: string): string | undefined {
  if (!workspaceRoot || !fs.existsSync(workspaceRoot)) return undefined;
  let newest: { file: string; mtimeMs: number } | undefined;

  function walk(dir: string, depth: number): void {
    if (depth > 6) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isFile() && e.name === "mapping.txt" && full.includes(`${path.sep}mapping${path.sep}`)) {
        const stat = fs.statSync(full);
        if (!newest || stat.mtimeMs > newest.mtimeMs) {
          newest = { file: full, mtimeMs: stat.mtimeMs };
        }
      } else if (e.isDirectory() && e.name !== ".git" && e.name !== "node_modules") {
        walk(full, depth + 1);
      }
    }
  }

  walk(workspaceRoot, 0);
  return newest?.file;
}

export class CrashInspector {
  private readonly dsymCache = new Map<string, { file?: string; expiresAt: number }>();

  constructor(
    private readonly sidecar: IosSidecarClient,
    private readonly logHub: LogHub,
    private readonly dataDir: string,
  ) {}

  async inspect(options: {
    device: MobileDevice;
    bundleId?: string;
    processName?: string;
    workspaceRoot?: string;
    limit?: number;
    /** Fast count-only path for device_state_brief (skips dSYM tree walks, atos, and dropbox dumps) */
    quickCountOnly?: boolean;
  }): Promise<{ reports: CrashReportSummary[]; message: string; recentCount?: number }> {
    const limit = Math.min(Math.max(options.limit ?? 3, 1), 10);
    if (options.quickCountOnly) {
      const count = await this.quickCountRecentCrashes(options.device, options.bundleId, options.processName);
      return {
        reports: [],
        recentCount: count,
        message: `${count} recent crash indicator(s)`,
      };
    }
    if (options.device.platform === "ios") {
      return this.inspectIos(options.device, {
        bundleId: options.bundleId,
        processName: options.processName,
        workspaceRoot: options.workspaceRoot,
        limit,
      });
    }
    return this.inspectAndroid(options.device, {
      bundleId: options.bundleId,
      workspaceRoot: options.workspaceRoot,
      limit,
    });
  }

  private async quickCountRecentCrashes(
    device: MobileDevice,
    bundleId?: string,
    processName?: string,
  ): Promise<number> {
    if (device.platform === "ios" && device.kind === "simulator") {
      const diagDir = path.join(os.homedir(), "Library", "Logs", "DiagnosticReports");
      if (!fs.existsSync(diagDir)) return 0;
      const filter = (processName ?? bundleId?.split(".").at(-1) ?? "").toLowerCase();
      const recentCutoff = Date.now() - 10 * 60_000;
      try {
        let count = 0;
        for (const f of fs.readdirSync(diagDir)) {
          if (!f.endsWith(".ips") && !f.endsWith(".crash")) continue;
          if (filter && !f.toLowerCase().includes(filter)) continue;
          try {
            if (fs.statSync(path.join(diagDir, f)).mtimeMs >= recentCutoff) {
              count++;
            }
          } catch {
            // ignore vanished file
          }
        }
        return count;
      } catch {
        return 0;
      }
    }
    // Physical iOS or Android: check in-memory buffered fatal logs in O(1) without blocking
    const logRes = this.logHub.query(device, {
      minLevel: "error",
      regex: "FATAL EXCEPTION|AndroidRuntime|EXC_BAD_ACCESS|SIGABRT|SIGSEGV",
      limit: 10,
    });
    return logRes.entries.length;
  }

  private async symbolicateIosFrames(
    summary: CrashReportSummary,
    appImage: { name: string; uuid?: string; base?: number; arch?: string } | undefined,
    unsymbolicated: Array<{ frameIdx: number; address: string }>,
    workspaceRoot?: string,
  ): Promise<void> {
    if (!appImage || !appImage.base || unsymbolicated.length === 0) return;

    const searchRoots = [
      path.join(this.dataDir, "derived-data"),
      workspaceRoot ? path.join(workspaceRoot, "build") : "",
      path.join(os.homedir(), "Library", "Developer", "Xcode", "DerivedData"),
    ].filter(Boolean);

    const cacheKey = `${appImage.name}\0${searchRoots.join("|")}`;
    let dwarfBin: string | undefined;
    const cachedDsym = this.dsymCache.get(cacheKey);
    if (cachedDsym && Date.now() < cachedDsym.expiresAt) {
      dwarfBin = cachedDsym.file;
    } else {
      dwarfBin = findMatchingDsym(searchRoots, appImage.name);
      this.dsymCache.set(cacheKey, { file: dwarfBin, expiresAt: Date.now() + 30_000 });
    }
    if (!dwarfBin) return;

    const res = await execCommand(
      "xcrun",
      [
        "atos",
        "-arch",
        appImage.arch ?? "arm64",
        "-o",
        dwarfBin,
        "-l",
        formatHex(appImage.base),
        ...unsymbolicated.map((u) => u.address),
      ],
      { timeoutMs: 15_000 },
    );

    if (res.exitCode !== 0) return;
    const lines = res.stdout.trim().split(/\r?\n/);
    let anyResolved = false;

    for (let i = 0; i < unsymbolicated.length; i++) {
      const target = unsymbolicated[i];
      const resolved = lines[i]?.trim();
      if (!target || !resolved || resolved.startsWith("0x")) continue;

      const frame = summary.frames[target.frameIdx];
      if (!frame) continue;
      frame.symbol = resolved;
      const locMatch = resolved.match(/\(([^():\n]+\.(?:swift|m|mm|c|cpp|h)):(\d+)\)\s*$/);
      if (locMatch?.[1]) {
        frame.file = locMatch[1];
        frame.line = Number(locMatch[2]);
      }
      anyResolved = true;
    }

    if (anyResolved) {
      summary.symbolicated = true;
      summary.symbolSource = dwarfBin;
    }
  }

  private async inspectIos(
    device: MobileDevice,
    opts: { bundleId?: string; processName?: string; workspaceRoot?: string; limit: number },
  ): Promise<{ reports: CrashReportSummary[]; message: string }> {
    const filter = (opts.processName ?? opts.bundleId?.split(".").at(-1) ?? "").toLowerCase();
    const localFiles: string[] = [];

    if (device.kind === "simulator") {
      const diagDir = path.join(os.homedir(), "Library", "Logs", "DiagnosticReports");
      if (fs.existsSync(diagDir)) {
        const candidates = fs
          .readdirSync(diagDir)
          .filter((f) => f.endsWith(".ips") || f.endsWith(".crash"))
          .filter((f) => !filter || f.toLowerCase().includes(filter))
          .map((f) => {
            const full = path.join(diagDir, f);
            return { full, mtimeMs: fs.statSync(full).mtimeMs };
          })
          .sort((a, b) => b.mtimeMs - a.mtimeMs)
          .slice(0, opts.limit);
        localFiles.push(...candidates.map((c) => c.full));
      }
    } else {
      // Physical iOS: pull latest crash reports via pymobiledevice3 sidecar
      try {
        const crashOut = ensureDir(path.join(this.dataDir, "crashes", device.id));
        const list = await this.sidecar.listCrashes(device.udid ?? device.id, filter || undefined, opts.limit);
        for (const remote of list.files.slice(0, opts.limit)) {
          const pulled = await this.sidecar.pullCrash(device.udid ?? device.id, remote, crashOut);
          if (pulled.exists) localFiles.push(pulled.localPath);
        }
      } catch (err) {
        return {
          reports: [],
          message: `Physical iOS crash pull requires pymobiledevice3 sidecar: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    }

    const reports: CrashReportSummary[] = [];
    for (const file of localFiles) {
      try {
        const raw = fs.readFileSync(file, "utf8");
        const parsed = parseIosIpsReport(raw, file);
        if (
          opts.bundleId &&
          parsed.summary.bundleId &&
          parsed.summary.bundleId.toLowerCase() !== opts.bundleId.toLowerCase()
        ) {
          continue;
        }
        await this.symbolicateIosFrames(
          parsed.summary,
          parsed.appImage,
          parsed.unsymbolicatedAddresses,
          opts.workspaceRoot,
        );
        reports.push(parsed.summary);
      } catch {
        // skip unreadable crash file
      }
    }

    return {
      reports,
      message:
        reports.length > 0
          ? `Found ${reports.length} iOS crash report(s)${filter ? ` matching '${filter}'` : ""}`
          : `No recent iOS crash reports found${filter ? ` matching '${filter}'` : ""}`,
    };
  }

  private async inspectAndroid(
    device: MobileDevice,
    opts: { bundleId?: string; workspaceRoot?: string; limit: number },
  ): Promise<{ reports: CrashReportSummary[]; message: string }> {
    const reports: CrashReportSummary[] = [];
    const mappingFile = findAndroidMappingFile(opts.workspaceRoot);
    const retraceBin = mappingFile ? resolveExecutable("retrace") : null;

    // 1. Query dropbox crash & ANR entries in parallel
    const dropboxResults = await Promise.all(
      (
        [
          ["data_app_crash", "crash"],
          ["data_app_anr", "anr"],
        ] as const
      ).map(async ([tag, kind]) => ({
        kind,
        res: await execCommand(
          "adb",
          ["-s", device.id, "shell", "dumpsys", "dropbox", "--print", tag],
          { timeoutMs: 12_000, maxBuffer: 10 * 1024 * 1024 },
        ),
      })),
    );

    for (const { kind, res } of dropboxResults) {
      if (res.exitCode !== 0 || !res.stdout.trim()) continue;

      const blocks = res.stdout
        .split(/^========================================$/m)
        .map((b) => b.trim())
        .filter(Boolean)
        .reverse();

      for (const block of blocks) {
        if (opts.bundleId && !block.includes(opts.bundleId)) continue;
        let textToParse = block;
        let retraced = false;
        if (mappingFile && retraceBin) {
          const tmpStack = path.join(os.tmpdir(), `mp-stack-${process.pid}-${Date.now()}.txt`);
          fs.writeFileSync(tmpStack, block, "utf8");
          const rt = await execCommand(retraceBin, [mappingFile, tmpStack], { timeoutMs: 10_000 });
          fs.rmSync(tmpStack, { force: true });
          if (rt.exitCode === 0 && rt.stdout.trim()) {
            textToParse = rt.stdout;
            retraced = true;
          }
        }
        const parsed = parseAndroidCrashText(textToParse, kind, opts.bundleId);
        if (parsed) {
          if (retraced) {
            parsed.symbolicated = true;
            parsed.symbolSource = mappingFile;
          }
          reports.push(parsed);
          if (reports.length >= opts.limit) break;
        }
      }
      if (reports.length >= opts.limit) break;
    }

    // 2. Fallback: scan buffered logcat for recent AndroidRuntime FATAL EXCEPTION
    if (reports.length === 0) {
      const logRes = this.logHub.query(device, {
        minLevel: "error",
        regex: "FATAL EXCEPTION|AndroidRuntime|Exception:",
        limit: 80,
      });
      if (logRes.entries.length > 0) {
        const merged = logRes.entries.map((e) => e.message).join("\n");
        const parsed = parseAndroidCrashText(merged, "exception", opts.bundleId);
        if (parsed) reports.push(parsed);
      }
    }

    return {
      reports,
      message:
        reports.length > 0
          ? `Found ${reports.length} Android crash/ANR report(s)`
          : `No recent Android crashes or ANRs found${opts.bundleId ? ` for ${opts.bundleId}` : ""}`,
    };
  }
}
