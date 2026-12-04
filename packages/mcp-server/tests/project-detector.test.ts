import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectMobileProject } from "../src/core/project-detector.js";

const tmpDirs: string[] = [];

function makeTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mobile-pilot-proj-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("detectMobileProject", () => {
  it("auto-detects iOS xcodeproj and Android Gradle dual-platform workspace", () => {
    const root = makeTempWorkspace();

    // Fake iOS project
    const xcodeproj = path.join(root, "ios", "DemoApp.xcodeproj");
    fs.mkdirSync(path.join(xcodeproj, "xcshareddata", "xcschemes"), { recursive: true });
    fs.writeFileSync(
      path.join(xcodeproj, "project.pbxproj"),
      `
        PRODUCT_BUNDLE_IDENTIFIER = com.example.demoios;
        PRODUCT_BUNDLE_IDENTIFIER = com.example.demoiosTests;
        DEVELOPMENT_TEAM = ABCD123456;
      `,
    );
    fs.writeFileSync(path.join(xcodeproj, "xcshareddata", "xcschemes", "DemoApp.xcscheme"), "<Scheme/>");

    // Fake Android project
    const appDir = path.join(root, "android", "app");
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(root, "android", "settings.gradle.kts"), 'include(":app")');
    fs.writeFileSync(
      path.join(appDir, "build.gradle.kts"),
      `
        plugins { id("com.android.application") }
        android {
          defaultConfig {
            applicationId = "com.example.demoandroid"
          }
        }
      `,
    );

    const detected = detectMobileProject(root);
    expect(detected.configSource).toBe("auto");
    expect(detected.platforms).toEqual(["ios", "android"]);
    expect(detected.ios?.defaultBundleId).toBe("com.example.demoios");
    expect(detected.ios?.defaultScheme).toBe("DemoApp");
    expect(detected.ios?.teamId).toBe("ABCD123456");
    expect(detected.android?.defaultApplicationId).toBe("com.example.demoandroid");
    expect(detected.allowedPackages).toContain("com.example.demoios");
    expect(detected.allowedPackages).toContain("com.example.demoandroid");
  });

  it("respects .mobdev.json overrides", () => {
    const root = makeTempWorkspace();
    fs.writeFileSync(
      path.join(root, ".mobdev.json"),
      JSON.stringify({
        allowedBundleIds: ["com.custom.override"],
      }),
    );

    const detected = detectMobileProject(root);
    expect(detected.configSource).toBe("mobdev.json");
    expect(detected.allowedPackages).toContain("com.custom.override");
  });
});
