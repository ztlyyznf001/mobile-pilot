import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SomAnnotator } from "../src/services/som-annotator.js";

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

// Minimal valid 2x2 PNG (base64)
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAADklEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

describe("SomAnnotator", () => {
  it.skipIf(process.platform !== "darwin")(
    "compiles macOS CoreGraphics helper and renders Set-of-Mark JPEG",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mp-som-test-"));
      tmpDirs.push(dir);
      const inPng = path.join(dir, "in.png");
      const outJpg = path.join(dir, "out.jpg");
      fs.writeFileSync(inPng, Buffer.from(TINY_PNG_B64, "base64"));

      const annotator = new SomAnnotator(dir);
      try {
        const res = await annotator.annotate({
          inputPngPath: inPng,
          outputJpgPath: outJpg,
          coordWidth: 393,
          coordHeight: 852,
          elements: [
            {
              id: 1,
              role: "Button",
              text: "OK",
              bounds: { x: 20, y: 40, width: 100, height: 44 },
              center: { x: 70, y: 62 },
              clickable: true,
              enabled: true,
              depth: 1,
            },
          ],
        });

        expect(res.success).toBe(true);
        expect(res.mimeType).toBe("image/jpeg");
        expect(fs.existsSync(outJpg)).toBe(true);
        const buf = fs.readFileSync(outJpg);
        // JPEG magic bytes FF D8 FF
        expect(buf[0]).toBe(0xff);
        expect(buf[1]).toBe(0xd8);
        expect(buf[2]).toBe(0xff);

        // Second warm call hits resident daemon fast thumbnail path without disk output
        const res2 = await annotator.annotate({
          inputPngPath: inPng,
          elements: [],
          maxDimension: 640,
        });
        expect(res2.success).toBe(true);
        expect(res2.mimeType).toBe("image/jpeg");
        expect(res2.base64?.length).toBeGreaterThan(20);
      } finally {
        annotator.dispose();
      }
    },
    45_000,
  );

  it.skipIf(process.platform === "darwin")(
    "degrades gracefully on non-macOS hosts without CoreGraphics",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mp-som-test-"));
      tmpDirs.push(dir);
      const inPng = path.join(dir, "in.png");
      const outJpg = path.join(dir, "out.jpg");
      fs.writeFileSync(inPng, Buffer.from(TINY_PNG_B64, "base64"));

      const annotator = new SomAnnotator(dir);
      const res = await annotator.annotate({
        inputPngPath: inPng,
        outputJpgPath: outJpg,
        coordWidth: 393,
        coordHeight: 852,
        elements: [],
      });

      expect(res.success).toBe(false);
    },
  );
});
