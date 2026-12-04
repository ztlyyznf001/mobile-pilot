import type { BuildDiagnostic } from "@mobile-pilot/shared";

const MAX_DIAGNOSTICS = 60;

function dedupeDiagnostics(items: BuildDiagnostic[]): BuildDiagnostic[] {
  const seen = new Set<string>();
  const out: BuildDiagnostic[] = [];
  for (const item of items) {
    const key = `${item.severity}|${item.category}|${item.file ?? ""}|${item.line ?? ""}|${item.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= MAX_DIAGNOSTICS) break;
  }
  return out;
}

/**
 * Extracts concise, structured diagnostics from raw xcodebuild stdout/stderr so
 * thousands of lines of build chatter never flood the agent context window.
 */
export function parseXcodebuildOutput(raw: string): {
  diagnostics: BuildDiagnostic[];
  errorCount: number;
  warningCount: number;
} {
  const diagnostics: BuildDiagnostic[] = [];
  const lines = raw.split(/\r?\n/);

  const compilerPattern = /^(\/[^:\n]+):(\d+):(\d+):\s*(error|warning|note):\s*(.+)$/;
  const xcodebuildErrorPattern = /^xcodebuild:\s*error:\s*(.+)$/;
  const clangLinkerPattern = /^(?:Undefined symbols for architecture \S+:|ld:\s*.+)$/;
  const codesignPattern =
    /(?:Code Signing Error:|Signing for ".*" requires a development team|No profiles for '.*' were found|Provisioning profile .* doesn't include)/i;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim() ?? "";
    if (!line) continue;

    const comp = line.match(compilerPattern);
    if (comp) {
      const severity = comp[4] as "error" | "warning" | "note";
      if (severity === "note") continue;
      diagnostics.push({
        severity,
        category: "compiler",
        file: comp[1],
        line: Number(comp[2]),
        column: Number(comp[3]),
        message: comp[5]?.trim() ?? line,
      });
      continue;
    }

    if (codesignPattern.test(line)) {
      diagnostics.push({
        severity: "error",
        category: "codesign",
        message: line.replace(/^error:\s*/i, ""),
        hint: "Verify Apple Development Team ID, signing certificate, and device UDID registration.",
      });
      continue;
    }

    const xbErr = line.match(xcodebuildErrorPattern);
    if (xbErr) {
      diagnostics.push({
        severity: "error",
        category: "xcodebuild",
        message: xbErr[1]?.trim() ?? line,
      });
      continue;
    }

    if (clangLinkerPattern.test(line)) {
      const nextSymbol = lines[i + 1]?.trim();
      const detail =
        nextSymbol && !nextSymbol.startsWith("ld:") ? `${line} ${nextSymbol}` : line;
      diagnostics.push({
        severity: "error",
        category: "linker",
        message: detail,
      });
      continue;
    }

    if (/^error:\s+/i.test(line)) {
      diagnostics.push({
        severity: "error",
        category: "xcodebuild",
        message: line.replace(/^error:\s+/i, ""),
      });
    }
  }

  const deduped = dedupeDiagnostics(diagnostics);
  // Keep errors first, then warnings
  deduped.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1));
  return {
    diagnostics: deduped,
    errorCount: deduped.filter((d) => d.severity === "error").length,
    warningCount: deduped.filter((d) => d.severity === "warning").length,
  };
}

/**
 * Extracts concise, structured diagnostics from raw Gradle / Kotlin / Java / AAPT2 output.
 */
export function parseGradleOutput(raw: string): {
  diagnostics: BuildDiagnostic[];
  errorCount: number;
  warningCount: number;
} {
  const diagnostics: BuildDiagnostic[] = [];
  const lines = raw.split(/\r?\n/);

  // Kotlin 1.9/2.x format: e: file:///path/File.kt:42:15 Unresolved reference: foo
  const kotlinFileUri = /^([ew]):\s*file:\/\/([^:\n]+):(\d+):(\d+)\s+(.+)$/;
  // Older Kotlin format: e: /path/File.kt: (42, 15): message
  const kotlinClassic = /^([ew]):\s*(\/[^:\n]+):\s*\((\d+),\s*(\d+)\):\s*(.+)$/;
  // Javac format: /path/File.java:42: error: cannot find symbol
  const javacPattern = /^(\/[^:\n]+\.java):(\d+):\s*(error|warning):\s*(.+)$/;
  // AAPT2 / XML resource format: /path/layout.xml:12: AAPT: error: ...
  const aaptPattern = /^(\/[^:\n]+):(\d+)(?::(\d+))?:\s*AAPT:\s*(error|warning):\s*(.+)$/;

  let inWhatWentWrong = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim() ?? "";
    if (!line) {
      inWhatWentWrong = false;
      continue;
    }

    const k1 = line.match(kotlinFileUri);
    if (k1) {
      diagnostics.push({
        severity: k1[1] === "e" ? "error" : "warning",
        category: "compiler",
        file: k1[2],
        line: Number(k1[3]),
        column: Number(k1[4]),
        message: k1[5]?.trim() ?? line,
      });
      continue;
    }

    const k2 = line.match(kotlinClassic);
    if (k2) {
      diagnostics.push({
        severity: k2[1] === "e" ? "error" : "warning",
        category: "compiler",
        file: k2[2],
        line: Number(k2[3]),
        column: Number(k2[4]),
        message: k2[5]?.trim() ?? line,
      });
      continue;
    }

    const jc = line.match(javacPattern);
    if (jc) {
      diagnostics.push({
        severity: jc[3] as "error" | "warning",
        category: "compiler",
        file: jc[1],
        line: Number(jc[2]),
        message: jc[4]?.trim() ?? line,
      });
      continue;
    }

    const aapt = line.match(aaptPattern);
    if (aapt) {
      diagnostics.push({
        severity: aapt[4] as "error" | "warning",
        category: "resource",
        file: aapt[1],
        line: Number(aapt[2]),
        column: aapt[3] ? Number(aapt[3]) : undefined,
        message: aapt[5]?.trim() ?? line,
      });
      continue;
    }

    if (line.startsWith("* What went wrong:")) {
      inWhatWentWrong = true;
      continue;
    }

    if (inWhatWentWrong && (line.startsWith(">") || line.startsWith("Execution failed for task"))) {
      diagnostics.push({
        severity: "error",
        category: line.includes("Could not resolve") ? "dependency" : "gradle",
        message: line.replace(/^>\s*/, ""),
      });
    }
  }

  const deduped = dedupeDiagnostics(diagnostics);
  deduped.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1));
  return {
    diagnostics: deduped,
    errorCount: deduped.filter((d) => d.severity === "error").length,
    warningCount: deduped.filter((d) => d.severity === "warning").length,
  };
}
