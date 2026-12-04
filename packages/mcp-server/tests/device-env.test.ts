import { describe, expect, it } from "vitest";
import { mapScaleToIosContentSize } from "../src/services/device-env.js";

describe("mapScaleToIosContentSize", () => {
  it("maps numeric font scales to Apple Dynamic Type categories", () => {
    expect(mapScaleToIosContentSize(0.8)).toBe("extra-small");
    expect(mapScaleToIosContentSize(1.0)).toBe("large");
    expect(mapScaleToIosContentSize(1.3)).toBe("extra-extra-large");
    expect(mapScaleToIosContentSize(2.0)).toBe("accessibility-extra-large");
  });

  it("preserves explicit valid Apple content size categories", () => {
    expect(mapScaleToIosContentSize(1.0, "accessibility-medium")).toBe("accessibility-medium");
  });
});
