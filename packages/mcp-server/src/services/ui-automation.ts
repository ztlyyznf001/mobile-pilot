import fs from "node:fs";
import path from "node:path";
import type {
  DeviceStateBrief,
  LogEntry,
  MobileDevice,
  UiActResult,
  UiActionType,
  UiAssertResult,
  UiDiff,
  UiElement,
  UiSnapshotResult,
  UiWaitIdleResult,
} from "@mobile-pilot/shared";
import { ensureDir } from "../core/env.js";
import type { LogHub } from "../core/log-hub.js";
import type { AndroidUiDriver } from "../drivers/android/android-ui.js";
import type { DeviceRegistry } from "../drivers/device-registry.js";
import type { WdaManager } from "../drivers/ios/wda-manager.js";
import type { CrashInspector } from "./crash-inspector.js";
import type { LiveScreenService } from "./live-screen.js";
import type { SomAnnotator } from "./som-annotator.js";
import { computeUiFingerprint, detectLoadingSpinners, diffUiSnapshots } from "./ui-diff.js";
import {
  parseAndroidUiXml,
  parseIosWdaJson,
  pruneUiTree,
  UiSessionStore,
} from "./ui-tree.js";

export interface UiSnapshotOptions {
  includeScreenshot?: boolean;
  annotate?: boolean;
  interactiveOnly?: boolean;
  maxElements?: number;
  maxDimension?: number;
  skipActiveApp?: boolean;
  skipInlineImage?: boolean;
}

export interface UiActParams {
  action: UiActionType;
  targetId?: number;
  text?: string;
  identifier?: string;
  x?: number;
  y?: number;
  endX?: number;
  endY?: number;
  direction?: "up" | "down" | "left" | "right";
  durationMs?: number;
  inputText?: string;
  key?: string;
  alertAction?: "accept" | "dismiss";
  maxScrolls?: number;
  /** Wait for UI tree layout stability after executing the action */
  settle?: boolean;
  /** Return before/after UI diff + new error/warn logs emitted during this action */
  returnDiff?: boolean;
  settleTimeoutMs?: number;
  /** Origin of this action for live sidebar visual overlay ("agent" by default, "user" from Workbench) */
  actor?: "agent" | "user";
}

export interface UiActEnhancedResult extends UiActResult {
  settled?: boolean;
  settleElapsedMs?: number;
  diff?: UiDiff;
  newWarningsOrErrors?: Array<{
    level: string;
    tag?: string;
    process?: string;
    message: string;
  }>;
}

export class UiAutomationService {
  readonly sessionStore = new UiSessionStore();

  constructor(
    private readonly registry: DeviceRegistry,
    private readonly wda: WdaManager,
    private readonly androidUi: AndroidUiDriver,
    private readonly som: SomAnnotator,
    private readonly dataDir: string,
    private readonly logHub?: LogHub,
    private readonly liveScreen?: LiveScreenService,
  ) {}

