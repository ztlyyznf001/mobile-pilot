import fs from "node:fs";
import path from "node:path";
import type { BuildResult, DetectedProject, MobileDevice } from "@mobile-pilot/shared";
import { ensureDir, execCommand } from "../core/env.js";
import { parseGradleOutput, parseXcodebuildOutput } from "./build-parser.js";

function writeBuildLog(dataDir: string, platform: string, content: string): string {
  const dir = ensureDir(path.join(dataDir, "builds"));
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const logPath = path.join(dir, `${platform}-${ts}.log`);
  fs.writeFileSync(logPath, content, "utf8");
  return logPath;
}

function findNewestMatchingFile(
  rootDir: string,
  predicate: (fullPath: string, entry: fs.Dirent) => boolean,
  maxDepth = 6,
): string | undefined {
  let newest: { file: string; mtimeMs: number } | undefined;

  function walk(dir: string, depth: number): void {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (predicate(fullPath, entry)) {
        try {
          const stat = fs.statSync(fullPath);
          if (!newest || stat.mtimeMs > newest.mtimeMs) {
            newest = { file: fullPath, mtimeMs: stat.mtimeMs };
          }
        } catch {
          // ignore
        }
        // Do not descend into .app bundles
        if (entry.name.endsWith(".app")) continue;
      }
      if (entry.isDirectory() && !entry.name.endsWith(".app") && !entry.name.endsWith(".dSYM")) {
        walk(fullPath, depth + 1);
      }
    }
  }

  walk(rootDir, 0);
  return newest?.file;
}

export interface IosBuildOptions {
  project: DetectedProject;
  device?: MobileDevice;
  scheme?: string;
  configuration?: string;
  teamId?: string;
  clean?: boolean;
  dataDir: string;
}

export async function buildIosApp(opts: IosBuildOptions): Promise<BuildResult> {
  const ios = opts.project.ios;
  if (!ios) {
    return {
      success: false,
      platform: "ios",
      durationMs: 0,
      command: "",
      errorCount: 1,
      warningCount: 0,
      diagnostics: [
        {
          severity: "error",
          category: "xcodebuild",
          message: `No iOS Xcode project/workspace detected under ${opts.project.workspaceRoot}`,
        },
      ],
      summary: "No iOS project detected.",
    };
  }

  const scheme = opts.scheme ?? ios.defaultScheme;
  if (!scheme) {
    return {
      success: false,
      platform: "ios",
      durationMs: 0,
      command: "",
      errorCount: 1,
      warningCount: 0,
      diagnostics: [
        {
          severity: "error",
          category: "xcodebuild",
          message: "Unable to determine Xcode scheme. Please pass 'scheme' explicitly.",
        },
      ],
      summary: "Missing Xcode scheme.",
    };
  }

  const configuration = opts.configuration ?? "Debug";
  const projectSlug = path.basename(ios.rootDir).replace(/[^a-zA-Z0-9_-]/g, "_");
  const derivedDataPath = ensureDir(path.join(opts.dataDir, "derived-data", projectSlug));

  const args: string[] = [];
  if (ios.workspacePath) {
    args.push("-workspace", ios.workspacePath);
  } else if (ios.projectPath) {
    args.push("-project", ios.projectPath);
  }

  args.push("-scheme", scheme, "-configuration", configuration, "-derivedDataPath", derivedDataPath);

  let expectedSdkSuffix = "iphoneos";
  if (opts.device?.kind === "simulator") {
    args.push("-destination", `platform=iOS Simulator,id=${opts.device.id}`);
    expectedSdkSuffix = "iphonesimulator";
  } else if (opts.device?.kind === "physical") {
    args.push("-destination", `platform=iOS,id=${opts.device.udid ?? opts.device.id}`);
    args.push("-allowProvisioningUpdates");
  } else {
    args.push("-destination", "generic/platform=iOS");
    args.push("-allowProvisioningUpdates");
  }

  const teamId = opts.teamId ?? ios.teamId;
  if (teamId && expectedSdkSuffix === "iphoneos") {
    args.push(`DEVELOPMENT_TEAM=${teamId}`);
  }

  if (opts.clean) args.push("clean");
  args.push("build");

  const cmdPreview = `xcodebuild ${args.join(" ")}`;
  const res = await execCommand("xcodebuild", args, {
    cwd: ios.rootDir,
    timeoutMs: 600_000,
    maxBuffer: 50 * 1024 * 1024,
  });

  const combined = `${res.stdout}\n${res.stderr}`;
  const logFilePath = writeBuildLog(opts.dataDir, "ios", combined);
  const parsed = parseXcodebuildOutput(combined);
  const success = res.exitCode === 0;

  let artifactPath: string | undefined;
  if (success) {
    const productsDir = path.join(
      derivedDataPath,
      "Build",
      "Products",
      `${configuration}-${expectedSdkSuffix}`,
    );
    artifactPath = findNewestMatchingFile(
      fs.existsSync(productsDir) ? productsDir : derivedDataPath,
      (_full, entry) => entry.isDirectory() && entry.name.endsWith(".app"),
      4,
    );
  }

  const summary = success
    ? `iOS build succeeded in ${(res.durationMs / 1000).toFixed(1)}s (${parsed.warningCount} warning(s))${
        artifactPath ? ` -> ${artifactPath}` : ""
      }`
    : `iOS build failed in ${(res.durationMs / 1000).toFixed(1)}s with ${parsed.errorCount} error(s). Full log: ${logFilePath}`;

  return {
    success,
    platform: "ios",
    durationMs: res.durationMs,
    command: cmdPreview,
    artifactPath,
    logFilePath,
    errorCount: parsed.errorCount,
    warningCount: parsed.warningCount,
    diagnostics: parsed.diagnostics,
    summary,
  };
}

