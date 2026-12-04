import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  MobileDevice,
  SandboxEntry,
  SandboxListResult,
  SandboxReadResult,
  SandboxSqliteResult,
} from "@mobile-pilot/shared";
import { ensureDir, execBinaryCommand, execCommand } from "../core/env.js";

const MAX_TEXT_BYTES = 64 * 1024;

function sanitizeRelativePath(input?: string): string {
  const cleaned = (input ?? ".").replace(/\\/g, "/").replace(/^\/+/, "");
  const normalized = path.posix.normalize(cleaned || ".");
  if (normalized === ".." || normalized.startsWith("../")) {
    throw new Error(`Path traversal rejected: '${input}'`);
  }
  return normalized;
}

/**
 * Enforces strictly read-only SQLite inspection queries.
 */
export function validateReadOnlySql(sql: string): { valid: boolean; reason?: string } {
  const stripped = sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .trim();

  if (!stripped) {
    return { valid: false, reason: "SQL query is empty." };
  }

  // Disallow multiple statements separated by semicolons
  const withoutTrailingSemi = stripped.replace(/;+$/, "").trim();
  if (withoutTrailingSemi.includes(";")) {
    return { valid: false, reason: "Multiple SQL statements are not allowed in read-only sandbox_sqlite." };
  }

  const forbidden =
    /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|ATTACH|DETACH|VACUUM|REINDEX|BEGIN|COMMIT|ROLLBACK|SAVEPOINT)\b/i;
  if (forbidden.test(withoutTrailingSemi)) {
    return {
      valid: false,
      reason: "Blocked write/DDL SQL keyword: sandbox_sqlite only permits read-only SELECT/PRAGMA/EXPLAIN queries.",
    };
  }

  const allowedStart = /^(SELECT|WITH|EXPLAIN|PRAGMA\s+(?:table_info|table_xinfo|index_list|index_info|foreign_key_list|database_list)\b)/i;
  if (!allowedStart.test(withoutTrailingSemi)) {
    return {
      valid: false,
      reason: "Query must start with SELECT, WITH, EXPLAIN, or a read-only PRAGMA (table_info, index_list, etc.).",
    };
  }

  return { valid: true };
}

/**
 * Parses Android SharedPreferences XML (`<map><string name="...">...</string></map>`) into a plain object.
 */
export function parseSharedPrefsXml(xml: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  for (const m of xml.matchAll(/<string\s+name="([^"]+)">([\s\S]*?)<\/string>/g)) {
    if (m[1]) out[m[1]] = m[2] ?? "";
  }
  for (const m of xml.matchAll(/<(int|long|float|boolean)\s+name="([^"]+)"\s+value="([^"]*)"\s*\/>/g)) {
    const [, type, key, val] = m;
    if (!key) continue;
    if (type === "boolean") out[key] = val === "true";
    else if (type === "int" || type === "long" || type === "float") out[key] = Number(val);
  }
  for (const m of xml.matchAll(/<set\s+name="([^"]+)">([\s\S]*?)<\/set>/g)) {
    const key = m[1];
    const body = m[2] ?? "";
    if (!key) continue;
    const items: string[] = [];
    for (const sm of body.matchAll(/<string>([\s\S]*?)<\/string>/g)) {
      items.push(sm[1] ?? "");
    }
    out[key] = items;
  }

  return out;
}

function parseLsLaOutput(output: string, baseRelPath: string): SandboxEntry[] {
  const entries: SandboxEntry[] = [];
  for (const line of output.split(/\r?\n/)) {
    const m = line.match(
      /^([dl\-cbps])[rwxstST\-]{9}\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}|\S+\s+\d+\s+[\d:]+)\s+(.+)$/,
    );
    if (!m) continue;
    const typeCh = m[1];
    const size = Number(m[2]);
    const modifiedAt = m[3];
    const rawName = m[4]?.trim() ?? "";
    const name = typeCh === "l" ? rawName.split(" -> ")[0] ?? rawName : rawName;
    if (!name || name === "." || name === "..") continue;

    const rel = baseRelPath === "." ? name : path.posix.join(baseRelPath, name);
    entries.push({
      name,
      path: rel,
      kind: typeCh === "d" ? "dir" : typeCh === "l" ? "symlink" : "file",
      size,
      modifiedAt,
    });
  }
  return entries;
}

export class SandboxInspector {
  constructor(private readonly dataDir: string) {}

