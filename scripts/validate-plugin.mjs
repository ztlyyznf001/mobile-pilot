#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const targetRoot = path.resolve(process.argv[2] ?? path.resolve(__dirname, ".."));

const ALLOWED_MANIFEST_KEYS = new Set([
  "name",
  "displayName",
  "version",
  "description",
  "logo",
  "suggestedPrompts",
  "author",
  "homepage",
  "repository",
  "disabled",
]);

const ALLOWED_LOGO_EXTS = new Set([".png", ".svg", ".jpg", ".jpeg", ".webp"]);

const errors = [];
const warnings = [];

function fail(msg) {
  errors.push(msg);
}
function warn(msg) {
  warnings.push(msg);
}

// 1. Validate plugin.json
const manifestPath = path.join(targetRoot, "plugin.json");
if (!fs.existsSync(manifestPath)) {
  fail(`Missing plugin.json at ${manifestPath}`);
} else {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (err) {
    fail(`Invalid JSON in plugin.json: ${err.message}`);
  }

  if (manifest && typeof manifest === "object") {
    for (const key of Object.keys(manifest)) {
      if (!ALLOWED_MANIFEST_KEYS.has(key)) {
        fail(`plugin.json has unknown top-level key '${key}' (silently discarded by Antigravity)`);
      }
    }

    if (typeof manifest.name !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(manifest.name)) {
      fail(`plugin.json 'name' must be lowercase kebab-case, got: ${JSON.stringify(manifest.name)}`);
    }
    if (typeof manifest.description !== "string" || manifest.description.trim().length < 20) {
      fail("plugin.json 'description' must be a clear non-empty string (>=20 chars)");
    }
    if (typeof manifest.version !== "string" || !/^\d+\.\d+\.\d+(-[a-zA-Z0-9.-]+)?$/.test(manifest.version)) {
      fail(`plugin.json 'version' must be semver, got: ${JSON.stringify(manifest.version)}`);
    }

    if (manifest.logo) {
      if (typeof manifest.logo !== "string" || manifest.logo.startsWith("/") || /^https?:\/\//.test(manifest.logo)) {
        fail(`plugin.json 'logo' must be a relative path, got: ${manifest.logo}`);
      } else {
        const ext = path.extname(manifest.logo).toLowerCase();
        if (!ALLOWED_LOGO_EXTS.has(ext)) {
          fail(`plugin.json 'logo' has unsupported extension '${ext}'`);
        }
        const absLogo = path.join(targetRoot, manifest.logo);
        if (!fs.existsSync(absLogo)) {
          fail(`plugin.json 'logo' file does not exist: ${manifest.logo}`);
        }
      }
    }

    if (manifest.suggestedPrompts !== undefined) {
      if (!Array.isArray(manifest.suggestedPrompts) || manifest.suggestedPrompts.length === 0) {
        fail("plugin.json 'suggestedPrompts' must be a non-empty array");
      } else if (manifest.suggestedPrompts.length > 3) {
        fail(`plugin.json 'suggestedPrompts' supports at most 3 prompts, got ${manifest.suggestedPrompts.length}`);
      }
    }

    if (manifest.homepage && (typeof manifest.homepage !== "string" || !manifest.homepage.startsWith("https://"))) {
      fail(`plugin.json 'homepage' must be an https:// URL, got: ${manifest.homepage}`);
    }
    if (manifest.repository) {
      const repoUrl = typeof manifest.repository === "string" ? manifest.repository : manifest.repository?.url;
      if (typeof repoUrl !== "string" || !repoUrl.startsWith("https://")) {
        fail(`plugin.json 'repository' must use an https:// URL`);
      }
    }
  }
}

// 2. Validate mcp_config.json & launcher
const mcpConfigPath = path.join(targetRoot, "mcp_config.json");
if (!fs.existsSync(mcpConfigPath)) {
  fail(`Missing mcp_config.json at ${mcpConfigPath}`);
} else {
  let mcpConfig;
  try {
    mcpConfig = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"));
  } catch (err) {
    fail(`Invalid JSON in mcp_config.json: ${err.message}`);
  }
  const servers = mcpConfig?.mcpServers ?? {};
  const entry = servers["mobile-pilot"];
  if (!entry) {
    fail("mcp_config.json must define mcpServers['mobile-pilot']");
  } else {
    const firstArg = Array.isArray(entry.args) ? entry.args[0] : "";
    if (typeof firstArg === "string" && firstArg.includes("${PLUGIN_ROOT}")) {
      const resolved = firstArg.replace("${PLUGIN_ROOT}", targetRoot);
      if (!fs.existsSync(resolved)) {
        fail(`MCP launcher does not exist: ${resolved}`);
      } else {
        const mode = fs.statSync(resolved).mode;
        if ((mode & 0o111) === 0) {
          fail(`MCP launcher is not executable (+x): ${resolved}`);
        }
      }
    } else {
      warn("mcp_config.json first arg does not reference ${PLUGIN_ROOT}");
    }
  }
}

