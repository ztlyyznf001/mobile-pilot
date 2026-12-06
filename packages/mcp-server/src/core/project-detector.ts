import fs from "node:fs";
import path from "node:path";
import {
  MobileProjectConfigSchema,
  type AndroidProjectInfo,
  type DetectedProject,
  type IosProjectInfo,
  type MobileProjectConfig,
  type Platform,
} from "@mobile-pilot/shared";

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "Pods",
  "DerivedData",
  "build",
  ".build",
  ".gradle",
  "dist",
  ".venv",
]);

function safeReadFile(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function listImmediateEntries(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function findFilesByPredicate(
  rootDir: string,
  predicate: (fullPath: string, entry: fs.Dirent) => boolean,
  maxDepth = 3,
): string[] {
  const results: string[] = [];

  function walk(current: string, depth: number): void {
    if (depth > maxDepth) return;
    for (const entry of listImmediateEntries(current)) {
      const fullPath = path.join(current, entry.name);
      if (predicate(fullPath, entry)) {
        results.push(fullPath);
      }
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name) && !entry.name.endsWith(".xcodeproj") && !entry.name.endsWith(".xcworkspace")) {
        walk(fullPath, depth + 1);
      }
    }
  }

  walk(rootDir, 0);
  return results;
}

function parseMobdevConfig(workspaceRoot: string): MobileProjectConfig | null {
  const configPath = path.join(workspaceRoot, ".mobdev.json");
  const raw = safeReadFile(configPath);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const result = MobileProjectConfigSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

function parseMobileDevAdapterMarkdown(workspaceRoot: string): MobileProjectConfig | null {
  const adapterPath = path.join(workspaceRoot, "docs", "mobile-dev-adapter.md");
  const raw = safeReadFile(adapterPath);
  if (!raw) return null;

  const bundleIds: string[] = [];
  const bundleMatches = raw.matchAll(
    /(?:bundle[_\s-]?id|application[_\s-]?id|包名)\s*[:：]\s*`?([a-zA-Z0-9_.-]+\.[a-zA-Z0-9_.-]+)`?/gi,
  );
  for (const m of bundleMatches) {
    if (m[1]) bundleIds.push(m[1]);
  }

  const schemeMatch = raw.match(/(?:scheme)\s*[:：]\s*`?([a-zA-Z0-9_.-]+)`?/i);
  const variantMatch = raw.match(/(?:variant|flavor)\s*[:：]\s*`?([a-zA-Z0-9_.-]+)`?/i);

  if (bundleIds.length === 0 && !schemeMatch && !variantMatch) {
    return null;
  }

  return {
    allowedBundleIds: Array.from(new Set(bundleIds)),
    ios: schemeMatch?.[1] ? { scheme: schemeMatch[1] } : undefined,
    android: variantMatch?.[1] ? { variant: variantMatch[1] } : undefined,
  };
}

function extractIosBundleIdsAndTeam(xcodeprojPath: string): {
  bundleIds: string[];
  teamId?: string;
  schemes: string[];
} {
  const pbxprojPath = path.join(xcodeprojPath, "project.pbxproj");
  const content = safeReadFile(pbxprojPath) ?? "";

  const bundleIds = new Set<string>();
  for (const match of content.matchAll(/PRODUCT_BUNDLE_IDENTIFIER\s*=\s*"?([^";\n]+)"?;/g)) {
    const val = match[1]?.trim();
    if (val && !val.includes("$(") && !val.includes("${") && val.includes(".")) {
      bundleIds.add(val);
    }
  }

  const teamMatch = content.match(/DEVELOPMENT_TEAM\s*=\s*"?([A-Z0-9]{10})"?;/);
  const teamId = teamMatch?.[1];

  const schemes = new Set<string>();
  const sharedSchemesDir = path.join(xcodeprojPath, "xcshareddata", "xcschemes");
  for (const entry of listImmediateEntries(sharedSchemesDir)) {
    if (entry.isFile() && entry.name.endsWith(".xcscheme")) {
      schemes.add(entry.name.replace(/\.xcscheme$/, ""));
    }
  }

  return {
    bundleIds: Array.from(bundleIds),
    teamId,
    schemes: Array.from(schemes),
  };
}

