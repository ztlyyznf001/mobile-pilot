import fs from "node:fs";
import path from "node:path";
import type { UiElement } from "@mobile-pilot/shared";
import { ensureDir, execCommand, resolveExecutable } from "../core/env.js";

/**
 * Tiny zero-dependency macOS CoreGraphics/AppKit Swift source compiled once into
 * ${dataDir}/bin/som-draw for sub-40ms Set-of-Mark bounding box + badge annotation.
 */
const SOM_DRAW_SWIFT = String.raw`
import Foundation
import AppKit
import CoreGraphics

struct BoxItem: Decodable {
  let id: Int
  let x: Double
  let y: Double
  let width: Double
  let height: Double
  let clickable: Bool
  let focused: Bool?
}

struct Payload: Decodable {
  let coordWidth: Double
  let coordHeight: Double
  let maxDimension: Double
  let items: [BoxItem]
}

let args = CommandLine.arguments
guard args.count >= 4 else {
  fputs("Usage: som-draw <input.png> <output.jpg> <boxes.json>\n", stderr)
  exit(1)
}

let inputPath = args[1]
let outputPath = args[2]
let jsonPath = args[3]

guard let jsonData = try? Data(contentsOf: URL(fileURLWithPath: jsonPath)),
      let payload = try? JSONDecoder().decode(Payload.self, from: jsonData) else {
  fputs("Failed to decode boxes JSON\n", stderr)
  exit(2)
}

guard let srcImage = NSImage(contentsOfFile: inputPath),
      let cgImg = srcImage.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
  fputs("Failed to load input image\n", stderr)
  exit(3)
}

let origW = Double(cgImg.width)
let origH = Double(cgImg.height)
let maxDim = max(320.0, payload.maxDimension)
let downScale = min(1.0, maxDim / max(origW, origH))
let outW = max(1, Int((origW * downScale).rounded()))
let outH = max(1, Int((origH * downScale).rounded()))

let coordW = payload.coordWidth > 0 ? payload.coordWidth : origW
let coordH = payload.coordHeight > 0 ? payload.coordHeight : origH
let scaleX = Double(outW) / coordW
let scaleY = Double(outH) / coordH

guard let rep = NSBitmapImageRep(
  bitmapDataPlanes: nil,
  pixelsWide: outW,
  pixelsHigh: outH,
  bitsPerSample: 8,
  samplesPerPixel: 4,
  hasAlpha: true,
  isPlanar: false,
  colorSpaceName: .deviceRGB,
  bytesPerRow: 0,
  bitsPerPixel: 0
) else {
  fputs("Failed to create bitmap context\n", stderr)
  exit(4)
}

NSGraphicsContext.saveGraphicsState()
let nsCtx = NSGraphicsContext(bitmapImageRep: rep)
NSGraphicsContext.current = nsCtx
let cg = nsCtx!.cgContext

// Draw base screenshot
cg.interpolationQuality = .high
cg.draw(cgImg, in: CGRect(x: 0, y: 0, width: outW, height: outH))

// Switch to top-left origin matching UI coordinate space
cg.translateBy(x: 0, y: CGFloat(outH))
cg.scaleBy(x: 1, y: -1)

let font = NSFont.boldSystemFont(ofSize: 11)
let palette: [NSColor] = [
  NSColor(calibratedRed: 0.06, green: 0.72, blue: 0.51, alpha: 1.0), // emerald (clickable)
  NSColor(calibratedRed: 0.02, green: 0.52, blue: 0.78, alpha: 1.0), // sky (passive)
  NSColor(calibratedRed: 0.96, green: 0.45, blue: 0.09, alpha: 1.0), // orange (focused)
]

for item in payload.items {
  let rx = item.x * scaleX
  let ry = item.y * scaleY
  let rw = max(2.0, item.width * scaleX)
  let rh = max(2.0, item.height * scaleY)
  let rect = CGRect(x: rx, y: ry, width: rw, height: rh)

  let color = (item.focused == true) ? palette[2] : (item.clickable ? palette[0] : palette[1])
  cg.setStrokeColor(color.cgColor)
  cg.setLineWidth(item.clickable ? 2.0 : 1.25)
  cg.stroke(rect)

  // Draw numbered badge pill
  let text = "#\(item.id)" as NSString
  let attrs: [NSAttributedString.Key: Any] = [
    .font: font,
    .foregroundColor: NSColor.white
  ]
  let textSize = text.size(withAttributes: attrs)
  let padX: CGFloat = 4
  let padY: CGFloat = 1
  let badgeW = textSize.width + padX * 2
  let badgeH = textSize.height + padY * 2
  let bx = min(max(0, CGFloat(rx)), CGFloat(outW) - badgeW)
  let by = min(max(0, CGFloat(ry) - badgeH * 0.5), CGFloat(outH) - badgeH)
  let badgeRect = CGRect(x: bx, y: by, width: badgeW, height: badgeH)

  cg.setFillColor(color.withAlphaComponent(0.92).cgColor)
  let path = CGPath(roundedRect: badgeRect, cornerWidth: 3, cornerHeight: 3, transform: nil)
  cg.addPath(path)
  cg.fillPath()

  // Flip text upright inside top-left flipped context
  cg.saveGState()
  cg.translateBy(x: bx + padX, y: by + badgeH - padY)
  cg.scaleBy(x: 1, y: -1)
  text.draw(at: .zero, withAttributes: attrs)
  cg.restoreGState()
}

NSGraphicsContext.restoreGraphicsState()

guard let jpegData = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.82]) else {
  fputs("Failed to encode JPEG\n", stderr)
  exit(5)
}

do {
  try jpegData.write(to: URL(fileURLWithPath: outputPath))
} catch {
  fputs("Failed to write output file: \(error)\n", stderr)
  exit(6)
}
`;

