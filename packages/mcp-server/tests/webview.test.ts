import { describe, expect, it } from "vitest";
import { parseAndroidDevtoolsSockets } from "../src/drivers/android/android-webview.js";

describe("parseAndroidDevtoolsSockets", () => {
  it("discovers unique WebView, Chrome, and XWeb DevTools abstract sockets with PIDs", () => {
    const sample = `
Num       RefCount Protocol Flags    Type St Inode Path
0000000000000000: 00000002 00000000 00010000 0001 01 12345 @webview_devtools_remote_9821
0000000000000000: 00000002 00000000 00010000 0001 01 12346 @webview_devtools_remote_9821
0000000000000000: 00000002 00000000 00010000 0001 01 12347 @chrome_devtools_remote
0000000000000000: 00000002 00000000 00010000 0001 01 12348 @xweb_devtools_remote_4410
0000000000000000: 00000002 00000000 00010000 0001 01 12349 /dev/socket/logdw
`;
    expect(parseAndroidDevtoolsSockets(sample)).toEqual([
      { socketName: "webview_devtools_remote_9821", pid: 9821 },
      { socketName: "chrome_devtools_remote", pid: undefined },
      { socketName: "xweb_devtools_remote_4410", pid: 4410 },
    ]);
  });
});
