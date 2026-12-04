---
name: mobile-debug
description: >-
  Run a closed-loop bug-hunt and fix workflow on a real iOS or Android device
  (or simulator): reproduce the issue, collect filtered logs, symbolicated crash
  stacks, UI state, and sandbox/SQLite data, patch the source code, rebuild,
  re-install, and verify the fix directly on the device. Use when diagnosing a
  crash, UI glitch, wrong persisted state, or runtime bug on mobile.
---

# Mobile Pilot Closed-Loop Debug Workflow

Investigate, fix, and verify mobile bugs directly against a live device without flooding context with raw logs or raw XML.

## Procedure

1. **Identify context & target**:
   - Call `project_detect` (with `workspaceRoot`) and `device_list` in parallel.
2. **Capture the failure evidence** (pick only what matches the symptom):
   - **Crash / freeze / ANR**: Call `crash_inspect` with `workspaceRoot` so `.dSYM` (`atos`) or `mapping.txt` (`retrace`) auto-symbolicates app frames.
   - **Runtime error / API failure**: Call `log_query` with `minLevel: "warn"` or a targeted `regex` / `tag` and modest `limit` (default 80). Reuse `nextCursor` on subsequent polls.
   - **UI state bug**: Call `ui_snapshot` (`annotate: true`) to capture the pruned element tree + Set-of-Mark screenshot + active Activity/VC.
   - **Persisted state / cache / DB bug**: Call `sandbox_list`, `sandbox_read` (auto-decodes Apple `.plist` and Android `shared_prefs` XML), and `sandbox_sqlite` (read-only `tables` / `schema` / `SELECT`).
3. **Trace to source & patch**:
   - Jump straight to the symbolicated source file/line or relevant screen controller.
   - Apply minimal, targeted fixes.
4. **Rebuild & verify on device**:
   - Call `app_build` -> `app_install` -> `app_lifecycle(action: "restart")`.
   - Re-run the reproduction path using `app_deeplink` or `ui_act` (`tap` by `#targetId`, `type_text`, `swipe`).
   - Confirm zero new crash/error entries via `log_query(sinceCursor: ...)` and verify expected UI via `ui_assert` or `ui_snapshot`.
5. **Summarize concisely**:
   - Report root cause (with symbolicated frame/log evidence), code fix, and on-device verification proof.
