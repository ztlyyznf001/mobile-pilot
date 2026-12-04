# Mobile Pilot

All-in-one **iOS & Android real-device debugging and development** MCP server + Antigravity plugin (with decoupled MCP core reusable in Claude Code / Codex).

## Architecture

- `packages/shared`: Shared Zod schemas and TypeScript types (`Device`, `Project`, `Build`, `Log`, `Sidecar`).
- `packages/mcp-server`: Standalone Node.js/TypeScript MCP Server with unified iOS (`devicectl` + `simctl` + `xcodebuild` + Python Sidecar) & Android (`adb` + `gradlew`) drivers, structured compiler diagnostics, background ring-buffer `LogHub`, and project-scoped package guardrails.
- `packages/ios-sidecar`: Persistent Python JSON-RPC 2.0 sidecar wrapping `pymobiledevice3` for iOS 17+ RSD Tunnel probing, live `syslog` streaming, and physical device screenshots.
- `plugin/`: Antigravity plugin manifest (`plugin.json`, `mcp_config.json`, `rules/AGENTS.md`, `skills/mobile-doctor`, `skills/mobile-run`, `assets/logo.svg`).

## Setup & Install

```bash
# 1. Install Node dependencies & build
npm install
npm run build

# 2. (Optional, recommended for iOS 17+ real-device syslog/screenshots) Setup Python sidecar
uv sync --directory packages/ios-sidecar

# 3. Install into Antigravity (~/.gemini/config/plugins/mobile-pilot)
npm run install:plugin

# 4. (Optional) Print MCP config for Claude Code / Codex
npm run export:mcp
```

## Phase 1 MCP Tools

- `device_list` / `device_doctor` / `device_connect`
- `project_detect`
- `app_build` / `app_install` / `app_lifecycle` / `app_deeplink`
- `log_query` (persistent background ring buffer)
- `device_screenshot` (full-res PNG on disk + compressed inline preview)
