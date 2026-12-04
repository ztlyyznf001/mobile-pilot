import { describe, expect, it } from "vitest";
import { parseFlowDefinition, serializeFlowToYaml } from "../src/services/flow-runner.js";

describe("parseFlowDefinition & serializeFlowToYaml", () => {
  it("parses Maestro-style shorthand & block YAML flows cleanly", () => {
    const yaml = `
# MiniXI regression smoke flow
name: "MiniXI Create Player"
bundleId: com.zhaotianli.minixi
steps:
  - restart
  - sleep: 500
  - tap: "拍照"
  - type_text:
      text: "球员名"
      inputText: "梅西 Leo"
      settle: true
  - assert_visible: "使用这张照片"
  - screenshot
`;
    const parsed = parseFlowDefinition(yaml);
    expect(parsed.name).toBe("MiniXI Create Player");
    expect(parsed.bundleId).toBe("com.zhaotianli.minixi");
    expect(parsed.steps).toHaveLength(6);
    expect(parsed.steps[0]).toEqual({ action: "restart" });
    expect(parsed.steps[1]).toEqual({ action: "sleep", durationMs: 500 });
    expect(parsed.steps[2]).toEqual({ action: "tap", text: "拍照" });
    expect(parsed.steps[3]).toEqual({
      action: "type_text",
      text: "球员名",
      inputText: "梅西 Leo",
      settle: true,
    });
    expect(parsed.steps[4]).toEqual({ action: "assert_visible", text: "使用这张照片" });
    expect(parsed.steps[5]).toEqual({ action: "screenshot" });

    // Roundtrip YAML serialization
    const serialized = serializeFlowToYaml(parsed);
    const reparsed = parseFlowDefinition(serialized);
    expect(reparsed).toEqual(parsed);
  });

  it("parses JSON flow array directly", () => {
    const parsed = parseFlowDefinition(
      JSON.stringify([
        { action: "deeplink", url: "minixi://home" },
        { action: "wait_idle", timeoutMs: 3000 },
      ]),
      "json-flow",
    );
    expect(parsed.name).toBe("json-flow");
    expect(parsed.steps).toHaveLength(2);
  });
});
