import { describe, expect, it } from "vitest";
import { isPhysicalDevicectlDevice } from "../src/drivers/ios/ios-driver.js";

describe("isPhysicalDevicectlDevice", () => {
  it("filters out Xcode 27 simulated devices reported by devicectl", () => {
    expect(
      isPhysicalDevicectlDevice({
        identifier: "6F05EF94-4A6D-4E16-8AC6-CBACA22033DE",
        hardwareProperties: {
          udid: "6F05EF94-4A6D-4E16-8AC6-CBACA22033DE",
          platform: "iOS",
          reality: "simulated",
        },
        connectionProperties: {
          transportType: "sameMachine",
          tunnelState: "connected",
        },
      }),
    ).toBe(false);
  });

  it("keeps real physical iOS and iPadOS devices", () => {
    expect(
      isPhysicalDevicectlDevice({
        identifier: "00008140-001234567890001E",
        hardwareProperties: {
          udid: "00008140-001234567890001E",
          platform: "iOS",
          reality: "physical",
        },
        connectionProperties: {
          transportType: "wired",
          tunnelState: "connected",
        },
      }),
    ).toBe(true);
  });
});
