import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import type { UiElement } from "@mobile-pilot/shared";
import { buildEnrichedEnv, ensureDir, execCommand, resolveExecutable } from "../core/env.js";

/**
 * Resident zero-dependency macOS CoreGraphics/AppKit Swift helper compiled once into
 * ${dataDir}/bin/som-draw-v2. Runs in persistent NDJSON stdio daemon mode so repeated
 * Set-of-Mark annotations and Workbench frame downscales take ~15-25ms with zero fork/dyld overhead.
 */
const SOM_DRAW_SWIFT = String.raw`
import Foundation
import AppKit
import CoreGraphics
import ImageIO

struct BoxItem: Decodable {
  let id: Int
  let x: Double
  let y: Double
  let width: Double
  let height: Double
  let clickable: Bool
  let focused: Bool?
}

struct Request: Decodable {
  let id: Int
  let inputPath: String
  let outputPath: String?
  let coordWidth: Double
  let coordHeight: Double
  let maxDimension: Double
  let items: [BoxItem]
}

struct Response: Encodable {
  let id: Int
  let ok: Bool
  let base64: String?
  let bytes: Int?
  let error: String?
}

let decoder = JSONDecoder()
let encoder = JSONEncoder()
let font = NSFont.boldSystemFont(ofSize: 11)
let badgeAttrs: [NSAttributedString.Key: Any] = [
  .font: font,
  .foregroundColor: NSColor.white
]
let palette: [NSColor] = [
  NSColor(calibratedRed: 0.06, green: 0.72, blue: 0.51, alpha: 1.0), // emerald (clickable)
  NSColor(calibratedRed: 0.02, green: 0.52, blue: 0.78, alpha: 1.0), // sky (passive)
  NSColor(calibratedRed: 0.96, green: 0.45, blue: 0.09, alpha: 1.0), // orange (focused)
]

func render(_ req: Request) -> Response {
  let inUrl = URL(fileURLWithPath: req.inputPath) as CFURL
  guard let src = CGImageSourceCreateWithURL(inUrl, nil) else {
    return Response(id: req.id, ok: false, base64: nil, bytes: nil, error: "Failed to open input image")
  }

  let maxDim = max(320.0, req.maxDimension)

  // Fast ImageIO hardware thumbnail path when no bounding boxes need drawing
  if req.items.isEmpty {
    let thumbOpts: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: Int(maxDim.rounded())
    ]
    guard let thumb = CGImageSourceCreateThumbnailAtIndex(src, 0, thumbOpts as CFDictionary) else {
      return Response(id: req.id, ok: false, base64: nil, bytes: nil, error: "Failed to create thumbnail")
    }
    let outData = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(outData, "public.jpeg" as CFString, 1, nil) else {
      return Response(id: req.id, ok: false, base64: nil, bytes: nil, error: "Failed to init JPEG encoder")
    }
    let encOpts: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: 0.80]
    CGImageDestinationAddImage(dest, thumb, encOpts as CFDictionary)
    guard CGImageDestinationFinalize(dest) else {
      return Response(id: req.id, ok: false, base64: nil, bytes: nil, error: "Failed to encode JPEG")
    }
    let data = outData as Data
    if let outPath = req.outputPath, !outPath.isEmpty {
      try? data.write(to: URL(fileURLWithPath: outPath))
    }
    return Response(id: req.id, ok: true, base64: data.base64EncodedString(), bytes: data.count, error: nil)
  }

  guard let cgImg = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
    return Response(id: req.id, ok: false, base64: nil, bytes: nil, error: "Failed to decode input image")
  }

  let origW = Double(cgImg.width)
  let origH = Double(cgImg.height)
  let downScale = min(1.0, maxDim / max(origW, origH))
  let outW = max(1, Int((origW * downScale).rounded()))
  let outH = max(1, Int((origH * downScale).rounded()))

  let coordW = req.coordWidth > 0 ? req.coordWidth : origW
  let coordH = req.coordHeight > 0 ? req.coordHeight : origH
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
    return Response(id: req.id, ok: false, base64: nil, bytes: nil, error: "Failed to create bitmap context")
  }

  NSGraphicsContext.saveGraphicsState()
  let nsCtx = NSGraphicsContext(bitmapImageRep: rep)
  NSGraphicsContext.current = nsCtx
  let cg = nsCtx!.cgContext

  cg.interpolationQuality = .medium
  cg.draw(cgImg, in: CGRect(x: 0, y: 0, width: outW, height: outH))

  // Switch to top-left origin matching UI coordinate space
  cg.translateBy(x: 0, y: CGFloat(outH))
  cg.scaleBy(x: 1, y: -1)

  for item in req.items {
    let rx = item.x * scaleX
    let ry = item.y * scaleY
    let rw = max(2.0, item.width * scaleX)
    let rh = max(2.0, item.height * scaleY)
    let rect = CGRect(x: rx, y: ry, width: rw, height: rh)

    let color = (item.focused == true) ? palette[2] : (item.clickable ? palette[0] : palette[1])
    cg.setStrokeColor(color.cgColor)
    cg.setLineWidth(item.clickable ? 2.0 : 1.25)
    cg.stroke(rect)

    let text = "#\(item.id)" as NSString
    let textSize = text.size(withAttributes: badgeAttrs)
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
    text.draw(at: .zero, withAttributes: badgeAttrs)
    cg.restoreGState()
  }

  NSGraphicsContext.restoreGraphicsState()

  guard let jpegData = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.80]) else {
    return Response(id: req.id, ok: false, base64: nil, bytes: nil, error: "Failed to encode JPEG")
  }

  if let outPath = req.outputPath, !outPath.isEmpty {
    do {
      try jpegData.write(to: URL(fileURLWithPath: outPath))
    } catch {
      return Response(id: req.id, ok: false, base64: nil, bytes: nil, error: "Failed to write output: \(error)")
    }
  }

  return Response(
    id: req.id,
    ok: true,
    base64: jpegData.base64EncodedString(),
    bytes: jpegData.count,
    error: nil
  )
}

func emit(_ resp: Response) {
  if let data = try? encoder.encode(resp), let str = String(data: data, encoding: .utf8) {
    print(str)
    fflush(stdout)
  }
}

setbuf(stdout, nil)
while let line = readLine(strippingNewline: true) {
  if line.isEmpty { continue }
  autoreleasepool {
    guard let data = line.data(using: .utf8),
          let req = try? decoder.decode(Request.self, from: data) else {
      emit(Response(id: -1, ok: false, base64: nil, bytes: nil, error: "Invalid request JSON"))
      return
    }
    emit(render(req))
  }
}
`;

