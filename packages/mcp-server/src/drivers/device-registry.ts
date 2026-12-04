import type { DoctorCheckItem, MobileDevice, Platform } from "@mobile-pilot/shared";
import type { AndroidDriver } from "./android/android-driver.js";
import type { IosDriver } from "./ios/ios-driver.js";
import type { PlatformDriver } from "./types.js";

export class DeviceRegistry {
  constructor(
    public readonly ios: IosDriver,
    public readonly android: AndroidDriver,
  ) {}

  getDriver(platform: Platform): PlatformDriver {
    return platform === "ios" ? this.ios : this.android;
  }

  async listDevices(platform?: Platform): Promise<MobileDevice[]> {
    const tasks: Array<Promise<MobileDevice[]>> = [];
    if (!platform || platform === "ios") tasks.push(this.ios.listDevices());
    if (!platform || platform === "android") tasks.push(this.android.listDevices());

    const results = await Promise.all(tasks);
    const all = results.flat();

    // Sort physical connected devices first, then simulators/emulators
    return all.sort((a, b) => {
      const score = (d: MobileDevice): number => {
        const connected = d.state === "connected" || d.state === "booted" ? 0 : 10;
        const physical = d.kind === "physical" ? 0 : 2;
        return connected + physical;
      };
      return score(a) - score(b);
    });
  }

  async resolveDevice(options: {
    deviceId?: string;
    platform?: Platform;
  }): Promise<MobileDevice> {
    const devices = await this.listDevices(options.platform);

    if (options.deviceId) {
      const exact = devices.find(
        (d) =>
          d.id === options.deviceId ||
          d.udid === options.deviceId ||
          d.name.toLowerCase() === options.deviceId!.toLowerCase(),
      );
      if (exact) return exact;
      const available =
        devices.length > 0
          ? devices.map((d) => `${d.id} (${d.platform}/${d.kind} "${d.name}", ${d.state})`).join("; ")
          : "none";
      throw new Error(`Device '${options.deviceId}' not found. Available devices: ${available}`);
    }

    const active = devices.filter((d) => d.state === "connected" || d.state === "booted");
    if (active.length === 1 && active[0]) {
      return active[0];
    }

    // Prefer single connected physical device if simulators are also open
    const activePhysical = active.filter((d) => d.kind === "physical");
    if (activePhysical.length === 1 && activePhysical[0]) {
      return activePhysical[0];
    }

    if (active.length === 0) {
      throw new Error(
        `No active ${options.platform ?? "iOS/Android"} device found. Connect a physical device or boot a simulator/emulator, or run device_doctor.`,
      );
    }

    const choices = active
      .map((d) => `- ${d.id} (${d.platform}/${d.kind} "${d.name}")`)
      .join("\n");
    throw new Error(
      `Multiple active devices found; please specify deviceId:\n${choices}`,
    );
  }

  async runDoctorChecks(): Promise<{ checks: DoctorCheckItem[]; devices: MobileDevice[] }> {
    const [iosChecks, androidChecks, devices] = await Promise.all([
      this.ios.doctorChecks(),
      this.android.doctorChecks(),
      this.listDevices(),
    ]);
    return {
      checks: [...iosChecks, ...androidChecks],
      devices,
    };
  }
}
