import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { buildEnrichedEnv, ensureDir, execCommand, resolveExecutable } from "../core/env.js";

/**
 * Zero-dependency macOS Apple Silicon / Intel VideoToolbox hardware H.264 Annex-B -> MJPEG
 * streaming decoder compiled once with `-O` into ${dataDir}/bin/h264-to-mjpeg-v4.
 *
 * Reads raw Annex-B H.264 from stdin (scrcpy-server raw_stream or adb screenrecord)
 * and emits raw JPEG frames (FF D8 .. FF D9) to stdout at 30-60 FPS (~1-2ms/frame on Apple Silicon).
 */
const H264_TO_MJPEG_SWIFT = String.raw`
import Foundation
import CoreMedia
import CoreVideo
import VideoToolbox
import CoreGraphics
import ImageIO

let jpegQuality: Double = {
  if CommandLine.arguments.count >= 2, let q = Double(CommandLine.arguments[1]) {
    return min(max(q, 0.2), 0.92)
  }
  return 0.55
}()

let minFrameIntervalNs: UInt64 = {
  if CommandLine.arguments.count >= 3, let fps = Double(CommandLine.arguments[2]), fps > 0 {
    return UInt64(1_000_000_000.0 / fps)
  }
  return 33_000_000 // ~30 fps cap
}()

final class H264Decoder {
  private var sps: [UInt8]?
  private var pps: [UInt8]?
  private var formatDesc: CMVideoFormatDescription?
  private var session: VTDecompressionSession?
  private var lastEmitNs: UInt64 = 0
  private let outFd = STDOUT_FILENO

  private func recreateSession() {
    guard let sps = sps, let pps = pps else { return }
    if let old = session {
      VTDecompressionSessionInvalidate(old)
      session = nil
    }
    formatDesc = nil

    var desc: CMVideoFormatDescription?
    let status = sps.withUnsafeBufferPointer { spsPtr in
      pps.withUnsafeBufferPointer { ppsPtr in
        guard let spsBase = spsPtr.baseAddress, let ppsBase = ppsPtr.baseAddress else {
          return OSStatus(-1)
        }
        let pointers: [UnsafePointer<UInt8>] = [spsBase, ppsBase]
        let sizes: [Int] = [sps.count, pps.count]
        return CMVideoFormatDescriptionCreateFromH264ParameterSets(
          allocator: kCFAllocatorDefault,
          parameterSetCount: 2,
          parameterSetPointers: pointers,
          parameterSetSizes: sizes,
          nalUnitHeaderLength: 4,
          formatDescriptionOut: &desc
        )
      }
    }

    guard status == noErr, let validDesc = desc else { return }
    formatDesc = validDesc

    let attrs: [CFString: Any] = [
      kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA,
    ]
    var callback = VTDecompressionOutputCallbackRecord(
      decompressionOutputCallback: { refCon, _, status, _, imageBuffer, _, _ in
        guard status == noErr, let pixelBuf = imageBuffer, let refCon = refCon else { return }
        let decoder = Unmanaged<H264Decoder>.fromOpaque(refCon).takeUnretainedValue()
        decoder.emitPixelBuffer(pixelBuf)
      },
      decompressionOutputRefCon: Unmanaged.passUnretained(self).toOpaque()
    )

    var newSession: VTDecompressionSession?
    let sessStatus = VTDecompressionSessionCreate(
      allocator: kCFAllocatorDefault,
      formatDescription: validDesc,
      decoderSpecification: nil,
      imageBufferAttributes: attrs as CFDictionary,
      outputCallback: &callback,
      decompressionSessionOut: &newSession
    )
    if sessStatus == noErr, let s = newSession {
      VTSessionSetProperty(s, key: kVTDecompressionPropertyKey_RealTime, value: kCFBooleanTrue)
      session = s
    }
  }

  private func emitPixelBuffer(_ pixelBuf: CVImageBuffer) {
    let now = DispatchTime.now().uptimeNanoseconds
    if now &- lastEmitNs < minFrameIntervalNs {
      return
    }
    lastEmitNs = now

    autoreleasepool {
      var cgImgOut: CGImage?
      guard VTCreateCGImageFromCVPixelBuffer(pixelBuf, options: nil, imageOut: &cgImgOut) == noErr,
            let cgImg = cgImgOut else {
        return
      }
      let outData = NSMutableData()
      guard let dest = CGImageDestinationCreateWithData(outData, "public.jpeg" as CFString, 1, nil) else {
        return
      }
      let opts: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: jpegQuality]
      CGImageDestinationAddImage(dest, cgImg, opts as CFDictionary)
      guard CGImageDestinationFinalize(dest) else { return }

      let total = outData.length
      if total <= 0 { return }
      let rawPtr = outData.bytes
      var written = 0
      while written < total {
        let n = Darwin.write(outFd, rawPtr.advanced(by: written), total - written)
        if n <= 0 { break }
        written += n
      }
    }
  }

  func processNal(_ nal: [UInt8]) {
    guard !nal.isEmpty else { return }
    let nalType = nal[0] & 0x1F

    if nalType == 7 {
      if sps != nal {
        sps = nal
        recreateSession()
      }
      return
    }
    if nalType == 8 {
      if pps != nal {
        pps = nal
        recreateSession()
      }
      return
    }
    // Only decode video slice NALs (1 = non-IDR slice, 5 = IDR keyframe)
    guard nalType == 1 || nalType == 5 else { return }
    if session == nil {
      recreateSession()
    }
    guard let session = session, let formatDesc = formatDesc else { return }

    // Wrap NAL in 4-byte big-endian AVCC length prefix
    var lengthBE = UInt32(nal.count).bigEndian
    var avcc = Data(capacity: 4 + nal.count)
    withUnsafeBytes(of: &lengthBE) { avcc.append(contentsOf: $0) }
    avcc.append(contentsOf: nal)

    var blockBuf: CMBlockBuffer?
    let totalLen = avcc.count
    guard CMBlockBufferCreateWithMemoryBlock(
      allocator: kCFAllocatorDefault,
      memoryBlock: nil,
      blockLength: totalLen,
      blockAllocator: kCFAllocatorDefault,
      customBlockSource: nil,
      offsetToData: 0,
      dataLength: totalLen,
      flags: 0,
      blockBufferOut: &blockBuf
    ) == kCMBlockBufferNoErr, let validBlock = blockBuf else {
      return
    }

    let replaceStatus = avcc.withUnsafeBytes { rawBuf in
      CMBlockBufferReplaceDataBytes(
        with: rawBuf.baseAddress!,
        blockBuffer: validBlock,
        offsetIntoDestination: 0,
        dataLength: totalLen
      )
    }
    guard replaceStatus == kCMBlockBufferNoErr else { return }

    var sampleBuf: CMSampleBuffer?
    var sampleSize = totalLen
    guard CMSampleBufferCreateReady(
      allocator: kCFAllocatorDefault,
      dataBuffer: validBlock,
      formatDescription: formatDesc,
      sampleCount: 1,
      sampleTimingEntryCount: 0,
      sampleTimingArray: nil,
      sampleSizeEntryCount: 1,
      sampleSizeArray: &sampleSize,
      sampleBufferOut: &sampleBuf
    ) == noErr, let validSample = sampleBuf else {
      return
    }

    var flagsOut = VTDecodeInfoFlags()
    VTDecompressionSessionDecodeFrame(
      session,
      sampleBuffer: validSample,
      flags: [],
      frameRefcon: nil,
      infoFlagsOut: &flagsOut
    )
  }
}

signal(SIGPIPE, SIG_IGN)
let decoder = H264Decoder()
var buffer = [UInt8]()
buffer.reserveCapacity(262_144)
var readChunk = [UInt8](repeating: 0, count: 65_536)

func findStartCode(_ data: [UInt8], from start: Int) -> (pos: Int, len: Int)? {
  let count = data.count
  if count < start + 3 { return nil }
  return data.withUnsafeBufferPointer { ptr in
    guard let base = ptr.baseAddress else { return nil }
    var i = start
    let limit = count - 2
    while i < limit {
      if base[i] == 0 && base[i + 1] == 0 {
        if base[i + 2] == 1 {
          return (i, 3)
        }
        if i + 3 < count && base[i + 2] == 0 && base[i + 3] == 1 {
          return (i, 4)
        }
      }
      i += 1
    }
    return nil
  }
}

while true {
  var pfd = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
  let ready = Darwin.poll(&pfd, 1, 25)
  if ready == 0 {
    // 25ms idle on stdin: flush complete trailing NAL so static/final frames land immediately
    if let first = findStartCode(buffer, from: 0) {
      let nalStart = first.pos + first.len
      if nalStart < buffer.count {
        decoder.processNal(Array(buffer[nalStart..<buffer.count]))
      }
      buffer.removeAll(keepingCapacity: true)
    }
    continue
  }
  if ready < 0 {
    if errno == EINTR { continue }
    break
  }

  let n = Darwin.read(STDIN_FILENO, &readChunk, readChunk.count)
  if n <= 0 { break }
  buffer.append(contentsOf: readChunk[0..<n])

  var searchStart = 0
  guard let first = findStartCode(buffer, from: 0) else {
    if buffer.count > 4 {
      buffer.removeFirst(buffer.count - 4)
    }
    continue
  }

  var curNalStart = first.pos + first.len
  while let next = findStartCode(buffer, from: curNalStart) {
    if next.pos > curNalStart {
      decoder.processNal(Array(buffer[curNalStart..<next.pos]))
    }
    curNalStart = next.pos + next.len
    searchStart = next.pos
  }

  if searchStart > 0 {
    buffer.removeFirst(searchStart)
  }
}

if let first = findStartCode(buffer, from: 0) {
  let nalStart = first.pos + first.len
  if nalStart < buffer.count {
    decoder.processNal(Array(buffer[nalStart..<buffer.count]))
  }
}
`;

