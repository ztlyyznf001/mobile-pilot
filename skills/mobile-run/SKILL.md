---
name: mobile-run
description: >-
  Build, install, launch, and verify an iOS or Android app on a connected real
  device (or simulator/emulator) in one closed loop. Use when the user asks to
  run, deploy, smoke-test, or verify changes on their phone.
---

# Mobile Pilot Build & Run Loop

Execute a fast, token-efficient build -> install -> launch -> startup verification loop on the target mobile device.

## Procedure

1. **Discover project & devices in parallel**:
   - Call `project_detect` with the active `workspaceRoot`.
   - Call `device_list` (filtered by platform if the user specified iOS or Android).
   - If multiple active devices match and the user did not specify one, ask which device to target before building.
2. **Build incrementally**:
   - Call `app_build` with `workspaceRoot`, `platform`, and the chosen `deviceId` (so iOS picks the right destination/SDK and Android builds only the target device ABI).
   - If the build fails, inspect the returned structured `diagnostics` directly, fix the source files, and re-run `app_build`. Only read `logFilePath` if structured diagnostics lack enough detail.
3. **Install & launch**:
   - Call `app_install` with the `artifactPath` returned by `app_build`, passing `deviceId` and `workspaceRoot`.
   - Call `app_lifecycle` with `action: "launch"`, `deviceId`, `workspaceRoot`, and the detected `bundleId` / `applicationId`. (This also activates the background log collector.)
4. **Verify startup health**:
   - Call `log_query` with `sinceSecondsAgo: 15`, `minLevel: "warn"`, and `limit: 50` to catch immediate startup crashes, exceptions, or assertion failures.
   - Call `device_screenshot` to visually confirm the app rendered past the splash screen cleanly.
5. **Report concisely**:
   - State build duration, target device, launched PID/bundle, whether any errors/warnings appeared in startup logs, and what the captured screen shows.
