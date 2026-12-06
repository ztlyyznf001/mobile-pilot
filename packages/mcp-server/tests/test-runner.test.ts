import { describe, expect, it } from "vitest";
import { parseJunitXml, parseXcodeTestOutput } from "../src/services/test-runner.js";

describe("parseXcodeTestOutput", () => {
  it("extracts XCTest pass/fail/skip counts and file:line assertion details", () => {
    const raw = `
Test Suite 'DemoAppTests' started at 2026-12-05 00:30:00.000
Test Case '-[DemoAppTests testProfileCreation]' passed (0.014 seconds).
/workspace/DemoApp/Tests/DemoAppTests.swift:48: error: -[DemoAppTests testRatingCalculation] : XCTAssertEqual failed: ("88") is not equal to ("94")
Test Case '-[DemoAppTests testRatingCalculation]' failed (0.032 seconds).
Test Case '-[DemoAppTests testLegacyMigration]' skipped (0.001 seconds).
`;
    const parsed = parseXcodeTestOutput(raw);
    expect(parsed.totalCount).toBe(3);
    expect(parsed.passedCount).toBe(1);
    expect(parsed.failedCount).toBe(1);
    expect(parsed.skippedCount).toBe(1);
    expect(parsed.failures[0]).toMatchObject({
      suite: "DemoAppTests",
      name: "testRatingCalculation",
      file: "/workspace/DemoApp/Tests/DemoAppTests.swift",
      line: 48,
    });
    expect(parsed.failures[0]?.message).toContain("XCTAssertEqual failed");
  });
});

describe("parseJunitXml", () => {
  it("parses Gradle JUnit XML reports with failures and skipped tests", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="com.demo.AuthViewModelTest" tests="3" skipped="1" failures="1" errors="0" time="0.215">
  <testcase name="loginSuccess" classname="com.demo.AuthViewModelTest" time="0.050"/>
  <testcase name="tokenRefresh" classname="com.demo.AuthViewModelTest" time="0.120">
    <failure message="Expected 200 but was 401">java.lang.AssertionError: Expected 200 but was 401
    at com.demo.AuthViewModelTest.tokenRefresh(AuthViewModelTest.kt:73)
    </failure>
  </testcase>
  <testcase name="biometricFallback" classname="com.demo.AuthViewModelTest" time="0.001">
    <skipped/>
  </testcase>
</testsuite>`;

    const parsed = parseJunitXml(xml);
    expect(parsed.totalCount).toBe(3);
    expect(parsed.passedCount).toBe(1);
    expect(parsed.failedCount).toBe(1);
    expect(parsed.skippedCount).toBe(1);
    expect(parsed.failures[0]).toMatchObject({
      suite: "com.demo.AuthViewModelTest",
      name: "tokenRefresh",
      file: "AuthViewModelTest.kt",
      line: 73,
      message: "Expected 200 but was 401",
    });
  });
});