export interface AndroidBuildOptions {
  project: DetectedProject;
  device?: MobileDevice;
  module?: string;
  variant?: string;
  clean?: boolean;
  dataDir: string;
}

export async function buildAndroidApp(opts: AndroidBuildOptions): Promise<BuildResult> {
  const android = opts.project.android;
  if (!android) {
    return {
      success: false,
      platform: "android",
      durationMs: 0,
      command: "",
      errorCount: 1,
      warningCount: 0,
      diagnostics: [
        {
          severity: "error",
          category: "gradle",
          message: `No Android Gradle project detected under ${opts.project.workspaceRoot}`,
        },
      ],
      summary: "No Android project detected.",
    };
  }

  const mod = (opts.module ?? android.defaultModule ?? "app").replace(/^:/, "");
  const rawVariant = opts.variant ?? android.defaultVariant ?? "Debug";
  const capitalizedVariant = rawVariant.charAt(0).toUpperCase() + rawVariant.slice(1);
  const assembleTask = `:${mod}:assemble${capitalizedVariant}`;

  const gradlew = android.gradlewPath ?? path.join(android.rootDir, "gradlew");
  const command = fs.existsSync(gradlew) ? gradlew : "gradle";

  const args: string[] = [];
  if (opts.clean) args.push(`:${mod}:clean`);
  args.push(assembleTask, "--console=plain");

  // Speed up builds by targeting only the connected device's ABI
  if (opts.device?.abi) {
    args.push(`-Pandroid.injected.build.abi=${opts.device.abi}`);
  }

  const cmdPreview = `${command} ${args.join(" ")}`;
  const res = await execCommand(command, args, {
    cwd: android.rootDir,
    timeoutMs: 600_000,
    maxBuffer: 50 * 1024 * 1024,
  });

  const combined = `${res.stdout}\n${res.stderr}`;
  const logFilePath = writeBuildLog(opts.dataDir, "android", combined);
  const parsed = parseGradleOutput(combined);
  const success = res.exitCode === 0;

  let artifactPath: string | undefined;
  if (success) {
    const apkDir = path.join(android.rootDir, ...mod.split(":"), "build", "outputs", "apk");
    artifactPath = findNewestMatchingFile(
      fs.existsSync(apkDir) ? apkDir : android.rootDir,
      (_full, entry) => entry.isFile() && entry.name.endsWith(".apk") && !entry.name.includes("androidTest"),
      5,
    );
  }

  const summary = success
    ? `Android build (${assembleTask}) succeeded in ${(res.durationMs / 1000).toFixed(1)}s${
        artifactPath ? ` -> ${artifactPath}` : ""
      }`
    : `Android build (${assembleTask}) failed in ${(res.durationMs / 1000).toFixed(1)}s with ${parsed.errorCount} error(s). Full log: ${logFilePath}`;

  return {
    success,
    platform: "android",
    durationMs: res.durationMs,
    command: cmdPreview,
    artifactPath,
    logFilePath,
    errorCount: parsed.errorCount,
    warningCount: parsed.warningCount,
    diagnostics: parsed.diagnostics,
    summary,
  };
}