export interface H264DecoderSpawn {
  proc: ChildProcessWithoutNullStreams;
  backend: "adb-h264-vt" | "adb-h264-ffmpeg";
}

export class H264StreamDecoder {
  private binaryPath: string | null = null;
  private compileAttempted = false;
  private compilePromise: Promise<string | null> | null = null;

  constructor(private readonly dataDir: string) {}

  prewarm(): void {
    if (process.platform !== "darwin") return;
    void this.ensureBinary().catch(() => {});
  }

  async ensureBinary(): Promise<string | null> {
    if (process.platform !== "darwin") return null;
    if (this.binaryPath && fs.existsSync(this.binaryPath)) {
      return this.binaryPath;
    }
    const binDir = ensureDir(path.join(this.dataDir, "bin"));
    const outBin = path.join(binDir, "h264-to-mjpeg-v4");
    if (fs.existsSync(outBin)) {
      this.binaryPath = outBin;
      return outBin;
    }
    if (this.compilePromise) return this.compilePromise;
    if (this.compileAttempted) return null;
    this.compileAttempted = true;

    const swiftc = resolveExecutable("swiftc");
    if (!swiftc) return null;

    this.compilePromise = (async () => {
      const srcFile = path.join(binDir, "h264-to-mjpeg-v4.swift");
      const moduleCacheDir = ensureDir(path.join(binDir, "module-cache"));
      fs.writeFileSync(srcFile, H264_TO_MJPEG_SWIFT, "utf8");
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
    })().finally(() => {
      this.compilePromise = null;
    });

    return this.compilePromise;
  }