// 3. Validate self-contained bundles
const serverBundle = path.join(targetRoot, "bundle", "server.mjs");
const appBundle = path.join(targetRoot, "bundle", "workbench.html");
if (!fs.existsSync(serverBundle)) {
  fail(`Missing self-contained server bundle: ${serverBundle} (run npm run bundle)`);
} else {
  const bytes = fs.statSync(serverBundle).size;
  if (bytes < 10_000) fail(`bundle/server.mjs looks suspiciously small (${bytes} bytes)`);
  if (bytes > 10 * 1024 * 1024) fail(`bundle/server.mjs exceeds 10 MiB (${bytes} bytes)`);
}
if (!fs.existsSync(appBundle)) {
  fail(`Missing self-contained MCP App HTML: ${appBundle} (run npm run bundle)`);
} else {
  const html = fs.readFileSync(appBundle, "utf8");
  if (!html.toLowerCase().includes("<!doctype html>")) {
    fail("bundle/workbench.html is missing <!doctype html>");
  }
}

// 4. Validate Python iOS sidecar presence
const sidecarCandidates = [
  path.join(targetRoot, "ios-sidecar", "mobile_pilot_ios", "server.py"),
  path.join(targetRoot, "packages", "ios-sidecar", "mobile_pilot_ios", "server.py"),
];
if (!sidecarCandidates.some((p) => fs.existsSync(p))) {
  fail("Missing Python iOS sidecar (expected ios-sidecar/ or packages/ios-sidecar/)");
}

// 5. Validate rules/AGENTS.md (must have NO frontmatter)
const rulesPath = path.join(targetRoot, "rules", "AGENTS.md");
if (!fs.existsSync(rulesPath)) {
  fail("Missing rules/AGENTS.md");
} else {
  const rulesText = fs.readFileSync(rulesPath, "utf8");
  if (rulesText.trimStart().startsWith("---")) {
    fail("rules/AGENTS.md must be plain Markdown with NO YAML frontmatter");
  }
}

// 6. Validate skills/*/SKILL.md
const skillsDir = path.join(targetRoot, "skills");
if (fs.existsSync(skillsDir)) {
  for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillMd = path.join(skillsDir, entry.name, "SKILL.md");
    if (!fs.existsSync(skillMd)) {
      fail(`Skill directory '${entry.name}' is missing SKILL.md`);
      continue;
    }
    const content = fs.readFileSync(skillMd, "utf8");
    const fm = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fm) {
      fail(`skills/${entry.name}/SKILL.md is missing YAML frontmatter`);
    } else {
      const nameMatch = fm[1].match(/^name:\s*(.+)$/m);
      const descMatch = fm[1].match(/^description:/m);
      if (!nameMatch || nameMatch[1].trim() !== entry.name) {
        fail(`skills/${entry.name}/SKILL.md frontmatter 'name' must match directory '${entry.name}'`);
      }
      if (!descMatch) {
        fail(`skills/${entry.name}/SKILL.md frontmatter is missing 'description'`);
      }
    }
  }
}

// 7. Validate agents/*.md
const agentsDir = path.join(targetRoot, "agents");
if (fs.existsSync(agentsDir)) {
  for (const entry of fs.readdirSync(agentsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const content = fs.readFileSync(path.join(agentsDir, entry.name), "utf8");
    const fm = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fm || !/^name:/m.test(fm[1]) || !/^description:/m.test(fm[1])) {
      fail(`agents/${entry.name} must have YAML frontmatter with 'name' and 'description'`);
    }
  }
}

// 8. Scan plugin text files for hardcoded personal paths
const SKIP_DIRS = new Set(["node_modules", ".git", ".venv", "dist", "dist-release", "__pycache__", "bundle"]);
const TEXT_EXTS = new Set([".md", ".json", ".sh", ".ts", ".tsx", ".py", ".yml", ".yaml", ".mjs", ".js", ".svg"]);
const FORBIDDEN_PATTERNS = [
  { label: "macOS user home path", regex: /\/Users\/[a-zA-Z0-9._-]+\// },
  { label: "Windows user home path", regex: /[A-Z]:\\Users\\[a-zA-Z0-9._-]+\\/ },
  { label: "personal local namespace", regex: /zhaotianli/i },
];

function scanDir(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      scanDir(full);
    } else if (entry.isFile() && TEXT_EXTS.has(path.extname(entry.name).toLowerCase())) {
      const rel = path.relative(targetRoot, full);
      if (rel === "scripts/validate-plugin.mjs") continue;
      const text = fs.readFileSync(full, "utf8");
      for (const pat of FORBIDDEN_PATTERNS) {
        if (pat.regex.test(text)) {
          fail(`Hardcoded ${pat.label} found in ${rel}`);
        }
      }
    }
  }
}
scanDir(targetRoot);

if (warnings.length > 0) {
  console.warn("Warnings:");
  for (const w of warnings) console.warn(`  ⚠ ${w}`);
}

if (errors.length > 0) {
  console.error(`Plugin validation FAILED (${errors.length} error(s)) for ${targetRoot}:`);
  for (const e of errors) console.error(`  ✗ ${e}`);
  process.exit(1);
}

console.log(`✓ Plugin validation PASSED (strict) for ${targetRoot}`);
