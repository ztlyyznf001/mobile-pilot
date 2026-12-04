import { describe, expect, it } from "vitest";
import { parseAndroidCrashText, parseIosIpsReport } from "../src/services/crash-inspector.js";

describe("parseIosIpsReport", () => {
  it("parses Apple IPS v2 JSON crash reports and tracks unsymbolicated app frames", () => {
    const header = JSON.stringify({
      app_name: "MiniXI",
      bundleID: "com.zhaotianli.minixi",
      timestamp: "2026-12-04 23:45:00 +0800",
    });
    const body = JSON.stringify({
      procName: "MiniXI",
      bundleInfo: { CFBundleIdentifier: "com.zhaotianli.minixi" },
      cpuType: "ARM-64",
      exception: { type: "EXC_BAD_ACCESS", signal: "SIGSEGV" },
      termination: { indicator: "Namespace SIGNAL, Code 11" },
      faultingThread: 0,
      usedImages: [
        { name: "MiniXI", uuid: "AAAA-BBBB", base: 4294967296, arch: "arm64" },
        { name: "UIKitCore", uuid: "CCCC-DDDD", base: 6442450944, arch: "arm64" },
      ],
      threads: [
        {
          triggered: true,
          frames: [
            { imageIndex: 0, imageOffset: 4096 },
            { imageIndex: 1, imageOffset: 8192, symbol: "-[UIApplication sendAction:]", symbolLocation: 42 },
          ],
        },
      ],
    });

    const parsed = parseIosIpsReport(`${header}\n${body}`, "/tmp/MiniXI-2026.ips");
    expect(parsed.summary.process).toBe("MiniXI");
    expect(parsed.summary.bundleId).toBe("com.zhaotianli.minixi");
    expect(parsed.summary.exceptionType).toBe("EXC_BAD_ACCESS");
    expect(parsed.summary.frames.length).toBe(2);
    expect(parsed.summary.frames[0]?.isAppFrame).toBe(true);
    expect(parsed.unsymbolicatedAddresses).toEqual([{ frameIdx: 0, address: "0x100001000" }]);
    expect(parsed.appImage?.name).toBe("MiniXI");
  });
});

describe("parseAndroidCrashText", () => {
  it("extracts exception, process, and app stack frames from Android crash text", () => {
    const raw = `
Process: com.demo.app
Flags: 0x3898be46
Package: com.demo.app v1 (1.0)
java.lang.NullPointerException: Attempt to invoke virtual method on a null object reference
    at com.demo.app.HomeActivity.onCreate(HomeActivity.kt:48)
    at android.app.Activity.performCreate(Activity.java:8595)
`;
    const summary = parseAndroidCrashText(raw, "crash");
    expect(summary).not.toBeNull();
    expect(summary?.process).toBe("com.demo.app");
    expect(summary?.exceptionType).toContain("NullPointerException");
    expect(summary?.frames[0]).toMatchObject({
      symbol: "com.demo.app.HomeActivity.onCreate",
      file: "HomeActivity.kt",
      line: 48,
      isAppFrame: true,
    });
    expect(summary?.frames[1]?.isAppFrame).toBe(false);
  });
});
