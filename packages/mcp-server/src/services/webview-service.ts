import type {
  MobileDevice,
  WebViewEvalResult,
  WebViewInspectResult,
  WebViewTarget,
} from "@mobile-pilot/shared";
import type { AndroidWebViewDriver } from "../drivers/android/android-webview.js";
import type { IosSidecarClient } from "../drivers/ios/sidecar-client.js";

interface IosTargetMeta extends WebViewTarget {
  appId?: string;
}

export class WebViewService {
  private readonly targetCache = new Map<string, IosTargetMeta>();

  constructor(
    private readonly androidWebView: AndroidWebViewDriver,
    private readonly sidecar: IosSidecarClient,
  ) {}

  async listTargets(device: MobileDevice): Promise<{
    targets: WebViewTarget[];
    backend: string;
    hint?: string;
  }> {
    if (device.platform === "android") {
      const targets = await this.androidWebView.listTargets(device);
      for (const t of targets) this.targetCache.set(t.id, t);
      return {
        targets,
        backend: "android-cdp",
        hint:
          targets.length === 0
            ? "No debuggable Android WebViews found. Ensure WebView.setWebContentsDebuggingEnabled(true) is enabled in the debug build and a WebView page is open."
            : undefined,
      };
    }

    if (device.kind === "simulator") {
      return {
        targets: [],
        backend: "ios-simulator-webinspector",
        hint:
          "On iOS Simulator, Safari Develop menu / WebKit Inspector attaches over local macOS XPC. For WKWebView debugging on physical iOS devices, enable Settings -> Safari -> Advanced -> Web Inspector and ensure WKWebView.isInspectable = true (iOS 16.4+) with pymobiledevice3 tunneld.",
      };
    }

    try {
      const res = await this.sidecar.webinspectorList(device.udid ?? device.id);
      const targets: IosTargetMeta[] = res.targets.map((t) => ({
        ...t,
        deviceId: device.id,
      }));
      for (const t of targets) this.targetCache.set(t.id, t);
      return {
        targets,
        backend: res.backend,
        hint:
          targets.length === 0
            ? "No inspectable iOS WKWebView pages found. Verify Settings -> Safari -> Advanced -> Web Inspector is ON and WKWebView.isInspectable = true."
            : undefined,
      };
    } catch (err) {
      return {
        targets: [],
        backend: "pymobiledevice3-webinspector",
        hint: `iOS WebInspector unavailable: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private async resolveTarget(device: MobileDevice, targetId?: string): Promise<IosTargetMeta> {
    if (targetId) {
      const cached = this.targetCache.get(targetId);
      if (cached && cached.deviceId === device.id) return cached;
    }

    const { targets } = await this.listTargets(device);
    if (targetId) {
      const match = targets.find((t) => t.id === targetId || t.url.includes(targetId));
      if (match) return this.targetCache.get(match.id) ?? match;
      throw new Error(
        `WebView target '${targetId}' not found. Active targets: ${
          targets.map((t) => `${t.id} (${t.title})`).join(", ") || "none"
        }`,
      );
    }

    if (targets.length === 1 && targets[0]) {
      return this.targetCache.get(targets[0].id) ?? targets[0];
    }

    if (targets.length === 0) {
      throw new Error(`No inspectable WebView pages currently open on ${device.name}.`);
    }

    throw new Error(
      `Multiple WebView targets open; specify targetId:\n${targets
        .map((t) => `- ${t.id} | ${t.title} | ${t.url}`)
        .join("\n")}`,
    );
  }

  async evaluate(
    device: MobileDevice,
    expression: string,
    targetId?: string,
  ): Promise<WebViewEvalResult> {
    const target = await this.resolveTarget(device, targetId);
    if (target.platform === "android") {
      return this.androidWebView.evaluate(target, expression);
    }

    if (!target.appId || target.pageId === undefined) {
      throw new Error(`Missing iOS WebInspector appId/pageId metadata for target ${target.id}`);
    }
    const res = await this.sidecar.webinspectorEval(
      device.udid ?? device.id,
      target.appId,
      target.pageId,
      expression,
    );
    return {
      success: res.success,
      targetId: target.id,
      platform: "ios",
      resultType: res.resultType,
      value: res.value,
      exception: res.exception,
      message: res.success
        ? `Evaluated JS via ${res.backend}`
        : res.exception ?? "iOS WebInspector evaluation failed",
    };
  }

  async inspect(
    device: MobileDevice,
    options: { targetId?: string; selector?: string; limit?: number } = {},
  ): Promise<WebViewInspectResult> {
    const target = await this.resolveTarget(device, options.targetId);

    if (target.platform === "android") {
      const data = await this.androidWebView.inspect(target, {
        selector: options.selector,
        limit: options.limit,
      });
      return {
        success: true,
        targetId: target.id,
        platform: "android",
        backend: "android-cdp",
        consoleEntries: data.consoleEntries,
        networkEntries: data.networkEntries,
        domMatches: data.domMatches,
        message: `Inspected Android WebView '${target.title}' (${data.consoleEntries.length} console, ${data.networkEntries.length} network)`,
      };
    }

    if (!target.appId || target.pageId === undefined) {
      throw new Error(`Missing iOS WebInspector appId/pageId metadata for target ${target.id}`);
    }

    let domMatches: WebViewInspectResult["domMatches"];
    if (options.selector) {
      const domRes = await this.sidecar.webinspectorDom(
        device.udid ?? device.id,
        target.appId,
        target.pageId,
        options.selector,
        options.limit ?? 20,
      );
      domMatches = domRes.domMatches;
    }

    return {
      success: true,
      targetId: target.id,
      platform: "ios",
      backend: target.backend,
      consoleEntries: [],
      networkEntries: [],
      domMatches,
      message: `Inspected iOS WKWebView '${target.title}'${
        domMatches ? ` (${domMatches.length} DOM match(es))` : ""
      }`,
    };
  }
}
