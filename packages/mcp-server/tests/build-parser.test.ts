import { describe, expect, it } from "vitest";
import { parseGradleOutput, parseXcodebuildOutput } from "../src/services/build-parser.js";

describe("parseXcodebuildOutput", () => {
  it("extracts Swift compiler errors, warnings, codesign and linker issues", () => {
    const raw = `
Build settings from command line:
    DEVELOPMENT_TEAM = ABC1234567

/Users/dev/App/HomeViewController.swift:42:15: error: cannot find 'unknownVar' in scope
/Users/dev/App/HomeViewController.swift:50:9: warning: variable 'x' was never used
/Users/dev/App/HomeViewController.swift:42:15: note: did you mean 'knownVar'?
error: Signing for "MyApp" requires a development team. Select a development team in the Signing & Capabilities editor.
Undefined symbols for architecture arm64:
  "_OBJC_CLASS_$_MissingHelper", referenced from:
ld: symbol(s) not found for architecture arm64
** BUILD FAILED **
`;
    const parsed = parseXcodebuildOutput(raw);
    expect(parsed.errorCount).toBe(4);
    expect(parsed.warningCount).toBe(1);
    expect(parsed.diagnostics[0]).toMatchObject({
      severity: "error",
      category: "compiler",
      file: "/Users/dev/App/HomeViewController.swift",
      line: 42,
      column: 15,
    });
    expect(parsed.diagnostics.some((d) => d.category === "codesign")).toBe(true);
    expect(parsed.diagnostics.some((d) => d.category === "linker")).toBe(true);
  });
});

describe("parseGradleOutput", () => {
  it("extracts Kotlin 2.x, javac, AAPT2 and Gradle failure diagnostics", () => {
    const raw = `
> Task :app:compileDebugKotlin FAILED
e: file:///Users/dev/android/app/src/main/java/com/demo/MainActivity.kt:28:12 Unresolved reference 'missingFn'.
w: file:///Users/dev/android/app/src/main/java/com/demo/MainActivity.kt:10:5 Unused import
/Users/dev/android/app/src/main/res/layout/activity_main.xml:14: AAPT: error: resource color/nope not found.

FAILURE: Build failed with an exception.

* What went wrong:
Execution failed for task ':app:compileDebugKotlin'.
> Compilation error. See log for more details
`;
    const parsed = parseGradleOutput(raw);
    expect(parsed.errorCount).toBe(4);
    expect(parsed.warningCount).toBe(1);
    expect(parsed.diagnostics[0]).toMatchObject({
      severity: "error",
      category: "compiler",
      file: "/Users/dev/android/app/src/main/java/com/demo/MainActivity.kt",
      line: 28,
      column: 12,
    });
    expect(parsed.diagnostics.some((d) => d.category === "resource")).toBe(true);
    expect(parsed.diagnostics.some((d) => d.category === "gradle")).toBe(true);
  });
});
