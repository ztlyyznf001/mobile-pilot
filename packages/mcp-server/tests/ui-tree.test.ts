import { describe, expect, it } from "vitest";
import {
  parseAndroidUiXml,
  parseIosWdaJson,
  pruneUiTree,
  UiSessionStore,
} from "../src/services/ui-tree.js";

describe("parseAndroidUiXml & pruneUiTree", () => {
  it("parses Android uiautomator XML, strips wrapper layouts, and assigns Set-of-Mark IDs", () => {
    const xml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" content-desc="" clickable="false" enabled="true" bounds="[0,0][1080,2400]">
    <node index="0" text="" resource-id="" class="android.widget.LinearLayout" content-desc="" clickable="false" enabled="true" bounds="[0,0][1080,2400]">
      <node index="0" text="创建你的球员" resource-id="com.demo:id/title" class="android.widget.TextView" content-desc="" clickable="false" enabled="true" bounds="[48,180][520,260]" />
      <node index="1" text="拍照" resource-id="com.demo:id/btn_camera" class="android.widget.Button" content-desc="Take Photo" clickable="true" enabled="true" bounds="[200,900][500,1020]" />
      <node index="2" text="offscreen" resource-id="" class="android.widget.TextView" content-desc="" clickable="false" enabled="true" bounds="[0,2500][300,2600]" />
    </node>
  </node>
</hierarchy>`;

    const parsed = parseAndroidUiXml(xml);
    expect(parsed.nodes.length).toBe(5);
    expect(parsed.screenWidth).toBe(1080);

    const pruned = pruneUiTree(parsed.nodes, { screenWidth: 1080, screenHeight: 2400 });
    expect(pruned.elements.length).toBe(2);
    expect(pruned.elements[0]).toMatchObject({
      id: 1,
      role: "TextView",
      text: "创建你的球员",
      identifier: "com.demo:id/title",
    });
    expect(pruned.elements[1]).toMatchObject({
      id: 2,
      role: "Button",
      text: "拍照",
      clickable: true,
      center: { x: 350, y: 960 },
    });
    expect(pruned.compactTree).toContain('#2 [Button] "拍照"');
  });
});

describe("parseIosWdaJson & UiSessionStore", () => {
  it("parses WDA JSON hierarchy and resolves elements by id/text/identifier", () => {
    const wda = {
      value: {
        type: "XCUIElementTypeApplication",
        name: "MiniXI",
        rect: { x: 0, y: 0, width: 393, height: 852 },
        isVisible: "1",
        isEnabled: "1",
        children: [
          {
            type: "XCUIElementTypeOther",
            rect: { x: 0, y: 0, width: 393, height: 852 },
            isVisible: "1",
            isEnabled: "1",
            children: [
              {
                type: "XCUIElementTypeButton",
                name: "confirm_photo_btn",
                label: "使用这张照片",
                rect: { x: 40, y: 580, width: 313, height: 52 },
                isVisible: "1",
                isEnabled: "1",
              },
              {
                type: "XCUIElementTypeTextField",
                name: "player_name_input",
                label: "球员名",
                value: "例如 Leo",
                rect: { x: 40, y: 490, width: 313, height: 48 },
                isVisible: "1",
                isEnabled: "1",
              },
            ],
          },
        ],
      },
    };

    const parsed = parseIosWdaJson(wda);
    expect(parsed.activeApp).toBe("MiniXI");
    expect(parsed.screenWidth).toBe(393);

    const pruned = pruneUiTree(parsed.nodes, {
      screenWidth: parsed.screenWidth,
      screenHeight: parsed.screenHeight,
    });
    expect(pruned.elements.length).toBe(2);

    const store = new UiSessionStore();
    store.set("sim-1", {
      screenWidth: parsed.screenWidth,
      screenHeight: parsed.screenHeight,
      elements: pruned.elements,
    });

    expect(store.findElement("sim-1", { text: "使用这张照片" })?.role).toBe("Button");
    expect(store.findElement("sim-1", { identifier: "player_name" })?.value).toBe("例如 Leo");
    expect(store.findElement("sim-1", { targetId: 1 })?.role).toBe("TextField");
  });

  it("handles already-unwrapped Appium WDA root with value: null and CGRect frame strings", () => {
    const unwrappedRoot = {
      type: "Application",
      label: "MINI XI",
      value: null,
      frame: "{{0, 0}, {402, 874}}",
      isVisible: "1",
      isEnabled: "1",
      children: [
        {
          type: "Button",
          label: "拍照",
          name: "拍照",
          rawIdentifier: "btn_camera",
          value: null,
          frame: "{{110, 434}, {86, 37}}",
          isVisible: "1",
          isEnabled: "1",
        },
      ],
    };
    const parsed = parseIosWdaJson(unwrappedRoot);
    expect(parsed.activeApp).toBe("MINI XI");
    expect(parsed.screenWidth).toBe(402);
    expect(parsed.screenHeight).toBe(874);
    const pruned = pruneUiTree(parsed.nodes, {
      screenWidth: parsed.screenWidth,
      screenHeight: parsed.screenHeight,
    });
    expect(pruned.elements).toHaveLength(1);
    expect(pruned.elements[0]).toMatchObject({
      role: "Button",
      text: "拍照",
      identifier: "btn_camera",
      bounds: { x: 110, y: 434, width: 86, height: 37 },
    });
  });
});