interface PendingRender {
  resolve: (value: { ok: boolean; base64?: string; bytes?: number; error?: string }) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class SomAnnotator {
  private binaryPath: string | null = null;
  private compileAttempted = false;
  private compilePromise: Promise<string | null> | null = null;
  private daemonProc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRender>();

  constructor(private readonly dataDir: string) {}

  /**
   * Non-blocking background prewarm so the native CoreGraphics helper is already compiled
   * and resident before the first ui_snapshot or Workbench screen capture arrives.
   */
  prewarm(): void {
    if (process.platform !== "darwin") return;
    void this.ensureBinary()
      .then((bin) => {
        if (bin) this.ensureDaemon(bin);
      })
      .catch(() => {});
  }

  private async ensureBinary(): Promise<string | null> {
    if (process.platform !== "darwin") {
      return null;
    }
    if (this.binaryPath && fs.existsSync(this.binaryPath)) {
      return this.binaryPath;
    }
    const binDir = ensureDir(path.join(this.dataDir, "bin"));
    const outBin = path.join(binDir, "som-draw-v2");
    if (fs.existsSync(outBin)) {
      this.binaryPath = outBin;
      return outBin;
    }
    if (this.compilePromise) {
      return this.compilePromise;
    }
    if (this.compileAttempted) return null;
    this.compileAttempted = true;

    const swiftc = resolveExecutable("swiftc");
    if (!swiftc) return null;

    this.compilePromise = (async () => {
      const srcFile = path.join(binDir, "som-draw-v2.swift");
      const moduleCacheDir = ensureDir(path.join(binDir, "module-cache"));
      fs.writeFileSync(srcFile, SOM_DRAW_SWIFT, "utf8");
      // -Onone compiles ~4x faster than -O while ImageIO/CoreGraphics C frameworks run at native speed
      const res = await execCommand(
        swiftc,
        ["-Onone", "-module-cache-path", moduleCacheDir, srcFile, "-o", outBin],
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
    })().finally(() => {
      this.compilePromise = null;
    });

    return this.compilePromise;
  }

  private ensureDaemon(bin: string): ChildProcessWithoutNullStreams {
    if (this.daemonProc && !this.daemonProc.killed && this.daemonProc.exitCode === null) {
      return this.daemonProc;
    }

    const child = spawn(bin, [], {
      env: buildEnrichedEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.daemonProc = child;

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const resp = JSON.parse(trimmed) as {
          id: number;
          ok: boolean;
          base64?: string;
          bytes?: number;
          error?: string;
        };
        const call = this.pending.get(resp.id);
        if (!call) return;
        clearTimeout(call.timer);
        this.pending.delete(resp.id);
        call.resolve(resp);
      } catch {
        // ignore malformed output lines
      }
    });

    const rejectAll = (reason: string) => {
      for (const [id, call] of this.pending.entries()) {
        clearTimeout(call.timer);
        call.reject(new Error(reason));
        this.pending.delete(id);
      }
      if (this.daemonProc === child) {
        this.daemonProc = null;
      }
    };

    child.on("exit", (code, signal) => rejectAll(`som-draw exited (${code}/${signal})`));
    child.on("error", (err) => rejectAll(err.message));

    return child;
  }

  async annotate(options: {
    inputPngPath: string;
    outputJpgPath?: string;
    elements: UiElement[];
    coordWidth?: number;
    coordHeight?: number;
    maxDimension?: number;
  }): Promise<{ success: boolean; outputPath?: string; mimeType?: string; base64?: string }> {
    const bin = await this.ensureBinary();
    if (!bin) return { success: false };

    if (options.outputJpgPath) {
      ensureDir(path.dirname(options.outputJpgPath));
    }

    const child = this.ensureDaemon(bin);
    const id = this.nextId++;
    const payload = {
      id,
      inputPath: options.inputPngPath,
      outputPath: options.outputJpgPath ?? "",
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
      const resp = await new Promise<{ ok: boolean; base64?: string; bytes?: number; error?: string }>(
        (resolve, reject) => {
          const timer = setTimeout(() => {
            this.pending.delete(id);
            reject(new Error("som-draw render timed out"));
          }, 12_000);
          this.pending.set(id, { resolve, reject, timer });
          child.stdin.write(JSON.stringify(payload) + "\n", (err) => {
            if (err) {
              clearTimeout(timer);
              this.pending.delete(id);
              reject(err);
            }
          });
        },
      );

      if (!resp.ok || !resp.base64) {
        return { success: false };
      }

      return {
        success: true,
        outputPath: options.outputJpgPath,
        mimeType: "image/jpeg",
        base64: resp.base64,
      };
    } catch {
      return { success: false };
    }
  }

  dispose(): void {
    if (this.daemonProc && !this.daemonProc.killed) {
      this.daemonProc.kill("SIGTERM");
    }
    this.daemonProc = null;
    for (const [id, call] of this.pending.entries()) {
      clearTimeout(call.timer);
      call.reject(new Error("SomAnnotator disposed"));
      this.pending.delete(id);
    }
  }
}
