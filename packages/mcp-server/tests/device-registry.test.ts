import type { MobileDevice } from "@mobile-pilot/shared";
import { describe, expect, it } from "vitest";
import type { AndroidDriver } from "../src/drivers/android/android-driver.js";
import { DeviceRegistry } from "../src/drivers/device-registry.js";
import type { IosDriver } from "../src/drivers/ios/ios-driver.js";

function makeFakeDevice(id: string, platform: "ios" | "android"): MobileDevice {
  return {
    id,
    udid: id,
    platform,
    kind: platform === "ios" ? "simulator" : "emulator",
    name: `${platform}-${id}`,
    connection: "local",
    state: "booted",
    capabilities: {
      build: true,
      install: true,
      launch: true,
      logs: true,
      screenshot: true,
      uiAutomation: true,
      webview: false,
      sandbox: true,
      degradedReasons: [],
    },
  };
}

describe("DeviceRegistry caching & coalescing", () => {
  it("coalesces concurrent scans, serves cached deviceId in O(1), and respects forceRefresh", async () => {
    let iosCalls = 0;
    let androidCalls = 0;

    const fakeIos = {
      platform: "ios",
      async listDevices() {
        iosCalls++;
        await new Promise((r) => setTimeout(r, 25));
        return [makeFakeDevice("SIM-1", "ios")];
      },
      async doctorChecks() {
        return [];
      },
    } as unknown as IosDriver;

    const fakeAndroid = {
      platform: "android",
      async listDevices() {
        androidCalls++;
        await new Promise((r) => setTimeout(r, 25));
        return [makeFakeDevice("EMU-1", "android")];
      },
      async doctorChecks() {
        return [];
      },
    } as unknown as AndroidDriver;

    const registry = new DeviceRegistry(fakeIos, fakeAndroid);

    // 3 concurrent calls coalesce into 1 scan per platform
    const [a, b, c] = await Promise.all([
      registry.listDevices(),
      registry.listDevices(),
      registry.listDevices(),
    ]);
    expect(a).toHaveLength(2);
    expect(b).toHaveLength(2);
    expect(c).toHaveLength(2);
    expect(iosCalls).toBe(1);
    expect(androidCalls).toBe(1);

    // Repeated resolveDevice by known ID uses zero subprocess scans
    const resolved = await registry.resolveDevice({ deviceId: "SIM-1" });
    expect(resolved.id).toBe("SIM-1");
    expect(iosCalls).toBe(1);
    expect(androidCalls).toBe(1);

    // forceRefresh bypasses cache
    await registry.listDevices("ios", { forceRefresh: true });
    expect(iosCalls).toBe(2);
    expect(androidCalls).toBe(1);
  });
});
