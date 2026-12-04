import type { MobileDevice } from "@mobile-pilot/shared";
import { execCommand } from "../../core/env.js";

const ANDROID_KEYCODES: Record<string, string> = {
  back: "KEYCODE_BACK",
  home: "KEYCODE_HOME",
  enter: "KEYCODE_ENTER",
  backspace: "KEYCODE_DEL",
  delete: "KEYCODE_DEL",
  tab: "KEYCODE_TAB",
  escape: "KEYCODE_ESCAPE",
  app_switch: "KEYCODE_APP_SWITCH",
  volume_up: "KEYCODE_VOLUME_UP",
  volume_down: "KEYCODE_VOLUME_DOWN",
  power: "KEYCODE_POWER",
};

const ADB_IME_ID = "com.android.adbkeyboard/.AdbIME";

function isAsciiSafe(text: string): boolean {
  return /^[\x20-\x7E]+$/.test(text);
}

function escapeAdbInputText(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/ /g, "%s")
    .replace(/(["'&|;<>()$*?!`~])/g, "\\$1");
}

export class AndroidUiDriver {
  private readonly helperPort: number;

  constructor() {
    this.helperPort = Number(process.env.MOBILE_PILOT_ANDROID_HELPER_PORT || 6790);
  }

  /**
   * Probes whether an on-device UiAutomator2 HTTP server is active and reachable on localhost.
   */
  async probeHelper(device: MobileDevice): Promise<{ active: boolean; baseUrl: string }> {
    const baseUrl = `http://127.0.0.1:${this.helperPort}`;
    // Ensure port forward is attempted lazily if a helper is installed
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 800);
      const res = await fetch(`${baseUrl}/status`, { signal: controller.signal });
      clearTimeout(t);
      if (res.ok) return { active: true, baseUrl };
    } catch {
      // Try forwarding tcp:6790 -> tcp:6790 once
      const fwd = await execCommand("adb", [
        "-s",
        device.id,
        "forward",
        `tcp:${this.helperPort}`,
        `tcp:${this.helperPort}`,
      ], { timeoutMs: 3_000 });
      if (fwd.exitCode === 0) {
        try {
          const controller = new AbortController();
          const t = setTimeout(() => controller.abort(), 800);
          const res = await fetch(`${baseUrl}/status`, { signal: controller.signal });
          clearTimeout(t);
          if (res.ok) return { active: true, baseUrl };
        } catch {
          // Helper not running on device
        }
      }
    }
    return { active: false, baseUrl };
  }

  async getCurrentActivity(device: MobileDevice): Promise<string | undefined> {
    const res = await execCommand(
      "adb",
      ["-s", device.id, "shell", "dumpsys", "window", "displays"],
      { timeoutMs: 6_000 },
    );
    const m1 = res.stdout.match(/mCurrentFocus=Window\{[^\n]*?\s+([a-zA-Z0-9_.$]+\/[a-zA-Z0-9_.$]+)\}/);
    if (m1?.[1]) return m1[1];

    const res2 = await execCommand(
      "adb",
      ["-s", device.id, "shell", "dumpsys", "activity", "activities"],
      { timeoutMs: 6_000 },
    );
    const m2 = res2.stdout.match(/topResumedActivity=ActivityRecord\{[^\n]*?\s+([a-zA-Z0-9_.$]+\/[a-zA-Z0-9_.$]+)/);
    return m2?.[1];
  }

  async getScreenSize(device: MobileDevice): Promise<{ width?: number; height?: number }> {
    const res = await execCommand("adb", ["-s", device.id, "shell", "wm", "size"], {
      timeoutMs: 5_000,
    });
    const override = res.stdout.match(/Override size:\s*(\d+)x(\d+)/i);
    if (override?.[1] && override[2]) {
      return { width: Number(override[1]), height: Number(override[2]) };
    }
    const physical = res.stdout.match(/Physical size:\s*(\d+)x(\d+)/i);
    if (physical?.[1] && physical[2]) {
      return { width: Number(physical[1]), height: Number(physical[2]) };
    }
    return {};
  }

  async dumpUiXml(device: MobileDevice): Promise<{ xml: string; backend: string }> {
    // Layer 2: prefer fast anti-animation UiAutomator2 HTTP Helper if active
    const helper = await this.probeHelper(device);
    if (helper.active) {
      try {
        const res = await fetch(`${helper.baseUrl}/wd/hub/source`);
        if (res.ok) {
          const body = (await res.json()) as { value?: string };
          if (typeof body.value === "string" && body.value.includes("<hierarchy")) {
            return { xml: body.value, backend: "android-uiautomator2-helper" };
          }
        }
      } catch {
        // Fall through to adb baseline
      }
    }

    // Layer 1: zero-install adb uiautomator dump (--compressed first, retry uncompressed)
    const dumpPath = "/data/local/tmp/mobile_pilot_ui.xml";
    const attempts = [
      ["-s", device.id, "shell", "uiautomator", "dump", "--compressed", dumpPath],
      ["-s", device.id, "shell", "uiautomator", "dump", dumpPath],
    ];

    let lastErr = "";
    for (const args of attempts) {
      const dumpRes = await execCommand("adb", args, { timeoutMs: 12_000 });
      if (dumpRes.exitCode === 0 && !dumpRes.stdout.includes("ERROR:")) {
        const catRes = await execCommand("adb", ["-s", device.id, "exec-out", "cat", dumpPath], {
          timeoutMs: 8_000,
        });
        if (catRes.exitCode === 0 && catRes.stdout.includes("<hierarchy")) {
          return { xml: catRes.stdout, backend: "adb-uiautomator" };
        }
        lastErr = catRes.stderr || catRes.stdout;
      } else {
        lastErr = dumpRes.stderr || dumpRes.stdout;
      }
      await new Promise((r) => setTimeout(r, 350));
    }

    throw new Error(
      `Android uiautomator dump failed (screen may have continuous animations blocking idle state): ${lastErr.trim()}`,
    );
  }

  async tap(device: MobileDevice, x: number, y: number): Promise<void> {
    const res = await execCommand("adb", [
      "-s",
      device.id,
      "shell",
      "input",
      "tap",
      String(Math.round(x)),
      String(Math.round(y)),
    ]);
    if (res.exitCode !== 0) {
      throw new Error(
        `adb tap failed (on Xiaomi/OPPO/vivo enable 'USB debugging (Security settings)'): ${(res.stderr || res.stdout).trim()}`,
      );
    }
  }

  async doubleTap(device: MobileDevice, x: number, y: number): Promise<void> {
    await this.tap(device, x, y);
    await new Promise((r) => setTimeout(r, 80));
    await this.tap(device, x, y);
  }

  async longPress(device: MobileDevice, x: number, y: number, durationMs = 750): Promise<void> {
    const rx = String(Math.round(x));
    const ry = String(Math.round(y));
    const res = await execCommand("adb", [
      "-s",
      device.id,
      "shell",
      "input",
      "swipe",
      rx,
      ry,
      rx,
      ry,
      String(durationMs),
    ]);
    if (res.exitCode !== 0) {
      throw new Error((res.stderr || res.stdout).trim());
    }
  }

  async swipe(
    device: MobileDevice,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    durationMs = 300,
  ): Promise<void> {
    const res = await execCommand("adb", [
      "-s",
      device.id,
      "shell",
      "input",
      "swipe",
      String(Math.round(x1)),
      String(Math.round(y1)),
      String(Math.round(x2)),
      String(Math.round(y2)),
      String(durationMs),
    ]);
    if (res.exitCode !== 0) {
      throw new Error((res.stderr || res.stdout).trim());
    }
  }

  async pressKey(device: MobileDevice, key: string): Promise<void> {
    const keycode = ANDROID_KEYCODES[key.toLowerCase()] ?? key.toUpperCase();
    const res = await execCommand("adb", ["-s", device.id, "shell", "input", "keyevent", keycode]);
    if (res.exitCode !== 0) {
      throw new Error((res.stderr || res.stdout).trim());
    }
  }

  private async hasAdbKeyboard(device: MobileDevice): Promise<boolean> {
    const res = await execCommand("adb", ["-s", device.id, "shell", "ime", "list", "-s"], {
      timeoutMs: 5_000,
    });
    return res.stdout.includes(ADB_IME_ID);
  }

  async typeText(device: MobileDevice, text: string): Promise<{ backend: string }> {
    if (isAsciiSafe(text)) {
      const escaped = escapeAdbInputText(text);
      const res = await execCommand("adb", ["-s", device.id, "shell", "input", "text", escaped]);
      if (res.exitCode === 0) return { backend: "adb-input-ascii" };
    }

    // Unicode / Chinese input path 1: ADBKeyboard IME broadcast (base64 UTF-8)
    if (await this.hasAdbKeyboard(device)) {
      await execCommand("adb", ["-s", device.id, "shell", "ime", "set", ADB_IME_ID]);
      const b64 = Buffer.from(text, "utf8").toString("base64");
      const res = await execCommand("adb", [
        "-s",
        device.id,
        "shell",
        "am",
        "broadcast",
        "-a",
        "ADB_INPUT_B64",
        "--es",
        "msg",
        b64,
      ]);
      if (res.exitCode === 0) return { backend: "adb-keyboard-b64" };
    }

    // Unicode / Chinese input path 2: clipboard set + KEYCODE_PASTE (Android 10+ cmd clipboard)
    const setRes = await execCommand("adb", [
      "-s",
      device.id,
      "shell",
      "cmd",
      "clipboard",
      "set",
      "text",
      text,
    ]);
    if (setRes.exitCode === 0) {
      await execCommand("adb", ["-s", device.id, "shell", "input", "keyevent", "279"]);
      return { backend: "adb-clipboard-paste" };
    }

    throw new Error(
      "Unicode/Chinese text input on this Android device requires ADBKeyboard IME (https://github.com/senzhk/ADBKeyBoard) or UiAutomator2 helper.",
    );
  }

  async getClipboard(device: MobileDevice): Promise<string> {
    const res = await execCommand("adb", ["-s", device.id, "shell", "cmd", "clipboard", "get"], {
      timeoutMs: 5_000,
    });
    if (res.exitCode !== 0) {
      throw new Error(`Unable to read Android clipboard: ${(res.stderr || res.stdout).trim()}`);
    }
    return res.stdout.trim();
  }

  async setClipboard(device: MobileDevice, text: string): Promise<void> {
    const res = await execCommand("adb", [
      "-s",
      device.id,
      "shell",
      "cmd",
      "clipboard",
      "set",
      "text",
      text,
    ]);
    if (res.exitCode !== 0) {
      throw new Error(`Unable to set Android clipboard: ${(res.stderr || res.stdout).trim()}`);
    }
  }

  async managePermission(
    device: MobileDevice,
    bundleId: string,
    action: "list" | "grant" | "revoke",
    permission?: string,
  ): Promise<{ success: boolean; permissions?: string[]; message: string }> {
    if (action === "list") {
      const res = await execCommand(
        "adb",
        ["-s", device.id, "shell", "dumpsys", "package", bundleId],
        { timeoutMs: 8_000 },
      );
      if (res.exitCode !== 0) {
        return { success: false, message: (res.stderr || res.stdout).trim() };
      }
      const perms = new Set<string>();
      for (const m of res.stdout.matchAll(/(android\.permission\.[A-Z0-9_]+):\s*granted=(true|false)/g)) {
        if (m[1] && m[2]) perms.add(`${m[1]} (${m[2] === "true" ? "granted" : "denied"})`);
      }
      return {
        success: true,
        permissions: Array.from(perms).sort(),
        message: `Found ${perms.size} runtime permission(s) for ${bundleId}`,
      };
    }

    if (!permission) {
      return { success: false, message: `permission is required for action '${action}'` };
    }
    const fullPerm = permission.includes(".")
      ? permission
      : `android.permission.${permission.toUpperCase()}`;
    const res = await execCommand("adb", ["-s", device.id, "shell", "pm", action, bundleId, fullPerm]);
    return {
      success: res.exitCode === 0,
      message:
        res.exitCode === 0
          ? `${action}ed ${fullPerm} for ${bundleId}`
          : (res.stderr || res.stdout).trim(),
    };
  }
}