  /**
   * Spawns the fastest available Annex-B H.264 -> raw MJPEG stdout decoder:
   * - macOS: built-in zero-dep Apple VideoToolbox hardware decoder
   * - Linux/Windows (or macOS fallback): ffmpeg low-delay MJPEG pipeline
   */
  async spawnDecoder(options: {
    jpegQuality?: number;
    maxFps?: number;
  } = {}): Promise<H264DecoderSpawn | null> {
    const quality = options.jpegQuality ?? 0.55;
    const maxFps = options.maxFps ?? 60;
    const env = buildEnrichedEnv();

    const vtBin = await this.ensureBinary();
    if (vtBin) {
      const proc = spawn(vtBin, [String(quality), String(maxFps)], {
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      return { proc, backend: "adb-h264-vt" };
    }

    const ffmpeg = resolveExecutable("ffmpeg", env);
    if (ffmpeg) {
      const qscale = String(Math.min(Math.max(Math.round((1 - quality) * 14 + 2), 2), 16));
      const proc = spawn(
        ffmpeg,
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-fflags",
          "nobuffer",
          "-flags",
          "low_delay",
          "-f",
          "h264",
          "-i",
          "pipe:0",
          "-vf",
          `fps=${maxFps}`,
          "-f",
          "image2pipe",
          "-vcodec",
          "mjpeg",
          "-q:v",
          qscale,
          "pipe:1",
        ],
        { env, stdio: ["pipe", "pipe", "pipe"] },
      );
      return { proc, backend: "adb-h264-ffmpeg" };
    }

    return null;
  }
}
