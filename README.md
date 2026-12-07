<p align="center">
  <img src="assets/logo.svg" width="96" height="96" alt="Mobile Pilot Logo" />
</p>

<h1 align="center">Mobile Pilot</h1>

<p align="center">
  <strong>All-in-one iOS &amp; Android real-device development, debugging, and Agent-first automated testing plugin for Antigravity — plus a standalone stdio MCP Server for Claude Code &amp; Codex.</strong>
</p>

<p align="center">
  <a href="https://github.com/ztlyyznf001/mobile-pilot/actions/workflows/ci.yml"><img src="https://github.com/ztlyyznf001/mobile-pilot/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg" alt="Node >= 20" />
  <img src="https://img.shields.io/badge/platform-iOS%20%7C%20Android-lightgrey.svg" alt="iOS & Android" />
</p>

---

## Why Mobile Pilot?

Mobile agents usually fail on real phones because raw `xcodebuild` / `logcat` floods context windows, blind pixel clicking misses dynamic layouts, and physical iOS 17+ devices need CoreDevice + RSD tunnels.

**Mobile Pilot** packages the entire closed-loop mobile engineering workflow into one zero-dependency plugin:

- **Real-Time 30–60 FPS Side-Pane Live Mirror & Direct Control**: Watch iOS & Android simulators, emulators, and physical devices live right inside Antigravity's side pane — click to tap, drag to swipe, hold to long-press, switch `⚡ Smooth` / `✨ HD`, and watch glowing Agent & User touch ripples / swipe trails in real time.
  - **iOS**: Instant `simctl` preview that silently auto-starts prebuilt `WebDriverAgent` in the background and hot-upgrades to **WDA MJPEG (40–60 FPS)** automatically across restarts.
  - **Android**: Auto-streams raw H.264 via `scrcpy-server` (or `adb exec-out screenrecord` fallback) decoded on Apple Silicon **VideoToolbox** (`-O` native binary, or `ffmpeg` on Linux/Windows) into a tear-free GPU Canvas.
- **Interactive Antigravity Workbench (MCP App)**: Side-pane & sidebar cockpit with Live Control + Set-of-Mark Element Picker, filtered log streaming, click-to-source crash frames, WebView JS REPL, read-only Sandbox/SQLite browsing, and one-click Dark/Light switching.
- **31 Model MCP Tools (+ 6 App-Only UI tools)** engineered for **ultra-low latency & token efficiency**: structured Xcode/Gradle diagnostics, cursor-based log ring buffers, `<800`-token `device_state_brief` (~1 ms warm), and single-call `ui_act(settle: true, returnDiff: true)`.
- **Agent-First Automated Testing**: Declarative Maestro-style YAML/JSON `flow_run` with automatic Failure Evidence Bundles, native XCTest/Gradle `test_run`, `app_prepare_test` clean fixtures, `device_env` (dark mode, GPS, push, biometrics, Dynamic Type, network modes), and embedded zero-dep HTTP `net_mock` / `net_assert`.
- **Real-Device Ready**: Supports iOS 17+ physical devices (`xcrun devicectl` + persistent Python `pymobiledevice3` sidecar + one-click `appium/WebDriverAgent` bootstrap), iOS Simulators, and Android USB / Wireless Debugging devices (`adb`).
- **Built-In Safety Guardrails**: Project-scoped package verification on destructive lifecycle actions, strictly read-only SQLite inspection, and local-only `127.0.0.1` mocking with automatic proxy teardown.

---

## Performance Benchmarks

| Operation | Before | v0.7.0 |
| :--- | :--- | :--- |
| `device_state_brief` (warm) | 473 ms | **1 ms** |
| `log_query` (ring buffer) | 123 ms | **1 ms** |
| `open_workbench` | 104 ms | **< 1 ms** |
| `device_list` (warm cache) | 103 ms | **< 1 ms** |
| Set-of-Mark JPEG render (`som-draw-v2` daemon) | ~230 ms | **~27 ms** |
| iOS Simulator Live Mirror (auto-upgraded WDA MJPEG) | ~4 FPS | **44.5 FPS** |
| Android Emulator Live Mirror (`scrcpy-server` + VideoToolbox) | ~2 FPS | **27–36 FPS** (50–60 FPS on physical HW) |

