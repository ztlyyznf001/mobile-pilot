import { describe, expect, it } from "vitest";
import type { UiElement } from "@mobile-pilot/shared";
import {
  computeUiFingerprint,
  detectLoadingSpinners,
  diffUiSnapshots,
} from "../src/services/ui-diff.js";

function makeEl(overrides: Partial<UiElement> & { id: number; role: string }): UiElement {
  return {
    bounds: { x: 10, y: 20, width: 100, height: 40 },
    center: { x: 60, y: 40 },
    clickable: true,
    enabled: true,
    depth: 1,
    ...overrides,
  };
}

describe("ui-diff & idle detection", () => {
  it("produces identical fingerprint despite 1px subpixel jitter", () => {
    const a = [makeEl({ id: 1, role: "Button", text: "拍照", bounds: { x: 100, y: 200, width: 80, height: 40 } })];
    const b = [makeEl({ id: 1, role: "Button", text: "拍照", bounds: { x: 101, y: 201, width: 80, height: 40 } })];
    expect(computeUiFingerprint(a, "HomeVC")).toBe(computeUiFingerprint(b, "HomeVC"));
  });

  it("detects loading spinners by role and localized loading text", () => {
    const els = [
      makeEl({ id: 1, role: "ActivityIndicator" }),
      makeEl({ id: 2, role: "StaticText", text: "加载中..." }),
      makeEl({ id: 3, role: "Button", text: "确定" }),
    ];
    expect(detectLoadingSpinners(els)).toEqual(['#1 [ActivityIndicator]', '#2 "加载中..."']);
  });

  it("computes added, removed, changed elements and screen transitions cleanly", () => {
    const before = {
      currentScreen: "LoginVC",
      elements: [
        makeEl({ id: 1, role: "TextField", identifier: "name_input", value: "" }),
        makeEl({ id: 2, role: "Button", text: "登录" }),
      ],
    };
    const after = {
      currentScreen: "HomeVC",
      elements: [
        makeEl({ id: 1, role: "TextField", identifier: "name_input", value: "Leo" }),
        makeEl({ id: 2, role: "Button", text: "创建球员" }),
      ],
    };

    const diff = diffUiSnapshots(before, after);
    expect(diff.screenChanged).toBe(true);
    expect(diff.added.map((e) => e.text)).toEqual(["创建球员"]);
    expect(diff.removed.map((e) => e.text)).toEqual(["登录"]);
    expect(diff.changed).toEqual([
      {
        id: 1,
        role: "TextField",
        beforeText: undefined,
        afterText: undefined,
        beforeValue: "",
        afterValue: "Leo",
      },
    ]);
  });
});