  private async getIosSimulatorContainer(device: MobileDevice, bundleId: string): Promise<string> {
    const res = await execCommand(
      "xcrun",
      ["simctl", "get_app_container", device.id, bundleId, "data"],
      { timeoutMs: 10_000 },
    );
    if (res.exitCode !== 0 || !res.stdout.trim()) {
      throw new Error(`Unable to locate iOS Simulator data container for ${bundleId}: ${res.stderr.trim()}`);
    }
    return res.stdout.trim();
  }

  private async verifyAndroidDebuggable(device: MobileDevice, bundleId: string): Promise<void> {
    const res = await execCommand(
      "adb",
      ["-s", device.id, "shell", "dumpsys", "package", bundleId],
      { timeoutMs: 8_000 },
    );
    if (res.exitCode !== 0 || !res.stdout.includes("Package [")) {
      throw new Error(`Android package '${bundleId}' is not installed on ${device.name}`);
    }
    if (!res.stdout.includes("DEBUGGABLE")) {
      throw new Error(
        `Android package '${bundleId}' is NOT debuggable (Release build). 'adb run-as' sandbox inspection requires a debuggable APK.`,
      );
    }
  }

  async list(
    device: MobileDevice,
    bundleId: string,
    relativePath?: string,
  ): Promise<SandboxListResult> {
    const rel = sanitizeRelativePath(relativePath);

    if (device.platform === "ios" && device.kind === "simulator") {
      const container = await this.getIosSimulatorContainer(device, bundleId);
      const targetDir = path.resolve(container, rel);
      if (!targetDir.startsWith(container)) {
        throw new Error("Path escapes app sandbox container");
      }
      if (!fs.existsSync(targetDir)) {
        return {
          success: false,
          deviceId: device.id,
          platform: "ios",
          bundleId,
          path: rel,
          backend: "simctl-container",
          entries: [],
          message: `Path does not exist in sandbox: ${rel}`,
        };
      }
      const dirents = fs.readdirSync(targetDir, { withFileTypes: true });
      const entries: SandboxEntry[] = dirents.map((d) => {
        const full = path.join(targetDir, d.name);
        let size: number | undefined;
        let modifiedAt: string | undefined;
        try {
          const st = fs.statSync(full);
          size = st.size;
          modifiedAt = st.mtime.toISOString();
        } catch {
          // ignore broken symlinks
        }
        return {
          name: d.name,
          path: rel === "." ? d.name : path.posix.join(rel, d.name),
          kind: d.isDirectory() ? "dir" : d.isSymbolicLink() ? "symlink" : "file",
          size,
          modifiedAt,
        };
      });
      entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
      return {
        success: true,
        deviceId: device.id,
        platform: "ios",
        bundleId,
        path: rel,
        backend: "simctl-container",
        entries,
        message: `Listed ${entries.length} item(s) in iOS simulator sandbox (${rel})`,
      };
    }

    if (device.platform === "ios" && device.kind === "physical") {
      const tmpJson = path.join(os.tmpdir(), `mp-sandbox-ls-${process.pid}-${Date.now()}.json`);
      try {
        const args = [
          "devicectl",
          "device",
          "info",
          "files",
          "--device",
          device.id,
          "--domain-type",
          "appDataContainer",
          "--domain-identifier",
          bundleId,
          "--json-output",
          tmpJson,
        ];
        if (rel !== ".") args.push("--subdirectory", rel);
        const res = await execCommand("xcrun", args, { timeoutMs: 20_000 });
        if (res.exitCode !== 0 || !fs.existsSync(tmpJson)) {
          return {
            success: false,
            deviceId: device.id,
            platform: "ios",
            bundleId,
            path: rel,
            backend: "devicectl-files",
            entries: [],
            message: (res.stderr || res.stdout).trim() || "devicectl sandbox list failed",
          };
        }
        const parsed = JSON.parse(fs.readFileSync(tmpJson, "utf8")) as {
          result?: {
            files?: Array<{
              name?: string;
              relativePath?: string;
              resources?: { isDirectory?: boolean; fileSize?: number; lastModDate?: string };
            }>;
          };
        };
        const entries: SandboxEntry[] = (parsed.result?.files ?? []).map((f) => ({
          name: f.name ?? path.posix.basename(f.relativePath ?? ""),
          path: f.relativePath ?? (rel === "." ? f.name ?? "" : path.posix.join(rel, f.name ?? "")),
          kind: f.resources?.isDirectory ? "dir" : "file",
          size: f.resources?.fileSize,
          modifiedAt: f.resources?.lastModDate,
        }));
        return {
          success: true,
          deviceId: device.id,
          platform: "ios",
          bundleId,
          path: rel,
          backend: "devicectl-files",
          entries,
          message: `Listed ${entries.length} item(s) in physical iOS sandbox (${rel})`,
        };
      } finally {
        fs.rmSync(tmpJson, { force: true });
      }
    }

    // Android via `adb shell run-as <pkg> ls -la`
    await this.verifyAndroidDebuggable(device, bundleId);
    const res = await execCommand(
      "adb",
      ["-s", device.id, "shell", "run-as", bundleId, "ls", "-la", rel],
      { timeoutMs: 10_000 },
    );
    if (res.exitCode !== 0) {
      return {
        success: false,
        deviceId: device.id,
        platform: "android",
        bundleId,
        path: rel,
        backend: "adb-run-as",
        entries: [],
        message: (res.stderr || res.stdout).trim(),
      };
    }
    const entries = parseLsLaOutput(res.stdout, rel);
    return {
      success: true,
      deviceId: device.id,
      platform: "android",
      bundleId,
      path: rel,
      backend: "adb-run-as",
      entries,
      message: `Listed ${entries.length} item(s) in Android sandbox (${rel})`,
    };
  }