---

## Installation

> **Zero build step required.** The repository ships pre-bundled `bundle/server.mjs` and `bundle/workbench.html` so you can install directly with Node.js `>= 20`.

### Option 1: Antigravity CLI (Recommended)

```bash
agy plugin install https://github.com/ztlyyznf001/mobile-pilot
```

### Option 2: Zero-Git One-Line Install (Antigravity Desktop)

Download the pre-bundled self-contained release (~352 KB, zero `node_modules`) straight into `~/.gemini/config/plugins/`:

```bash
mkdir -p ~/.gemini/config/plugins && curl -fsSL https://github.com/ztlyyznf001/mobile-pilot/releases/download/v0.7.0/mobile-pilot-v0.7.0.tar.gz | tar -xz -C ~/.gemini/config/plugins
```

### Option 3: Local Clone -> Antigravity Plugin Directory

```bash
git clone https://github.com/ztlyyznf001/mobile-pilot.git
cd mobile-pilot
bash scripts/install-antigravity.sh
```

Then open **Customizations -> Plugins -> Mobile Pilot** (or click **`+` -> Mobile Pilot** in the side pane), or simply ask your agent:
> *"Open the Mobile Pilot workbench and check my connected iOS/Android devices."*

### Option 4: Team Project Share / Standalone MCP Server (Claude Code / Codex / Cursor)

- **Team Git Repo**: Copy the unpacked `mobile-pilot/` plugin folder into `.agents/plugins/mobile-pilot/` in your repository so every teammate gets it automatically.
- **Claude Code / Cursor / Codex**:
  ```bash
  git clone https://github.com/ztlyyznf001/mobile-pilot.git
  cd mobile-pilot
  bash scripts/export-mcp-config.sh
  ```
  Paste the generated JSON into your MCP client configuration.

---

## Toolchain Prerequisites

| Target | Required | Optional / Enhanced |
| :--- | :--- | :--- |
| **Core Runtime** | Node.js `>= 20` | — |
| **iOS Simulator** | macOS + Xcode 15+ (`xcodebuild`, `simctl`) | WDA auto-bootstrapped via `device_connect(action: "ios_wda_bootstrap")` |
| **Physical iOS (iOS 17+)** | macOS + Xcode 15+ (`xcrun devicectl`), Apple Development cert, Developer Mode enabled | Python 3.10+ & `uv` for `pymobiledevice3` sidecar (live syslog, physical screenshots, GPS simulation, `WKWebView` WebInspector) |
| **Android (USB / Wi-Fi / Emulator)** | Android SDK Platform-Tools (`adb`) | `scrcpy` (enables 30–60 FPS raw H.264 mirroring), `ffmpeg` (Linux/Windows H.264 decode), JDK (`retrace` for ProGuard/R8 symbolication) |

Run the `mobile-doctor` skill (or call `device_doctor`) after installing — it checks every tool and outputs exact one-line fix commands for your machine, including setting up the Python sidecar inside writable `${PLUGIN_DATA}/ios-sidecar-venv` without modifying read-only plugin folders.

---

## Architecture

```text
Antigravity / MCP Host
├── Interactive Side-Pane Workbench (ui://mobile-pilot/workbench.html)
├── Skills (6): mobile-doctor · mobile-run · mobile-debug · mobile-ui-verify · mobile-webview · mobile-test
├── Subagents (2): device-qa-runner · crash-investigator
├── Rules: rules/AGENTS.md (safety & context-efficiency guardrails)
└── MCP Server (bundle/server.mjs, stdio JSON-RPC)
    ├── iOS Driver: xcrun devicectl + simctl + managed WebDriverAgent + CoreGraphics Set-of-Mark
    ├── iOS Python Sidecar (ios-sidecar/): persistent stdio JSON-RPC wrapping pymobiledevice3
    ├── Android Driver: adb + UIAutomator/Unicode input + Chrome DevTools Protocol (CDP)
    └── Embedded Services: LogRingBuffer · FlowRunner · CrashInspector · SandboxInspector · NetMockProxy
```

