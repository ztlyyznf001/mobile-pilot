---
name: mobile-ui-verify
description: >-
  Drive an iOS or Android app through a multi-step UI verification checklist
  using Set-of-Mark snapshots, taps, swipes, Unicode text input, and assertions,
  then produce a concise visual QA report. Use when verifying a feature flow,
  regression-testing screens, or validating PRD acceptance criteria on device.
---

# Mobile Pilot Visual UI Verification

Execute structured, evidence-backed UI walkthroughs on a connected real device or simulator.

## Procedure

1. **Pre-check UI capability**:
   - Call `device_list` to select target device.
   - On iOS, if `ui_snapshot` reports WDA is not active, check `device_connect(action: "ios_wda_status")` or start managed WDA via `device_connect(action: "ios_wda_start")`.
2. **Execute step-by-step checklist**:
   - Start each step with `ui_snapshot(annotate: true)` to inspect the current screen and read Set-of-Mark element IDs (`#1..#N`).
   - Prefer `ui_act` with `targetId` (or `text`/`identifier`) over raw coordinates.
   - For forms or search bars, use `ui_act(action: "type_text", targetId: ..., inputText: ...)` (supports Chinese/Unicode).
   - For lists or long pages, use `ui_act(action: "scroll_until", text: ..., direction: "up")`.
   - Dismiss/accept unexpected permission prompts with `ui_act(action: "alert", alertAction: "accept")` (or pre-grant via `device_permission`).
   - Verify expected outcomes with `ui_assert(text: ..., timeoutMs: 5000)`.
3. **Check for silent background errors**:
   - At the end of the flow, call `log_query(minLevel: "error", sinceSecondsAgo: 120)` to catch hidden exceptions that did not visibly crash the UI.
4. **Report**:
   - Present a pass/fail table per checklist step with key `annotatedScreenshotPath` / `screenshotPath` evidence and any unexpected errors found.