  async snapshot(
    device: MobileDevice,
    options: UiSnapshotOptions = {},
  ): Promise<{ result: UiSnapshotResult; inlineImage?: { base64: string; mimeType: string } }> {
    const includeScreenshot = options.includeScreenshot ?? true;
    const annotate = options.annotate ?? true;
    const shotDir = ensureDir(path.join(this.dataDir, "screenshots"));
    const safeId = device.id.replace(/[^a-zA-Z0-9_-]/g, "_");
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const rawPngPath = path.join(shotDir, `ui-${device.platform}-${safeId}-${ts}.png`);
    const somJpgPath = path.join(shotDir, `som-${device.platform}-${safeId}-${ts}.jpg`);

    const warnings: string[] = [];
    let backend = "unknown";
    let currentScreen: string | undefined;
    let screenWidth: number | undefined;
    let screenHeight: number | undefined;
    let rawNodeCount = 0;
    let elements: UiElement[] = [];
    let compactTree = "";
    let screenshotPath: string | undefined;

    if (device.platform === "android") {
      // Run UI dump, activity/size metadata, and screenshot ALL in parallel
      const [activity, size, dumpRes, shotRes] = await Promise.all([
        options.skipActiveApp
          ? Promise.resolve(undefined)
          : this.androidUi.getCurrentActivity(device).catch(() => undefined),
        this.androidUi.getScreenSize(device).catch(() => ({ width: undefined, height: undefined })),
        this.androidUi.dumpUiXml(device),
        includeScreenshot
          ? this.registry.android.takeScreenshot(device, rawPngPath)
          : Promise.resolve(null),
      ]);
      currentScreen = activity;
      backend = dumpRes.backend;
      const parsed = parseAndroidUiXml(dumpRes.xml);
      screenWidth = size.width ?? parsed.screenWidth;
      screenHeight = size.height ?? parsed.screenHeight;
      rawNodeCount = parsed.nodes.length;
      const pruned = pruneUiTree(parsed.nodes, {
        screenWidth,
        screenHeight,
        interactiveOnly: options.interactiveOnly,
        maxElements: options.maxElements,
      });
      elements = pruned.elements;
      compactTree = pruned.compactTree;

      if (shotRes) {
        if (shotRes.success && shotRes.filePath) {
          screenshotPath = shotRes.filePath;
        } else {
          warnings.push(`Screenshot skipped: ${shotRes.message}`);
        }
      }
    } else {
      // iOS: prefer WDA for full UI tree; gracefully degrade to screenshot-only if WDA isn't active
      const wdaStatus = await this.wda.checkStatus(device);
      if (wdaStatus.ready) {
        backend = "ios-wda";
        // Run WDA source tree, activeAppInfo, and screenshot ALL in parallel
        const [sourceJson, activeApp, shotBase64] = await Promise.all([
          this.wda.getSourceJson(device),
          options.skipActiveApp ? Promise.resolve(null) : this.wda.getActiveAppInfo(device),
          includeScreenshot
            ? this.wda.screenshotBase64(device).catch(() => null)
            : Promise.resolve(null),
        ]);
        const parsed = parseIosWdaJson(sourceJson);
        currentScreen = activeApp?.bundleId ?? activeApp?.name ?? parsed.activeApp;
        screenWidth = parsed.screenWidth;
        screenHeight = parsed.screenHeight;
        rawNodeCount = parsed.nodes.length;
        const pruned = pruneUiTree(parsed.nodes, {
          screenWidth,
          screenHeight,
          interactiveOnly: options.interactiveOnly,
          maxElements: options.maxElements,
        });
        elements = pruned.elements;
        compactTree = pruned.compactTree;

        if (includeScreenshot) {
          if (shotBase64) {
            fs.writeFileSync(rawPngPath, Buffer.from(shotBase64, "base64"));
            screenshotPath = rawPngPath;
          } else {
            const fallbackShot = await this.registry.ios.takeScreenshot(device, rawPngPath);
            if (fallbackShot.success) screenshotPath = fallbackShot.filePath;
          }
        }
      } else {
        backend = device.kind === "simulator" ? "simctl-screenshot-only" : "ios-screenshot-only";
        warnings.push(
          `WDA is not running at ${wdaStatus.baseUrl}; returning screenshot without accessibility hierarchy. ` +
            `Start WDA via device_connect(action='ios_wda_start') to enable full iOS UI tree & Set-of-Mark interaction.`,
        );
        if (includeScreenshot) {
          const shot = await this.registry.ios.takeScreenshot(device, rawPngPath);
          if (shot.success && shot.filePath) {
            screenshotPath = shot.filePath;
          } else {
            warnings.push(shot.message);
          }
        }
      }
    }

    this.sessionStore.set(device.id, {
      screenWidth,
      screenHeight,
      elements,
    });
    this.liveScreen?.updateCoordSize(device.id, screenWidth, screenHeight);

    let annotatedScreenshotPath: string | undefined;
    let inlineImage: { base64: string; mimeType: string } | undefined;

    if (!options.skipInlineImage && screenshotPath && annotate && elements.length > 0) {
      const somRes = await this.som.annotate({
        inputPngPath: screenshotPath,
        outputJpgPath: somJpgPath,
        elements,
        coordWidth: screenWidth,
        coordHeight: screenHeight,
        maxDimension: options.maxDimension,
      });
      if (somRes.success && somRes.outputPath && somRes.base64 && somRes.mimeType) {
        annotatedScreenshotPath = somRes.outputPath;
        inlineImage = { base64: somRes.base64, mimeType: somRes.mimeType };
      }
    }

    // If no SoM overlay was generated (e.g. degraded mode or annotate=false), produce single-pass resized JPEG preview
    if (!options.skipInlineImage && !inlineImage && screenshotPath && fs.existsSync(screenshotPath)) {
      const somFallback = await this.som.annotate({
        inputPngPath: screenshotPath,
        outputJpgPath: annotate ? somJpgPath : undefined,
        elements: [],
        coordWidth: screenWidth,
        coordHeight: screenHeight,
        maxDimension: options.maxDimension,
      });
      if (somFallback.success && somFallback.base64 && somFallback.mimeType) {
        inlineImage = { base64: somFallback.base64, mimeType: somFallback.mimeType };
      }
    }

    const result: UiSnapshotResult = {
      success: Boolean(elements.length > 0 || screenshotPath),
      deviceId: device.id,
      platform: device.platform,
      backend,
      currentScreen,
      screenWidth,
      screenHeight,
      rawNodeCount,
      prunedCount: elements.length,
      elements,
      compactTree,
      screenshotPath,
      annotatedScreenshotPath,
      warnings,
      message:
        elements.length > 0
          ? `Captured ${elements.length} pruned elements (from ${rawNodeCount} raw nodes) via ${backend}${
              currentScreen ? ` on ${currentScreen}` : ""
            }`
          : warnings[0] ?? "Captured screen snapshot without UI tree",
    };

    return { result, inlineImage };
  }

