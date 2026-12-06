# Changelog

All notable changes to **Mobile Pilot** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## [0.6.0] - 2026-12-06

### Added
- **Direct GitHub & Marketplace Distribution**: Promoted plugin manifest (`plugin.json`, `mcp_config.json`, `assets/`, `rules/`, `skills/`, `agents/`) to repository root and added `esbuild` single-file bundling (`bundle/server.mjs` + `bundle/workbench.html`) so external users can install directly with zero `npm install` or build step.
- **Read-Only Plugin Root Support**: Python `ios-sidecar` venv now resolves from writable `${PLUGIN_DATA}/ios-sidecar-venv` first (falling back to local `.venv`), ensuring compatibility with read-only Marketplace plugin directories.
- **Device Environment Controller (`device_env`)**: Toggle dark/light appearance, simulate GPS coordinates (including physical iOS via sidecar `location.py`), override status bar (`9:41`), send simulated push notifications, trigger FaceID/TouchID biometric events, change Dynamic Type / Android `font_scale`, exercise background-to-foreground resume, and control Android network conditions (`airplane`, `wifi_only`, `offline`, `normal`).
- **Embedded Network Mock & Assert (`net_mock`, `net_assert`)**: Zero-dependency local HTTP forward/CONNECT/reverse mock proxy with stub rules (`times`, `delayMs`, `abort`, custom headers/body), request assertions, and automatic Android `adb reverse` + `http_proxy` cleanup.
- **Workbench Theme Controls**: Added quick Dark/Light toggle buttons in the Mobile Pilot side-pane header.
- **Strict Plugin Validator & Release Packer**: Added `scripts/validate-plugin.mjs`, `scripts/pack-release.sh`, GitHub Actions CI, MIT `LICENSE`, `CONTRIBUTING.md`, and `SECURITY.md`.

## [0.5.0] - 2026-12-05

### Added
- **Agent-First Testing Suite (P0)**:
  - `ui_wait_idle`: Deterministic UI settle polling via frame/tree stability.
  - `ui_act(settle: true, returnDiff: true)`: Single-call action + settle + compact before/after UI diff + new error log delta.
  - `device_state_brief`: Ultra-compact (<800 token) state snapshot combining foreground screen, pruned interactive elements, and recent errors.
  - `flow_run`: Declarative Maestro-style YAML/JSON multi-step regression flow runner with automatic Failure Evidence Bundles and `saveAs` persistence under `.mobile-pilot/flows/`.
  - `test_run`: Native `xcodebuild test` / `./gradlew test` runner returning concise structured pass/fail diagnostics.
  - `app_prepare_test`: One-call clean-slate test fixture preparation (stop/clear/grant permissions/relaunch/optional deeplink).
  - `device_connect(action: "ios_wda_bootstrap")`: One-click shallow-clone, prebuild, and managed startup of `appium/WebDriverAgent`.
  - `mobile-test` skill for closed-loop automated testing and self-healing flows.

### Fixed
- Appium WDA `/source?format=json` parser now preserves leaf nodes whose `"value"` is `null` and handles `frame: "{{x, y}, {w, h}}"` bounding boxes.

## [0.4.0] - 2026-12-05

### Added
- **Interactive Antigravity MCP App Workbench (`packages/mcp-app`)**: Single-file React/Vite UI (`ui://mobile-pilot/workbench.html`) available in both Antigravity side pane (`aux_pane`) and global sidebar (`global`), featuring Screen & Set-of-Mark Element Picker, Live Filtered Logs & Click-to-Source Crash Frames, WebView REPL & Network Inspector, and Read-Only Sandbox/SQLite Explorer.
- `open_workbench` entrypoint tool + 5 App-Only internal tools (`app_workbench_state`, `app_save_prefs`, `app_screen_frame`, `app_log_poll`, `app_action`).

## [0.3.0] - 2026-12-04

### Added
- **Hybrid H5 / WebView Debugging**: Android Chrome DevTools Protocol (`android-webview.ts`) and iOS `pymobiledevice3 webinspector` (`webinspector.py`), exposing `webview_list`, `webview_eval`, and `webview_inspect`, plus `mobile-webview` skill.

## [0.2.0] - 2026-12-04

### Added
- **UI Automation & Set-of-Mark**: Pruned UI tree extractor, zero-dependency macOS CoreGraphics Set-of-Mark JPEG annotator, managed iOS WDA driver, Android dual-layer UI + Unicode input driver, `ui_snapshot`, `ui_act`, `ui_assert`.
- **Crash Symbolication & Sandbox Inspection**: `crash_inspect` (iOS `.ips`/`.dSYM`/`atos` + Android dropbox/ANR/`mapping.txt`/`retrace`), `sandbox_list`, `sandbox_read` (auto-decodes `.plist` & `shared_prefs`), `sandbox_sqlite` (strictly read-only), `device_clipboard`, `device_permission`.
- **Skills & Subagents**: `mobile-debug`, `mobile-ui-verify`, `crash-investigator`, and `device-qa-runner`.

## [0.1.0] - 2026-12-04

### Added
- Initial MVP monorepo (`packages/shared`, `packages/mcp-server`, `packages/ios-sidecar`), core device discovery (`xcrun devicectl`, `simctl`, `adb`), structured Xcode/Gradle `app_build`, project-scoped package guardrails, background `LogRingBuffer` (`log_query`), `device_screenshot`, `mobile-doctor`, and `mobile-run`.
