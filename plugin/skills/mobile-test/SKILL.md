---
name: mobile-test
description: >-
  Run fast, low-token, self-healing mobile automated tests on iOS and Android:
  prepare a clean-slate test fixture (app_prepare_test), execute native unit/UI
  suites (test_run) or declarative YAML regression flows (flow_run), self-heal
  on Failure Evidence Bundles, and persist passing flows under
  .mobile-pilot/flows/. Use whenever writing, running, or verifying automated
  mobile tests.
---

# Mobile Pilot Agent-First Testing Workflow

Maximize testing speed and reliability while minimizing token burn and flakiness.

## Procedure

1. **Fast-forward to a clean test state (`app_prepare_test`)**:
   - Call `app_prepare_test` with `workspaceRoot`, `clearData: true`, required `permissions`, optional `userDefaults` flags (to skip onboarding/login on iOS Simulator), and optional `deeplink` to land directly on the screen under test.
   - Check `startupErrorCount` before proceeding.
2. **Choose the right test execution mode**:
   - **Existing native XCTest / Gradle tests**: Call `test_run(workspaceRoot, platform, kind: "unit" | "ui", filter: ...)` to get concise structured pass/fail counts and exact `file:line` assertion failures without reading thousands of raw log lines.
   - **Multi-step UI regression flow**: Call `flow_run` with either an existing `.mobile-pilot/flows/<name>.yaml` file (`flowPath`) or inline `yaml` / `steps`. All passing steps run locally with zero LLM round-trips.
   - **Exploratory interactive steps**: Prefer `device_state_brief` (<800 tokens) to check current screen + errors, and use `ui_act(..., settle: true, returnDiff: true)` so every tap/input auto-waits for animations/spinners and returns before/after UI diff + new errors in a single turn.
3. **Self-heal on failure**:
   - When `flow_run` fails, inspect the attached `failureBundle` (screenshot + pruned `compactTree` + `recentErrors`) directly:
     - If the **app has a bug**, fix the source code, rebuild (`app_build`), re-install (`app_install`), and re-run `flow_run`.
     - If a **locator/label changed intentionally**, update the flow step and re-run `flow_run`.
4. **Persist reusable regression assets**:
   - Once an exploratory flow passes cleanly, re-run or save it with `saveAs: ".mobile-pilot/flows/<feature>.yaml"` so future changes can regress-test in seconds.
5. **Bootstrap iOS UI automation if needed**:
   - If `ui_snapshot` or `flow_run` reports WDA is not active on iOS, call `device_connect(action: "ios_wda_bootstrap")` to auto-clone, prebuild, and start WDA once.
6. **Test edge environments & fault states (P1)**:
   - Use `device_env` to test dark/light appearance, large accessibility font scales, GPS locations, deterministic status bars (`9:41` / `100%`), simulated APNs push banners, FaceID/TouchID match/nonmatch, and background→foreground lifecycle recovery.
   - Use `net_mock` (`start`, `add_rule` with `status: 500`, `delayMs`, `abort: true`, or `times: 1` for retry testing) and `net_assert` to verify API payloads, analytics calls, and error-state UI deterministically.
