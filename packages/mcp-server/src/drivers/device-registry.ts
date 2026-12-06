import type { DoctorCheckItem, MobileDevice, Platform } from "@mobile-pilot/shared";
import type { AndroidDriver } from "./android/android-driver.js";
import type { IosDriver } from "./ios/ios-driver.js";
import type { PlatformDriver } from "./types.js";

const LIST_CACHE_TTL_MS = 3_000;
const RESOLVE_BY_ID_TTL_MS = 15_000;

interface CachedPlatformList {
  devices: MobileDevice[];
  fetchedAt: number;
}

export class DeviceRegistry {
  private readonly platformCache = new Map<Platform, CachedPlatformList>();
  private readonly inFlight = new Map<Platform, Promise<MobileDevice[]>>();
  private readonly knownDevices = new Map<string, { device: MobileDevice; seenAt: number }>();

  constructor(
    public readonly ios: IosDriver,
    public readonly android: AndroidDriver,
  ) {}

  getDriver(platform: Platform): PlatformDriver {
    return platform === "ios" ? this.ios : this.android;
  }

  invalidateCache(platform?: Platform): void {
    if (platform) {
      this.platformCache.delete(platform);
      for (const [key, entry] of this.knownDevices.entries()) {
        if (entry.device.platform === platform) this.knownDevices.delete(key);
      }
      return;
    }
    this.platformCache.clear();
    this.knownDevices.clear();
  }

  private async fetchPlatform(platform: Platform, forceRefresh: boolean): Promise<MobileDevice[]> {
    const now = Date.now();
    if (!forceRefresh) {
      const cached = this.platformCache.get(platform);
      if (cached && now - cached.fetchedAt < LIST_CACHE_TTL_MS) {
        return cached.devices;
      }
    }

    // Coalesce concurrent scans for the same platform so parallel tool calls share one subprocess scan
    const pending = this.inFlight.get(platform);
    if (pending) return pending;

    const driver = this.getDriver(platform);
    const task = driver
      .listDevices()
      .then((devices) => {
        const ts = Date.now();
        this.platformCache.set(platform, { devices, fetchedAt: ts });
        for (const d of devices) {
          this.knownDevices.set(d.id, { device: d, seenAt: ts });
          if (d.udid && d.udid !== d.id) {
            this.knownDevices.set(d.udid, { device: d, seenAt: ts });
          }
        }
        return devices;
      })
      .finally(() => {
        this.inFlight.delete(platform);
      });

    this.inFlight.set(platform, task);
    return task;
  }

  async listDevices(
    platform?: Platform,
    options?: { forceRefresh?: boolean },
  ): Promise<MobileDevice[]> {
    const forceRefresh = options?.forceRefresh ?? false;
    const tasks: Array<Promise<MobileDevice[]>> = [];
    if (!platform || platform === "ios") tasks.push(this.fetchPlatform("ios", forceRefresh));
    if (!platform || platform === "android") tasks.push(this.fetchPlatform("android", forceRefresh));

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
    forceRefresh?: boolean;
  }): Promise<MobileDevice> {
    // Sub-millisecond fast path: when caller already knows deviceId and we saw it recently, skip subprocess scan
    if (options.deviceId && !options.forceRefresh) {
      const hit = this.knownDevices.get(options.deviceId);
      if (
        hit &&
        Date.now() - hit.seenAt < RESOLVE_BY_ID_TTL_MS &&
        (!options.platform || hit.device.platform === options.platform)
      ) {
        return hit.device;
      }
    }

    const devices = await this.listDevices(options.platform, {
      forceRefresh: options.forceRefresh,
    });

    if (options.deviceId) {
      const exact = devices.find(
        (d) =>
          d.id === options.deviceId ||
          d.udid === options.deviceId ||
          d.name.toLowerCase() === options.deviceId!.toLowerCase(),
      );
      if (exact) return exact;

      // If cached scan missed a newly plugged device, retry once with a fresh scan
      if (!options.forceRefresh) {
        const fresh = await this.listDevices(options.platform, { forceRefresh: true });
        const freshMatch = fresh.find(
          (d) =>
            d.id === options.deviceId ||
            d.udid === options.deviceId ||
            d.name.toLowerCase() === options.deviceId!.toLowerCase(),
        );
        if (freshMatch) return freshMatch;
      }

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
      this.listDevices(undefined, { forceRefresh: true }),
    ]);
    return {
      checks: [...iosChecks, ...androidChecks],
      devices,
    };
  }
}