  private async materializeFile(
    device: MobileDevice,
    bundleId: string,
    relPath: string,
  ): Promise<{ localPath: string; cleanup: () => void }> {
    if (device.platform === "ios" && device.kind === "simulator") {
      const container = await this.getIosSimulatorContainer(device, bundleId);
      const localPath = path.resolve(container, relPath);
      if (!localPath.startsWith(container) || !fs.existsSync(localPath)) {
        throw new Error(`Sandbox file not found: ${relPath}`);
      }
      return { localPath, cleanup: () => {} };
    }

    const tmpDir = ensureDir(path.join(this.dataDir, "sandbox-cache", `${process.pid}-${Date.now()}`));
    const dest = path.join(tmpDir, path.posix.basename(relPath));

    if (device.platform === "ios" && device.kind === "physical") {
      const res = await execCommand(
        "xcrun",
        [
          "devicectl",
          "device",
          "copy",
          "from",
          "--device",
          device.id,
          "--domain-type",
          "appDataContainer",
          "--domain-identifier",
          bundleId,
          "--source",
          relPath,
          "--destination",
          dest,
        ],
        { timeoutMs: 25_000 },
      );
      if (res.exitCode !== 0 || !fs.existsSync(dest)) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        throw new Error(`devicectl copy failed for '${relPath}': ${(res.stderr || res.stdout).trim()}`);
      }
      return {
        localPath: dest,
        cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
      };
    }