---

## Complete Tool Catalog (31 Model Tools)

| Pillar | Tools |
| :--- | :--- |
| **Workbench UI** | `open_workbench` (`aux_pane` + `global` entrypoints, plus 6 App-Only internal UI tools including `app_live_frame`) |
| **Device & Connectivity** | `device_list`, `device_doctor`, `device_connect` (`android_wifi_pair`, `android_wifi_connect`, `android_reverse`, `ios_check_tunnel`, `ios_wda_status`, `ios_wda_start`, `ios_wda_bootstrap`) |
| **Build & Lifecycle** | `project_detect`, `app_build`, `app_install`, `app_lifecycle`, `app_deeplink` |
| **UI & Set-of-Mark Loop** | `ui_snapshot`, `ui_act` (supports `settle` + `returnDiff`), `ui_assert`, `ui_wait_idle`, `device_state_brief`, `device_screenshot` |
| **Automated Testing** | `app_prepare_test`, `flow_run` (Maestro-style YAML/JSON + Failure Evidence Bundles + `saveAs`), `test_run` (XCTest / Gradle) |
| **Environment & Network Mock** | `device_env` (dark/light, GPS, status bar `9:41`, push, biometric, Dynamic Type, background resume, network mode), `net_mock`, `net_assert` |
| **Logs & Crashes** | `log_query` (cursor-based background ring buffer), `crash_inspect` (iOS `.ips` + `.dSYM`/`atos`, Android dropbox + `mapping.txt`/`retrace`) |
| **WebView / H5** | `webview_list`, `webview_eval`, `webview_inspect` (Android CDP + iOS `pymobiledevice3 webinspector`) |
| **Sandbox & Device Ops** | `sandbox_list`, `sandbox_read` (auto-decodes `.plist` & `shared_prefs`), `sandbox_sqlite` (strictly read-only), `device_clipboard`, `device_permission` |

---

## Included Skills & Subagents

- **`mobile-doctor`** — Diagnoses Xcode, `devicectl`, signing certs, `pymobiledevice3`, iOS 17+ `tunneld`, `adb`, and JDK, returning exact fix commands.
- **`mobile-run`** — One-loop build, install, launch, and startup log/visual verification.
- **`mobile-debug`** — Closed-loop bug hunt: reproduce, gather logs/crashes/sandbox state, patch code, rebuild, and verify on device.
- **`mobile-ui-verify`** — Drives multi-step UI acceptance checklists with Set-of-Mark snapshots and assertions.
- **`mobile-webview`** — Inspects hybrid H5/WKWebView/Android WebView console logs, network calls, DOM, and JSBridge.
- **`mobile-test`** — Runs native test suites or writes, executes, self-heals, and saves YAML regression flows under `.mobile-pilot/flows/`.
- **`device-qa-runner` & `crash-investigator`** — Dedicated subagents that isolate verbose QA loops and crash symbolication from the main coding thread.

---

## Development

```bash
npm install
npm run build      # Compile shared, mcp-server, and single-file mcp-app
npm run bundle     # Produce zero-dependency bundle/server.mjs & bundle/workbench.html
npm run validate   # Strict Antigravity plugin manifest, frontmatter, and hygiene checks
npm test           # Run Vitest unit + end-to-end MCP stdio smoke suite
npm run pack:release  # Build standalone tarball under dist-release/
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md) for contribution guidelines and safety details.

## License

[MIT](LICENSE) © 2026 Tianli Zhao