  private async resolvePoint(
    device: MobileDevice,
    params: UiActParams,
  ): Promise<{ x: number; y: number; label: string }> {
    if (params.x !== undefined && params.y !== undefined) {
      return { x: params.x, y: params.y, label: `(${params.x}, ${params.y})` };
    }

    let match = this.sessionStore.findElement(device.id, {
      targetId: params.targetId,
      text: params.text,
      identifier: params.identifier,
    });

    // If searching by text/identifier and cache missed, refresh UI tree once automatically
    if (!match && (params.text || params.identifier)) {
      await this.snapshot(device, { includeScreenshot: false, annotate: false });
      match = this.sessionStore.findElement(device.id, {
        text: params.text,
        identifier: params.identifier,
      });
    }

    if (!match) {
      throw new Error(
        `Could not locate target UI element (${JSON.stringify({
          targetId: params.targetId,
          text: params.text,
          identifier: params.identifier,
        })}). Run ui_snapshot first to inspect available element IDs.`,
      );
    }

    return {
      x: match.center.x,
      y: match.center.y,
      label: `#${match.id} [${match.role}] "${match.text ?? match.label ?? match.identifier ?? ""}" @ (${match.center.x},${match.center.y})`,
    };
  }

  private computeSwipeCoords(
    device: MobileDevice,
    params: UiActParams,
  ): { x1: number; y1: number; x2: number; y2: number } {
    if (
      params.x !== undefined &&
      params.y !== undefined &&
      params.endX !== undefined &&
      params.endY !== undefined
    ) {
      return { x1: params.x, y1: params.y, x2: params.endX, y2: params.endY };
    }
    const cached = this.sessionStore.get(device.id);
    const w = cached?.screenWidth ?? (device.platform === "ios" ? 393 : 1080);
    const h = cached?.screenHeight ?? (device.platform === "ios" ? 852 : 2400);
    const dir = params.direction ?? "up";
    if (dir === "up") return { x1: w * 0.5, y1: h * 0.72, x2: w * 0.5, y2: h * 0.28 };
    if (dir === "down") return { x1: w * 0.5, y1: h * 0.28, x2: w * 0.5, y2: h * 0.72 };
    if (dir === "left") return { x1: w * 0.8, y1: h * 0.5, x2: w * 0.2, y2: h * 0.5 };
    return { x1: w * 0.2, y1: h * 0.5, x2: w * 0.8, y2: h * 0.5 };
  }