    // Android: adb exec-out run-as <pkg> cat <relPath>
    await this.verifyAndroidDebuggable(device, bundleId);
    const binRes = await execBinaryCommand(
      "adb",
      ["-s", device.id, "exec-out", "run-as", bundleId, "cat", relPath],
      { timeoutMs: 20_000 },
    );
    if (binRes.exitCode !== 0) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      throw new Error(`adb run-as cat failed for '${relPath}': ${binRes.stderr.trim()}`);
    }
    fs.writeFileSync(dest, binRes.stdout);
    return {
      localPath: dest,
      cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
    };
  }

  async readFile(
    device: MobileDevice,
    bundleId: string,
    relativePath: string,
  ): Promise<SandboxReadResult> {
    const rel = sanitizeRelativePath(relativePath);
    const { localPath, cleanup } = await this.materializeFile(device, bundleId, rel);
    try {
      const stat = fs.statSync(localPath);
      const lower = rel.toLowerCase();

      // Auto-parse Apple .plist (binary or XML) into clean JSON via macOS plutil
      if (lower.endsWith(".plist")) {
        const pl = await execCommand("/usr/bin/plutil", ["-convert", "json", "-o", "-", localPath], {
          timeoutMs: 8_000,
        });
        if (pl.exitCode === 0) {
          const parsed = JSON.parse(pl.stdout);
          return {
            success: true,
            deviceId: device.id,
            platform: device.platform,
            bundleId,
            path: rel,
            format: "plist",
            byteSize: stat.size,
            truncated: false,
            parsed,
            message: `Parsed Apple plist (${stat.size} bytes)`,
          };
        }
      }

      const rawBuf = fs.readFileSync(localPath);
      const truncated = rawBuf.length > MAX_TEXT_BYTES;
      const slice = truncated ? rawBuf.subarray(0, MAX_TEXT_BYTES) : rawBuf;

      // Detect binary
      const hasNull = slice.subarray(0, 512).includes(0);
      if (hasNull) {
        return {
          success: true,
          deviceId: device.id,
          platform: device.platform,
          bundleId,
          path: rel,
          format: "binary",
          byteSize: stat.size,
          truncated: true,
          message: `Binary file (${stat.size} bytes). If this is a SQLite DB, use sandbox_sqlite instead.`,
        };
      }

      const text = slice.toString("utf8");

      if (lower.endsWith(".json") && !truncated) {
        try {
          return {
            success: true,
            deviceId: device.id,
            platform: device.platform,
            bundleId,
            path: rel,
            format: "json",
            byteSize: stat.size,
            truncated: false,
            parsed: JSON.parse(text),
            message: `Parsed JSON file (${stat.size} bytes)`,
          };
        } catch {
          // fall through to text
        }
      }

      if (lower.endsWith(".xml") && rel.includes("shared_prefs")) {
        return {
          success: true,
          deviceId: device.id,
          platform: device.platform,
          bundleId,
          path: rel,
          format: "xml",
          byteSize: stat.size,
          truncated,
          parsed: parseSharedPrefsXml(text),
          text,
          message: `Parsed Android SharedPreferences XML (${stat.size} bytes)`,
        };
      }

      return {
        success: true,
        deviceId: device.id,
        platform: device.platform,
        bundleId,
        path: rel,
        format: lower.endsWith(".xml") ? "xml" : "text",
        byteSize: stat.size,
        truncated,
        text,
        message: `Read ${stat.size} bytes${truncated ? ` (truncated to ${MAX_TEXT_BYTES} bytes)` : ""}`,
      };
    } finally {
      cleanup();
    }
  }

  async querySqlite(options: {
    device: MobileDevice;
    bundleId: string;
    dbPath: string;
    sql?: string;
    mode?: "tables" | "schema" | "query";
    maxRows?: number;
  }): Promise<SandboxSqliteResult> {
    const rel = sanitizeRelativePath(options.dbPath);
    const mode = options.mode ?? (options.sql ? "query" : "tables");
    const maxRows = Math.min(Math.max(options.maxRows ?? 50, 1), 200);

    if (mode === "query") {
      if (!options.sql) {
        throw new Error("sql parameter is required when mode is 'query'");
      }
      const check = validateReadOnlySql(options.sql);
      if (!check.valid) {
        throw new Error(check.reason ?? "Rejected non-read-only SQL query");
      }
    }

    const { localPath, cleanup } = await this.materializeFile(options.device, options.bundleId, rel);
    try {
      const effectiveSql =
        mode === "tables"
          ? "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name;"
          : mode === "schema"
            ? "SELECT name, sql FROM sqlite_master WHERE type IN ('table', 'view') AND sql IS NOT NULL ORDER BY name;"
            : `${options.sql!.trim().replace(/;+$/, "")};`;

      const res = await execCommand(
        "/usr/bin/sqlite3",
        ["-readonly", "-json", localPath, effectiveSql],
        { timeoutMs: 12_000 },
      );

      if (res.exitCode !== 0) {
        return {
          success: false,
          deviceId: options.device.id,
          platform: options.device.platform,
          bundleId: options.bundleId,
          dbPath: rel,
          mode,
          truncated: false,
          message: `sqlite3 error: ${(res.stderr || res.stdout).trim()}`,
        };
      }

      const rawOut = res.stdout.trim();
      const rows: Array<Record<string, unknown>> = rawOut ? (JSON.parse(rawOut) as Array<Record<string, unknown>>) : [];

      if (mode === "tables") {
        const tables = rows.map((r) => String(r.name ?? "")).filter(Boolean);
        return {
          success: true,
          deviceId: options.device.id,
          platform: options.device.platform,
          bundleId: options.bundleId,
          dbPath: rel,
          mode,
          tables,
          rowCount: tables.length,
          truncated: false,
          message: `Found ${tables.length} table(s) in ${rel}`,
        };
      }

      if (mode === "schema") {
        const schemaSql = rows.map((r) => ({
          name: String(r.name ?? ""),
          sql: String(r.sql ?? ""),
        }));
        return {
          success: true,
          deviceId: options.device.id,
          platform: options.device.platform,
          bundleId: options.bundleId,
          dbPath: rel,
          mode,
          schemaSql,
          rowCount: schemaSql.length,
          truncated: false,
          message: `Extracted schema for ${schemaSql.length} table(s)`,
        };
      }

      const truncated = rows.length > maxRows;
      const sliced = truncated ? rows.slice(0, maxRows) : rows;
      return {
        success: true,
        deviceId: options.device.id,
        platform: options.device.platform,
        bundleId: options.bundleId,
        dbPath: rel,
        mode,
        rows: sliced,
        rowCount: sliced.length,
        truncated,
        message: `Returned ${sliced.length} row(s)${truncated ? ` (truncated from ${rows.length})` : ""}`,
      };
    } finally {
      cleanup();
    }
  }
}
