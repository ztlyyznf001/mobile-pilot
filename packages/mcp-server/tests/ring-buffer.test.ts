import { describe, expect, it } from "vitest";
import { parseLogcatLine } from "../src/core/log-hub.js";
import { LogRingBuffer } from "../src/core/ring-buffer.js";

describe("LogRingBuffer", () => {
  it("evicts old entries, supports cursor pagination, level and regex filtering", () => {
    const buf = new LogRingBuffer(100);
    for (let i = 0; i < 120; i++) {
      buf.push({
        timestamp: new Date(1000 + i * 100).toISOString(),
        epochMs: 1000 + i * 100,
        deviceId: "dev-1",
        platform: "android",
        level: i % 10 === 0 ? "error" : "info",
        source: "native",
        tag: i % 2 === 0 ? "Network" : "UI",
        message: `event #${i}`,
      });
    }

    expect(buf.totalBuffered).toBe(100);
    expect(buf.dropped).toBe(20);

    const errors = buf.query({ minLevel: "error", limit: 50 });
    expect(errors.entries.length).toBe(10);
    expect(errors.entries.every((e) => e.level === "error")).toBe(true);

    const next = buf.query({ sinceCursor: errors.nextCursor, minLevel: "error" });
    expect(next.entries.length).toBe(0);

    const byRegex = buf.query({ regex: "event #11[5-9]", tag: "net" });
    expect(byRegex.entries.map((e) => e.message)).toEqual(["event #116", "event #118"]);
  });
});

describe("parseLogcatLine", () => {
  it("parses threadtime format accurately", () => {
    const entry = parseLogcatLine(
      "12-04 16:40:12.345  4321  4399 E OkHttp  : HTTP 500 Internal Server Error",
      "R5CT1234",
    );
    expect(entry).not.toBeNull();
    expect(entry?.level).toBe("error");
    expect(entry?.pid).toBe(4321);
    expect(entry?.tag).toBe("OkHttp");
    expect(entry?.message).toBe("HTTP 500 Internal Server Error");
  });
});