  async waitIdle(
    device: MobileDevice,
    options: {
      timeoutMs?: number;
      pollIntervalMs?: number;
      stableFrames?: number;
      ignoreSpinners?: boolean;
    } = {},
  ): Promise<UiWaitIdleResult & { lastSnapshot?: UiSnapshotResult }> {
    const start = Date.now();
    const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 6_000, 300), 30_000);
    const pollMs = Math.min(Math.max(options.pollIntervalMs ?? 150, 80), 2_000);
    const requiredStable = Math.min(Math.max(options.stableFrames ?? 2, 2), 5);
    const ignoreSpinners = options.ignoreSpinners ?? false;

    let attempts = 0;
    let consecutiveMatches = 0;
    let lastFingerprint = "";
    let lastSpinners: string[] = [];
    let lastSnapshot: UiSnapshotResult | undefined;

    while (true) {
      attempts++;
      const { result } = await this.snapshot(device, {
        includeScreenshot: false,
        annotate: false,
        skipActiveApp: true,
      });
      lastSnapshot = result;

      // Graceful settle fallback when UI tree backend (e.g. WDA) is unavailable
      if (result.elements.length === 0 && result.backend.includes("screenshot-only")) {
        await new Promise((r) => setTimeout(r, Math.min(200, timeoutMs)));
        return {
          settled: true,
          deviceId: device.id,
          platform: device.platform,
          elapsedMs: Date.now() - start,
          attempts,
          fingerprint: "screenshot-only-fallback",
          remainingSpinners: [],
          message: `UI tree unavailable (${result.backend}); completed timed settle pause.`,
          lastSnapshot,
        };
      }

      const fp = computeUiFingerprint(result.elements, result.currentScreen);
      const spinners = ignoreSpinners ? [] : detectLoadingSpinners(result.elements);
      lastSpinners = spinners;

      if (fp === lastFingerprint && spinners.length === 0) {
        consecutiveMatches++;
      } else {
        consecutiveMatches = spinners.length === 0 ? 1 : 0;
        lastFingerprint = fp;
      }

      if (consecutiveMatches >= requiredStable) {
        return {
          settled: true,
          deviceId: device.id,
          platform: device.platform,
          elapsedMs: Date.now() - start,
          attempts,
          fingerprint: fp,
          remainingSpinners: [],
          message: `UI settled after ${Date.now() - start}ms (${attempts} poll(s), fingerprint=${fp})`,
          lastSnapshot,
        };
      }

      if (Date.now() - start >= timeoutMs) {
        return {
          settled: false,
          deviceId: device.id,
          platform: device.platform,
          elapsedMs: Date.now() - start,
          attempts,
          fingerprint: fp,
          remainingSpinners: lastSpinners,
          message:
            lastSpinners.length > 0
              ? `UI did not settle within ${timeoutMs}ms (active spinner(s): ${lastSpinners.join(", ")})`
              : `UI layout kept changing until ${timeoutMs}ms timeout (${attempts} poll(s))`,
          lastSnapshot,
        };
      }

      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  async act(device: MobileDevice, params: UiActParams): Promise<UiActEnhancedResult> {
    const wantDiff = Boolean(params.returnDiff);
    const wantSettle = Boolean(params.settle || wantDiff);

    let beforeSnap: UiSnapshotResult | undefined;
    let beforeLogCursor: number | undefined;
    if (wantDiff) {
      const cached = this.sessionStore.get(device.id);
      if (cached && Date.now() - cached.timestamp < 5_000) {
        beforeSnap = {
          success: true,
          deviceId: device.id,
          platform: device.platform,
          backend: "cache",
          rawNodeCount: cached.elements.length,
          prunedCount: cached.elements.length,
          elements: cached.elements,
          compactTree: "",
          warnings: [],
          message: "",
        };
      } else {
        beforeSnap = (
          await this.snapshot(device, {
            includeScreenshot: false,
            annotate: false,
            skipActiveApp: true,
          })
        ).result;
      }
      if (this.logHub) {
        beforeLogCursor = this.logHub.query(device, { limit: 1 }).nextCursor;
      }
    }

    const baseResult = await this.executeCoreAct(device, params);
    if (!baseResult.success || (!wantSettle && !wantDiff)) {
      return baseResult;
    }

    const enhanced: UiActEnhancedResult = { ...baseResult };
    let settledSnapshot: UiSnapshotResult | undefined;

    if (wantSettle) {
      const idle = await this.waitIdle(device, {
        timeoutMs: params.settleTimeoutMs ?? 4_500,
      });
      enhanced.settled = idle.settled;
      enhanced.settleElapsedMs = idle.elapsedMs;
      settledSnapshot = idle.lastSnapshot;
    }

    if (wantDiff && beforeSnap) {
      // Reuse the final settled snapshot from waitIdle instead of doing a redundant UI tree dump
      const afterSnap =
        settledSnapshot ??
        (
          await this.snapshot(device, {
            includeScreenshot: false,
            annotate: false,
            skipActiveApp: true,
          })
        ).result;
      enhanced.diff = diffUiSnapshots(beforeSnap, afterSnap);

      if (this.logHub && beforeLogCursor !== undefined) {
        const logDelta = this.logHub.query(device, {
          sinceCursor: beforeLogCursor,
          minLevel: "warn",
          limit: 15,
        });
        enhanced.newWarningsOrErrors = logDelta.entries.map((e: LogEntry) => ({
          level: e.level,
          tag: e.tag,
          process: e.process,
          message: e.message.slice(0, 240),
        }));
      }
    }

    return enhanced;
  }

  private async executeCoreAct(device: MobileDevice, params: UiActParams): Promise<UiActResult> {
    const isIos = device.platform === "ios";
    if (isIos) {
      const status = await this.wda.checkStatus(device);
      if (!status.ready) {
        return {
          success: false,
          deviceId: device.id,
          platform: "ios",
          action: params.action,
          backend: "ios-wda-unavailable",
          message:
            `iOS UI action '${params.action}' requires WDA running at ${status.baseUrl}. ` +
            `Start it via device_connect(action='ios_wda_start').`,
        };
      }
    }

    const backend = isIos ? "ios-wda" : "android-adb";
    const actor = params.actor ?? "agent";

    if (params.action === "scroll_until") {
      if (!params.text && !params.identifier) {
        throw new Error("scroll_until requires 'text' or 'identifier' to search for.");
      }
      const maxScrolls = Math.min(Math.max(params.maxScrolls ?? 6, 1), 15);
      for (let attempt = 0; attempt <= maxScrolls; attempt++) {
        await this.snapshot(device, { includeScreenshot: false, annotate: false });
        const found = this.sessionStore.findElement(device.id, {
          text: params.text,
          identifier: params.identifier,
        });
        if (found) {
          return {
            success: true,
            deviceId: device.id,
            platform: device.platform,
            action: "scroll_until",
            backend,
            resolvedTarget: `#${found.id} "${found.text ?? found.label ?? found.identifier}"`,
            message: `Found target after ${attempt} scroll(s)`,
          };
        }
        if (attempt < maxScrolls) {
          const coords = this.computeSwipeCoords(device, { ...params, direction: params.direction ?? "up" });
          if (isIos) {
            await this.wda.swipe(device, coords.x1, coords.y1, coords.x2, coords.y2, 350);
          } else {
            await this.androidUi.swipe(device, coords.x1, coords.y1, coords.x2, coords.y2, 350);
          }
          await new Promise((r) => setTimeout(r, 400));
        }
      }
      return {
        success: false,
        deviceId: device.id,
        platform: device.platform,
        action: "scroll_until",
        backend,
        message: `Target not found after ${maxScrolls} scroll(s)`,
      };
    }

    if (params.action === "tap" || params.action === "double_tap" || params.action === "long_press") {
      const target = await this.resolvePoint(device, params);
      this.liveScreen?.recordAction({
        deviceId: device.id,
        actor,
        action: params.action,
        label: target.label,
        x: Math.round(target.x),
        y: Math.round(target.y),
      });
      if (params.action === "tap") {
        if (isIos) await this.wda.tap(device, target.x, target.y);
        else await this.androidUi.tap(device, target.x, target.y);
      } else if (params.action === "double_tap") {
        if (isIos) await this.wda.doubleTap(device, target.x, target.y);
        else await this.androidUi.doubleTap(device, target.x, target.y);
      } else {
        const dur = params.durationMs ?? 800;
        if (isIos) await this.wda.longPress(device, target.x, target.y, dur);
        else await this.androidUi.longPress(device, target.x, target.y, dur);
      }
      return {
        success: true,
        deviceId: device.id,
        platform: device.platform,
        action: params.action,
        backend,
        resolvedTarget: target.label,
        message: `Executed ${params.action} on ${target.label}`,
      };
    }

    if (params.action === "swipe") {
      const coords = this.computeSwipeCoords(device, params);
      const dur = params.durationMs ?? 350;
      this.liveScreen?.recordAction({
        deviceId: device.id,
        actor,
        action: "swipe",
        label: `swipe ${params.direction ?? "custom"}`,
        x: Math.round(coords.x1),
        y: Math.round(coords.y1),
        endX: Math.round(coords.x2),
        endY: Math.round(coords.y2),
      });
      if (isIos) await this.wda.swipe(device, coords.x1, coords.y1, coords.x2, coords.y2, dur);
      else await this.androidUi.swipe(device, coords.x1, coords.y1, coords.x2, coords.y2, dur);
      return {
        success: true,
        deviceId: device.id,
        platform: device.platform,
        action: "swipe",
        backend,
        message: `Swiped from (${Math.round(coords.x1)},${Math.round(coords.y1)}) to (${Math.round(coords.x2)},${Math.round(coords.y2)})`,
      };
    }

    if (params.action === "type_text") {
      if (!params.inputText) throw new Error("type_text requires 'inputText'.");
      // Optionally tap target field first if specified
      let targetLabel: string | undefined;
      let tapX: number | undefined;
      let tapY: number | undefined;
      if (
        params.targetId !== undefined ||
        params.text ||
        params.identifier ||
        (params.x !== undefined && params.y !== undefined)
      ) {
        const pt = await this.resolvePoint(device, params);
        targetLabel = pt.label;
        tapX = Math.round(pt.x);
        tapY = Math.round(pt.y);
        if (isIos) await this.wda.tap(device, pt.x, pt.y);
        else await this.androidUi.tap(device, pt.x, pt.y);
        await new Promise((r) => setTimeout(r, 250));
      }
      this.liveScreen?.recordAction({
        deviceId: device.id,
        actor,
        action: "type_text",
        label: `"${params.inputText.slice(0, 32)}"`,
        x: tapX,
        y: tapY,
      });
      let usedBackend = backend;
      if (isIos) {
        await this.wda.typeText(device, params.inputText);
      } else {
        const r = await this.androidUi.typeText(device, params.inputText);
        usedBackend = r.backend;
      }
      return {
        success: true,
        deviceId: device.id,
        platform: device.platform,
        action: "type_text",
        backend: usedBackend,
        resolvedTarget: targetLabel,
        message: `Typed ${params.inputText.length} char(s) via ${usedBackend}`,
      };
    }

    if (params.action === "press_key") {
      if (!params.key) throw new Error("press_key requires 'key' (e.g. back, home, enter, backspace).");
      this.liveScreen?.recordAction({
        deviceId: device.id,
        actor,
        action: "press_key",
        label: params.key,
      });
      if (isIos) await this.wda.pressKey(device, params.key);
      else await this.androidUi.pressKey(device, params.key);
      return {
        success: true,
        deviceId: device.id,
        platform: device.platform,
        action: "press_key",
        backend,
        message: `Pressed key '${params.key}'`,
      };
    }

    // alert
    const alertAct = params.alertAction ?? "accept";
    if (isIos) {
      await this.wda.handleAlert(device, alertAct);
      return {
        success: true,
        deviceId: device.id,
        platform: "ios",
        action: "alert",
        backend,
        message: `Executed iOS alert ${alertAct}`,
      };
    }

    // Android system dialog accept/dismiss heuristic
    const buttonTexts =
      alertAct === "accept"
        ? ["允许", "仅在使用期间允许", "始终允许", "确定", "好", "Allow", "While using the app", "OK"]
        : ["拒绝", "不允许", "取消", "Deny", "Don't allow", "Cancel"];
    await this.snapshot(device, { includeScreenshot: false, annotate: false });
    for (const label of buttonTexts) {
      const btn = this.sessionStore.findElement(device.id, { text: label });
      if (btn) {
        await this.androidUi.tap(device, btn.center.x, btn.center.y);
        return {
          success: true,
          deviceId: device.id,
          platform: "android",
          action: "alert",
          backend,
          resolvedTarget: `#${btn.id} "${label}"`,
          message: `Handled Android alert (${alertAct}) by tapping "${label}"`,
        };
      }
    }
    return {
      success: false,
      deviceId: device.id,
      platform: "android",
      action: "alert",
      backend,
      message: `No matching Android dialog button found for '${alertAct}'`,
    };
  }

  async assertUi(
    device: MobileDevice,
    options: {
      text?: string;
      identifier?: string;
      role?: string;
      exists?: boolean;
      timeoutMs?: number;
      pollIntervalMs?: number;
    },
  ): Promise<UiAssertResult> {
    const start = Date.now();
    const expectExists = options.exists ?? true;
    const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 5_000, 300), 30_000);
    const interval = Math.max(options.pollIntervalMs ?? 200, 100);
    let attempts = 0;

    while (true) {
      attempts++;
      const { result } = await this.snapshot(device, {
        includeScreenshot: false,
        annotate: false,
        skipActiveApp: true,
      });
      const matched = result.elements.find((el) => {
        if (options.role && el.role.toLowerCase() !== options.role.toLowerCase()) return false;
        if (
          options.identifier &&
          !(el.identifier ?? "").toLowerCase().includes(options.identifier.toLowerCase())
        ) {
          return false;
        }
        if (options.text) {
          const t = options.text.toLowerCase();
          const inText = (el.text ?? "").toLowerCase().includes(t);
          const inLabel = (el.label ?? "").toLowerCase().includes(t);
          const inVal = (el.value ?? "").toLowerCase().includes(t);
          if (!inText && !inLabel && !inVal) return false;
        }
        return true;
      });

      const satisfied = expectExists ? Boolean(matched) : !matched;
      if (satisfied) {
        return {
          passed: true,
          deviceId: device.id,
          platform: device.platform,
          matchedElement: matched,
          elapsedMs: Date.now() - start,
          attempts,
          message: expectExists
            ? `Assertion passed: matched #${matched?.id} [${matched?.role}] "${matched?.text ?? matched?.label ?? matched?.identifier ?? ""}"`
            : "Assertion passed: element is absent as expected",
        };
      }

      if (Date.now() - start >= timeoutMs) {
        return {
          passed: false,
          deviceId: device.id,
          platform: device.platform,
          matchedElement: matched,
          elapsedMs: Date.now() - start,
          attempts,
          message: expectExists
            ? `Assertion failed after ${attempts} attempt(s) (${timeoutMs}ms): element not found`
            : `Assertion failed after ${attempts} attempt(s): element still present (#${matched?.id})`,
        };
      }

      await new Promise((r) => setTimeout(r, interval));
    }
  }

  async getStateBrief(
    device: MobileDevice,
    options: {
      logHub: LogHub;
      crashInspector: CrashInspector;
      bundleId?: string;
      workspaceRoot?: string;
    },
  ): Promise<DeviceStateBrief> {
    const [{ result: snap }, crashRes] = await Promise.all([
      this.snapshot(device, { includeScreenshot: false, annotate: false, maxElements: 30 }),
      options.crashInspector
        .inspect({
          device,
          bundleId: options.bundleId,
          workspaceRoot: options.workspaceRoot,
          limit: 3,
          quickCountOnly: true,
        })
        .catch(() => ({ reports: [], recentCount: 0, message: "" })),
    ]);

    const logRes = options.logHub.query(device, {
      minLevel: "warn",
      limit: 5,
    });

    const keyElements = snap.elements.slice(0, 20).map((el) => {
      const label = (el.text ?? el.label ?? el.identifier ?? "").replace(/\s+/g, " ").slice(0, 48);
      return `#${el.id} [${el.role}]${label ? ` "${label}"` : ""}${el.clickable ? " *" : ""}`;
    });

    return {
      deviceId: device.id,
      deviceName: device.name,
      platform: device.platform,
      kind: device.kind,
      state: device.state,
      currentScreen: snap.currentScreen,
      uiBackend: snap.backend,
      keyElements,
      recentErrors: logRes.entries.map((e) => ({
        level: e.level,
        tag: e.tag,
        process: e.process,
        message: e.message.slice(0, 200),
      })),
      logCollectorActive: logRes.collectorActive,
      nextLogCursor: logRes.nextCursor,
      recentCrashCount: crashRes.recentCount ?? crashRes.reports.length,
      warnings: snap.warnings,
    };
  }
}
