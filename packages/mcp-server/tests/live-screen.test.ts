import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { IosSidecarClient } from "../src/drivers/ios/sidecar-client.js";
import type { WdaManager } from "../src/drivers/ios/wda-manager.js";
import { extractJpegFrames, LiveScreenService } from "../src/services/live-screen.js";
import type { SomAnnotator } from "../src/services/som-annotator.js";

describe("extractJpegFrames (WDA MJPEG stream parser)", () => {
  it("extracts multiple complete JPEG frames split across arbitrary TCP chunk boundaries", () => {
    const header = Buffer.from("--BoundaryString\r\nContent-Type: image/jpeg\r\n\r\n");
    const frame1 = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0x03, 0xff, 0xd9]);
    const frame2PartA = Buffer.from([0xff, 0xd8, 0xaa, 0xbb]);
    const frame2PartB = Buffer.from([0xcc, 0xdd, 0xff, 0xd9]);

    const chunk1 = Buffer.concat([header, frame1, header, frame2PartA]);
    const step1 = extractJpegFrames(Buffer.alloc(0), chunk1);
    expect(step1.frames).toHaveLength(1);
    expect(step1.frames[0]).toEqual(frame1);
    expect(step1.remainder).toEqual(frame2PartA);

    const step2 = extractJpegFrames(step1.remainder, frame2PartB);
    expect(step2.frames).toHaveLength(1);
    expect(step2.frames[0]).toEqual(Buffer.concat([frame2PartA, frame2PartB]));
    expect(step2.remainder.length).toBe(0);
  });
});

describe("LiveScreenService action event stream", () => {
  it("records incremental Agent & User actions and serves slices since sequence cursor", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mp-live-test-"));
    const service = new LiveScreenService(
      {} as WdaManager,
      {} as IosSidecarClient,
      {} as SomAnnotator,
      dir,
    );

    try {
      const a1 = service.recordAction({
        deviceId: "DEV-1",
        actor: "agent",
        action: "tap",
        label: '#3 "Login"',
        x: 196,
        y: 620,
      });
      const a2 = service.recordAction({
        deviceId: "DEV-1",
        actor: "user",
        action: "swipe",
        x: 200,
        y: 600,
        endX: 200,
        endY: 200,
      });

      const all = service.getActionsSince("DEV-1", 0);
      expect(all.events).toHaveLength(2);
      expect(all.lastSeq).toBe(a2.seq);

      const delta = service.getActionsSince("DEV-1", a1.seq);
      expect(delta.events).toHaveLength(1);
      expect(delta.events[0]?.actor).toBe("user");
      expect(delta.events[0]?.action).toBe("swipe");
    } finally {
      service.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
