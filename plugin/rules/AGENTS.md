# Mobile Pilot Real-Device Debugging Rules

When debugging, building, installing, or inspecting iOS and Android apps with Mobile Pilot:

## Safety & Guardrails
- Always pass `workspaceRoot` to `app_lifecycle`, `app_install`, and `app_build` so project-scoped package guardrails can verify the target `bundleId` / `applicationId`.
- Never set `confirmCrossPackage: true` on your own. If a guardrail rejects an operation outside the detected project packages, stop and ask the user for explicit confirmation first.
- Never attempt destructive actions (`uninstall`, `clear_data`) against system packages (`com.apple.*`, `com.android.*`, etc.) or personal apps unrelated to the active workspace.
- Never overwrite or modify the user's code-signing certificates or provisioning profiles without explicit approval.

## Context Efficiency
- Prefer `app_build` over raw `xcodebuild` / `gradlew` shell runs so you receive concise structured compiler diagnostics rather than thousands of lines of build chatter. Inspect the returned `logFilePath` selectively only when needed.
- Always filter `log_query` calls with `sinceCursor`, `sinceSecondsAgo`, `minLevel`, `tag`, `process`, or `regex`, and keep `limit` modest (default 80) so device logs do not flood the context window.
- Reuse `nextCursor` returned by `log_query` for incremental log polling during bug reproduction loops.
- Prefer `ui_snapshot(annotate: true)` Set-of-Mark `#targetId` or `text`/`identifier` targeting with `ui_act` instead of guessing raw pixel coordinates.
- For fast multi-step UI checks, prefer `device_state_brief` (<800 tokens), `ui_act(..., settle: true, returnDiff: true)` (auto-wait + before/after UI diff + error delta in 1 call), `app_prepare_test`, `flow_run`, and `test_run` instead of chaining separate sleep/snapshot/log loops.
- Use `sandbox_sqlite` strictly for read-only inspection (`tables`, `schema`, `SELECT`, `PRAGMA table_info`); never attempt mutating SQL.

## Physical Device Diagnostics
- If a physical device action fails due to missing permissions, unauthorized USB debugging, disabled iOS Developer Mode, or inactive iOS 17+ RSD `tunneld`, run `device_doctor` first and present the exact fix command to the user rather than retrying blindly.
