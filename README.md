# Mobile Pilot

All-in-one **iOS & Android real-device debugging and development** plugin for Antigravity — complete with an interactive side-pane **MCP App Workbench**, decoupled stdio **MCP Server** (reusable in Claude Code / Codex), and persistent **Python iOS 17+ Sidecar**.

## Packages

- `packages/shared`: Shared Zod schemas & TypeScript contracts (`Device`, `Project`, `Build`, `Log`, `UI`, `Crash`, `Sandbox`, `WebView`, `Sidecar`).
- `packages/mcp-server`: Standalone Node.js/TypeScript MCP Server (23 model tools + 5 App-Only workbench tools + `ui://mobile-pilot/workbench.html` resource).
- `packages/ios-sidecar`: Persistent Python JSON-RPC 2.0 sidecar wrapping `pymobiledevice3` (iOS 17+ RSD Tunnel probing, live `syslog`, physical screenshots, `.ips` crash pull, and `WKWebView` WebInspector).
- `packages/mcp-app`: Single-file React/Vite Antigravity side-pane & sidebar workbench (`Screen & UI` element picker, `Logs & Crash` with click-to-source `toggle-aux-pane`, `WebView` REPL/Network, `Sandbox & DB` read-only browser).
- `plugin/`: Antigravity plugin bundle (`plugin.json`, `mcp_config.json`, `rules/AGENTS.md`, 5 Skills, 2 Subagents, SVG icon).

## Quick Start

```bash
# 1. Install Node workspace dependencies & build all packages (including single-file MCP App)
npm install
npm run build

# 2. Run automated tests
npm test

# 3. (Recommended for iOS 17+ real-device syslog/screenshot/WebInspector) Sync Python sidecar
uv sync --directory packages/ios-sidecar

# 4. Install into Antigravity (~/.gemini/config/plugins/mobile-pilot)
npm run install:plugin

# 5. (Optional) Export standalone MCP config for Claude Code / Codex
npm run export:mcp
```

## Capabilities

| Pillar | MCP Tools |
| :--- | :--- |
| **Workbench UI** | `open_workbench` (`aux_pane` + `global` entrypoints) + 5 App-Only internal tools |
| **Device & Connectivity** | `device_list`, `device_doctor`, `device_connect` (Android Wi-Fi pair/connect, `adb reverse`, iOS Tunnel & managed WDA) |
| **Build & Lifecycle** | `project_detect`, `app_build` (structured Xcode/Gradle diagnostics), `app_install`, `app_lifecycle` (project package guardrails), `app_deeplink` |
| **UI & Visual Loop** | `ui_snapshot` (pruned tree + CoreGraphics Set-of-Mark JPEG), `ui_act` (tap/swipe/scroll_until/Unicode type_text/alert), `ui_assert` |
| **Logs & Crashes** | `log_query` (background ring buffer), `crash_inspect` (iOS `.ips`+`.dSYM`/`atos` & Android dropbox+`mapping.txt`/`retrace`) |
| **WebView / H5** | `webview_list`, `webview_eval`, `webview_inspect` (Android CDP + iOS `pymobiledevice3 webinspector`) |
| **Sandbox & Device Ops** | `sandbox_list`, `sandbox_read` (auto-decodes `.plist` & `shared_prefs` XML), `sandbox_sqlite` (strictly read-only), `device_clipboard`, `device_permission` |