export class SomAnnotator {
  private binaryPath: string | null = null;
  private compileAttempted = false;

  constructor(private readonly dataDir: string) {}

  private async ensureBinary(): Promise<string | null> {
    if (process.platform !== "darwin") {
      return null;
    }
    if (this.binaryPath && fs.existsSync(this.binaryPath)) {
      return this.binaryPath;
    }
    const binDir = ensureDir(path.join(this.dataDir, "bin"));
    const outBin = path.join(binDir, "som-draw-v1");
    if (fs.existsSync(outBin)) {
      this.binaryPath = outBin;
      return outBin;
    }
    if (this.compileAttempted) return null;
    this.compileAttempted = true;

    const swiftc = resolveExecutable("swiftc");
    if (!swiftc) return null;

    const srcFile = path.join(binDir, "som-draw-v1.swift");
    const moduleCacheDir = ensureDir(path.join(binDir, "module-cache"));
    fs.writeFileSync(srcFile, SOM_DRAW_SWIFT, "utf8");
    const res = await execCommand(
      swiftc,
      ["-O", "-module-cache-path", moduleCacheDir, srcFile, "-o", outBin],
      {
        timeoutMs: 45_000,
        env: {
          CLANG_MODULE_CACHE_PATH: moduleCacheDir,
          SWIFT_MODULE_CACHE_PATH: moduleCacheDir,
          TMPDIR: binDir,
        },
      },
    );
    if (res.exitCode === 0 && fs.existsSync(outBin)) {
      this.binaryPath = outBin;
      return outBin;
    }
    return null;
  }

  async annotate(options: {
    inputPngPath: string;
    outputJpgPath: string;
    elements: UiElement[];
    coordWidth?: number;
    coordHeight?: number;
    maxDimension?: number;
  }): Promise<{ success: boolean; outputPath?: string; mimeType?: string; base64?: string }> {
    const bin = await this.ensureBinary();
    if (!bin) return { success: false };

    const jsonPath = `${options.outputJpgPath}.boxes.json`;
    const payload = {
      coordWidth: options.coordWidth ?? 0,
      coordHeight: options.coordHeight ?? 0,
      maxDimension: options.maxDimension ?? 960,
      items: options.elements.map((e) => ({
        id: e.id,
        x: e.bounds.x,
        y: e.bounds.y,
        width: e.bounds.width,
        height: e.bounds.height,
        clickable: e.clickable,
        focused: e.focused ?? false,
      })),
    };

    try {
      ensureDir(path.dirname(options.outputJpgPath));
      fs.writeFileSync(jsonPath, JSON.stringify(payload), "utf8");
      const res = await execCommand(
        bin,
        [options.inputPngPath, options.outputJpgPath, jsonPath],
        { timeoutMs: 12_000 },
      );
      if (res.exitCode !== 0 || !fs.existsSync(options.outputJpgPath)) {
        return { success: false };
      }
      const buf = fs.readFileSync(options.outputJpgPath);
      return {
        success: true,
        outputPath: options.outputJpgPath,
        mimeType: "image/jpeg",
        base64: buf.toString("base64"),
      };
    } finally {
      fs.rmSync(jsonPath, { force: true });
    }
  }
}
