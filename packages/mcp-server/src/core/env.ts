import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// Process-lifetime memoization caches to avoid repeated synchronous fs.existsSync/statSync storms
let cachedBasePathKey: string | null = null;
let cachedMergedPath: string | null = null;
let cachedJavaHome: string | undefined | null = null;
const executableCache = new Map<string, string | null>();

export function clearEnvCaches(): void {
  cachedBasePathKey = null;
  cachedMergedPath = null;
  cachedJavaHome = null;
  executableCache.clear();
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
}

export interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
}

/**
 * Returns an enriched PATH suitable for macOS GUI-spawned MCP servers where
 * Homebrew, Android SDK, and user tool directories are often missing.
 */
export function buildEnrichedEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const basePath = process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin";
  const androidRoot =
    process.env.ANDROID_HOME ||
    process.env.ANDROID_SDK_ROOT ||
    path.join(os.homedir(), "Library", "Android", "sdk");
  const cacheKey = `${basePath}\0${androidRoot}\0${process.env.JAVA_HOME ?? ""}`;

  if (cachedBasePathKey !== cacheKey || cachedMergedPath === null) {
    const home = os.homedir();
    const candidates = [
      "/opt/homebrew/bin",
      "/opt/homebrew/sbin",
      "/opt/homebrew/opt/openjdk/bin",
      "/opt/homebrew/opt/openjdk@17/bin",
      "/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin",
      "/usr/local/bin",
      path.join(home, ".local", "bin"),
      path.join(home, ".volta", "bin"),
      path.join(androidRoot, "platform-tools"),
      path.join(androidRoot, "emulator"),
      path.join(androidRoot, "cmdline-tools", "latest", "bin"),
    ];

    const existingSegments = basePath.split(path.delimiter).filter(Boolean);
    const merged = [...existingSegments];
    for (const dir of candidates) {
      if (!merged.includes(dir) && fs.existsSync(dir)) {
        merged.unshift(dir);
      }
    }

    let javaHome = process.env.JAVA_HOME;
    if (!javaHome) {
      const jbrHome = "/Applications/Android Studio.app/Contents/jbr/Contents/Home";
      if (fs.existsSync(jbrHome)) {
        javaHome = jbrHome;
      }
    }

    cachedBasePathKey = cacheKey;
    cachedMergedPath = merged.join(path.delimiter);
    cachedJavaHome = javaHome;
  }

  return {
    ...process.env,
    ...(cachedJavaHome ? { JAVA_HOME: cachedJavaHome } : {}),
    ...extra,
    PATH: extra?.PATH ?? cachedMergedPath,
  };
}

export function resolveExecutable(name: string, env?: NodeJS.ProcessEnv): string | null {
  if (name.includes(path.sep)) {
    const cached = executableCache.get(name);
    if (cached !== undefined) return cached;
    try {
      fs.accessSync(name, fs.constants.X_OK);
      executableCache.set(name, name);
      return name;
    } catch {
      executableCache.set(name, null);
      return null;
    }
  }

  const effectiveEnv = env ?? buildEnrichedEnv();
  const pathVal = effectiveEnv.PATH ?? "";
  const cacheKey = `${name}\0${pathVal}`;
  const cached = executableCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const pathDirs = pathVal.split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, name);
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        executableCache.set(cacheKey, candidate);
        return candidate;
      }
    } catch {
      // continue searching
    }
  }
  executableCache.set(cacheKey, null);
  return null;
}

export async function execCommand(
  command: string,
  args: string[],
  options: ExecOptions = {},
): Promise<ExecResult> {
  const start = Date.now();
  const env = buildEnrichedEnv(options.env);
  const resolved = resolveExecutable(command, env) ?? command;

  try {
    const { stdout, stderr } = await execFileAsync(resolved, args, {
      cwd: options.cwd,
      timeout: options.timeoutMs ?? 60_000,
      maxBuffer: options.maxBuffer ?? 20 * 1024 * 1024,
      env,
      encoding: "utf8",
    });
    return {
      stdout: stdout ?? "",
      stderr: stderr ?? "",
      exitCode: 0,
      timedOut: false,
      durationMs: Date.now() - start,
    };
  } catch (err: unknown) {
    const error = err as NodeJS.ErrnoException & {
      stdout?: string;
      stderr?: string;
      code?: number | string;
      killed?: boolean;
      signal?: string;
    };
    const exitCode = typeof error.code === "number" ? error.code : 1;
    const timedOut = Boolean(error.killed && error.signal === "SIGTERM");
    return {
      stdout: error.stdout ?? "",
      stderr: error.stderr ?? error.message ?? String(err),
      exitCode,
      timedOut,
      durationMs: Date.now() - start,
    };
  }
}

export async function execBinaryCommand(
  command: string,
  args: string[],
  options: ExecOptions = {},
): Promise<{ stdout: Buffer; stderr: string; exitCode: number; durationMs: number }> {
  const start = Date.now();
  const env = buildEnrichedEnv(options.env);
  const resolved = resolveExecutable(command, env) ?? command;

  try {
    const { stdout, stderr } = await execFileAsync(resolved, args, {
      cwd: options.cwd,
      timeout: options.timeoutMs ?? 30_000,
      maxBuffer: options.maxBuffer ?? 30 * 1024 * 1024,
      env,
      encoding: "buffer",
    });
    return {
      stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ""),
      stderr: Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr ?? ""),
      exitCode: 0,
      durationMs: Date.now() - start,
    };
  } catch (err: unknown) {
    const error = err as NodeJS.ErrnoException & {
      stdout?: Buffer | string;
      stderr?: Buffer | string;
      code?: number | string;
    };
    return {
      stdout: Buffer.isBuffer(error.stdout)
        ? error.stdout
        : Buffer.from(error.stdout ?? ""),
      stderr: Buffer.isBuffer(error.stderr)
        ? error.stderr.toString("utf8")
        : String(error.stderr ?? error.message ?? err),
      exitCode: typeof error.code === "number" ? error.code : 1,
      durationMs: Date.now() - start,
    };
  }
}

export function ensureDir(dirPath: string): string {
  fs.mkdirSync(dirPath, { recursive: true });
  return dirPath;
}
