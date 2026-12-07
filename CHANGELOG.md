# Changelog

All notable changes to **Mobile Pilot** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## [0.7.0] - 2026-12-07

### Added
- **Real-Time 30–60 FPS Side-Pane Live Screen Mirroring & Direct Touch Control (`LiveScreenService` + `ScreenPanel`)**:
  - Watch iOS Simulators, physical iPhones, Android Emulators, and physical Android phones live inside Antigravity's side pane — click to tap, drag to swipe, hold to long-press, toggle `⚡ Smooth` / `✨ HD`, and see live orange/cyan glowing touch ripples & swipe trails for both Agent and User actions.
  - **iOS Auto-Upgrading 60 FPS Pipeline**: Prebuilt `WebDriverAgent` auto-starts silently in the background (`xcodebuild test-without-building`, deduplicated across restarts) and hot-upgrades from instant `simctl` preview to `WDA MJPEG` (up to 60 FPS target; measured **44.5 FPS** on iPhone 17 Pro Simulator), with automatic USB MJPEG port forwarding (`9100`) on physical iOS devices.
  - **Android `scrcpy-server` + Apple Silicon VideoToolbox Hardware H.264 Pipeline**: Auto-uses local `scrcpy-server` raw Annex-B H.264 TCP stream (`max_fps=60`, zero 180s time limit, MediaCodec low-latency tuning) with seamless fallback to `adb exec-out screenrecord`, decoded by an `-O`-compiled native macOS Apple Silicon `VideoToolbox` binary (`h264-to-mjpeg-v4`, or `ffmpeg` on Linux/Windows).
  - **Tear-Free GPU Canvas & Pipelined Streaming**: Decoupled `createImageBitmap` + `requestAnimationFrame` Canvas rendering over token-authenticated `127.0.0.1` MJPEG + SSE (`_meta.ui.csp`) with automatic pipelined MCP long-poll IPC fallback and zero duplicate JSON payload serialization.
- **App-Only `app_live_frame` Tool**: Dedicated internal streaming endpoint with server-side long-polling (`waitForChangeMs`) and incremental Agent/User action ring buffer.

### Performance
- **100x+ Tool Latency Speedups**:
  - Process-lifetime `PATH`/executable memoization, 3s `DeviceRegistry` TTL + in-flight coalescing + 15s O(1) `resolveDevice` fast path, and single-shell batched Android `getprop` / `adb exec-out` UI dumps.
  - Resident native macOS CoreGraphics Set-of-Mark daemon (`som-draw-v2`) with hardware ImageIO thumbnail path and background prewarm (~230 ms → **~27 ms**).
  - Parallel UI tree + screenshot capture, `waitIdle` snapshot reuse for `ui_act(settle, returnDiff)`, and `CrashInspector` `quickCountOnly` fast path (`device_state_brief`: 473 ms → **1 ms**; `log_query`: 123 ms → **1 ms**; `open_workbench`: 104 ms → **< 1 ms**).
  - Native C++ SIMD `Buffer.indexOf` MJPEG framing and zero-dedup fast path for real-time video frames.

### Fixed
- Eliminated Canvas flicker on Android/iOS live mirroring by removing accidental `transport` dependency self-abort in `ScreenPanel`, adding `tabular-nums` anti-jitter styling, and using atomic `rAF` GPU Canvas draws.
- Fixed `scrcpy-server` signed 31-bit hex `scid` formatting, socket retry dedup, and async `resolveScrcpyServer` promise sharing.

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