function detectIosProject(workspaceRoot: string, override?: MobileProjectConfig["ios"]): IosProjectInfo | undefined {
  const candidateRoots = [workspaceRoot, path.join(workspaceRoot, "ios")].filter((d) =>
    fs.existsSync(d),
  );

  let workspacePath: string | undefined;
  let projectPath: string | undefined;
  let packageSwiftPath: string | undefined;
  let iosRoot = workspaceRoot;

  for (const dir of candidateRoots) {
    const entries = listImmediateEntries(dir);
    const ws = entries.find(
      (e) => e.isDirectory() && e.name.endsWith(".xcworkspace") && e.name !== "project.xcworkspace",
    );
    const proj = entries.find((e) => e.isDirectory() && e.name.endsWith(".xcodeproj"));
    const spm = entries.find((e) => e.isFile() && e.name === "Package.swift");

    if (ws || proj || spm) {
      iosRoot = dir;
      if (ws) workspacePath = path.join(dir, ws.name);
      if (proj) projectPath = path.join(dir, proj.name);
      if (spm) packageSwiftPath = path.join(dir, spm.name);
      break;
    }
  }

  if (override?.workspace) {
    workspacePath = path.resolve(workspaceRoot, override.workspace);
  }
  if (override?.project) {
    projectPath = path.resolve(workspaceRoot, override.project);
  }

  if (!workspacePath && !projectPath && !packageSwiftPath) {
    return undefined;
  }

  const extracted = projectPath
    ? extractIosBundleIdsAndTeam(projectPath)
    : { bundleIds: [], teamId: undefined, schemes: [] };

  const bundleIds = Array.from(
    new Set([...(override?.bundleId ? [override.bundleId] : []), ...extracted.bundleIds]),
  );
  const schemes = Array.from(
    new Set([...(override?.scheme ? [override.scheme] : []), ...extracted.schemes]),
  );

  // Pick a non-test bundle ID as default when available
  const defaultBundleId =
    override?.bundleId ??
    bundleIds.find((id) => !/(Tests|UITests)$/i.test(id)) ??
    bundleIds[0];

  const defaultScheme =
    override?.scheme ??
    schemes.find((s) => !/(Tests|UITests)$/i.test(s)) ??
    schemes[0] ??
    (projectPath ? path.basename(projectPath, ".xcodeproj") : undefined);

  return {
    rootDir: iosRoot,
    workspacePath,
    projectPath,
    packageSwiftPath,
    schemes,
    bundleIds,
    defaultScheme,
    defaultBundleId,
    teamId: override?.teamId ?? extracted.teamId,
    usesCocoaPods: fs.existsSync(path.join(iosRoot, "Podfile")),
    usesSpm: Boolean(packageSwiftPath),
  };
}

function detectAndroidProject(
  workspaceRoot: string,
  override?: MobileProjectConfig["android"],
): AndroidProjectInfo | undefined {
  const candidateRoots = [
    override?.rootDir ? path.resolve(workspaceRoot, override.rootDir) : null,
    workspaceRoot,
    path.join(workspaceRoot, "android"),
  ].filter((d): d is string => Boolean(d && fs.existsSync(d)));

  let androidRoot: string | undefined;
  let gradlewPath: string | undefined;

  for (const dir of candidateRoots) {
    const gradlew = path.join(dir, "gradlew");
    const hasSettingsGradle =
      fs.existsSync(path.join(dir, "settings.gradle")) ||
      fs.existsSync(path.join(dir, "settings.gradle.kts"));
    const hasBuildGradle =
      fs.existsSync(path.join(dir, "build.gradle")) ||
      fs.existsSync(path.join(dir, "build.gradle.kts"));

    if (fs.existsSync(gradlew) || hasSettingsGradle || hasBuildGradle) {
      androidRoot = dir;
      if (fs.existsSync(gradlew)) gradlewPath = gradlew;
      break;
    }
  }

  if (!androidRoot) return undefined;

  const gradleFiles = findFilesByPredicate(
    androidRoot,
    (_full, entry) =>
      entry.isFile() && (entry.name === "build.gradle" || entry.name === "build.gradle.kts"),
    2,
  );

  const applicationIds = new Set<string>();
  const modules = new Set<string>();
  const flavors = new Set<string>();

  if (override?.applicationId) {
    applicationIds.add(override.applicationId);
  }

  for (const gradleFile of gradleFiles) {
    const content = safeReadFile(gradleFile) ?? "";
    const isAppModule =
      content.includes("com.android.application") ||
      content.includes("applicationId") ||
      path.basename(path.dirname(gradleFile)) === "app";

    const relDir = path.relative(androidRoot, path.dirname(gradleFile));
    if (relDir && relDir !== "." && isAppModule) {
      modules.add(relDir.split(path.sep).join(":"));
    }

    for (const match of content.matchAll(/applicationId\s*(?:=|\s)\s*["']([^"']+)["']/g)) {
      if (match[1]) applicationIds.add(match[1]);
    }
    for (const match of content.matchAll(/namespace\s*(?:=|\s)\s*["']([^"']+)["']/g)) {
      if (match[1] && isAppModule && applicationIds.size === 0) {
        applicationIds.add(match[1]);
      }
    }

    const flavorBlock = content.match(/productFlavors\s*\{([\s\S]*?)\n\s*\}/);
    if (flavorBlock?.[1]) {
      for (const fm of flavorBlock[1].matchAll(/(?:create\(["']([a-zA-Z0-9_]+)["']\)|^\s*([a-zA-Z0-9_]+)\s*\{)/gm)) {
        const name = fm[1] ?? fm[2];
        if (name && name !== "dimension") flavors.add(name);
      }
    }
  }

  // Fallback to AndroidManifest.xml package attribute
  if (applicationIds.size === 0) {
    const manifests = findFilesByPredicate(
      androidRoot,
      (_full, entry) => entry.isFile() && entry.name === "AndroidManifest.xml",
      4,
    );
    for (const manifest of manifests) {
      const content = safeReadFile(manifest) ?? "";
      const m = content.match(/package\s*=\s*"([^"]+)"/);
      if (m?.[1]) applicationIds.add(m[1]);
    }
  }

  const appIdList = Array.from(applicationIds);
  const moduleList = Array.from(modules);

  return {
    rootDir: androidRoot,
    gradlewPath,
    modules: moduleList,
    applicationIds: appIdList,
    defaultModule: override?.module ?? (moduleList.includes("app") ? "app" : moduleList[0] ?? "app"),
    defaultApplicationId: override?.applicationId ?? appIdList[0],
    defaultVariant: override?.variant ?? "Debug",
    flavors: Array.from(flavors),
  };
}

const projectDetectCache = new Map<string, { value: DetectedProject; expiresAt: number }>();
const PROJECT_DETECT_TTL_MS = 5_000;

export function detectMobileProject(workspaceRoot: string, forceRefresh = false): DetectedProject {
  const resolvedRoot = path.resolve(workspaceRoot);
  if (!forceRefresh) {
    const cached = projectDetectCache.get(resolvedRoot);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.value;
    }
  }
  const mobdevConfig = parseMobdevConfig(resolvedRoot);
  const adapterConfig = mobdevConfig ? null : parseMobileDevAdapterMarkdown(resolvedRoot);
  const effectiveConfig = mobdevConfig ?? adapterConfig ?? {};

  const configSource: DetectedProject["configSource"] = mobdevConfig
    ? "mobdev.json"
    : adapterConfig
      ? "mobile-dev-adapter.md"
      : "auto";

  const ios = detectIosProject(resolvedRoot, effectiveConfig.ios);
  const android = detectAndroidProject(resolvedRoot, effectiveConfig.android);

  const platforms: Platform[] = [];
  if (ios) platforms.push("ios");
  if (android) platforms.push("android");

  const allowedPackages = Array.from(
    new Set([
      ...(effectiveConfig.allowedBundleIds ?? []),
      ...(ios?.bundleIds ?? []),
      ...(android?.applicationIds ?? []),
    ]),
  );

  const result: DetectedProject = {
    workspaceRoot: resolvedRoot,
    configSource,
    platforms,
    ios,
    android,
    allowedPackages,
  };
  projectDetectCache.set(resolvedRoot, {
    value: result,
    expiresAt: Date.now() + PROJECT_DETECT_TTL_MS,
  });
  return result;
}
