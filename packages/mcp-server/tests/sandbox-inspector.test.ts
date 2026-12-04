import { describe, expect, it } from "vitest";
import { parseSharedPrefsXml, validateReadOnlySql } from "../src/services/sandbox-inspector.js";

describe("validateReadOnlySql", () => {
  it("allows safe SELECT, WITH, EXPLAIN, and read-only PRAGMA queries", () => {
    expect(validateReadOnlySql("SELECT * FROM users LIMIT 10;").valid).toBe(true);
    expect(validateReadOnlySql("WITH recent AS (SELECT id FROM logs) SELECT * FROM recent").valid).toBe(true);
    expect(validateReadOnlySql("PRAGMA table_info(users)").valid).toBe(true);
    expect(validateReadOnlySql("EXPLAIN QUERY PLAN SELECT id FROM users").valid).toBe(true);
  });

  it("blocks mutations, DDL, ATTACH, and multi-statement SQL injection attempts", () => {
    expect(validateReadOnlySql("DELETE FROM users").valid).toBe(false);
    expect(validateReadOnlySql("UPDATE users SET name='x'").valid).toBe(false);
    expect(validateReadOnlySql("DROP TABLE users").valid).toBe(false);
    expect(validateReadOnlySql("SELECT 1; DROP TABLE users;").valid).toBe(false);
    expect(validateReadOnlySql("ATTACH DATABASE '/tmp/x.db' AS x").valid).toBe(false);
    expect(validateReadOnlySql("PRAGMA journal_mode=WAL").valid).toBe(false);
  });
});

describe("parseSharedPrefsXml", () => {
  it("parses Android SharedPreferences XML primitives and string sets", () => {
    const xml = `<?xml version='1.0' encoding='utf-8' standalone='yes' ?>
<map>
  <string name="user_token">tok_123</string>
  <boolean name="onboarding_done" value="true" />
  <int name="launch_count" value="7" />
  <set name="recent_tags">
    <string>swift</string>
    <string>kotlin</string>
  </set>
</map>`;
    expect(parseSharedPrefsXml(xml)).toEqual({
      user_token: "tok_123",
      onboarding_done: true,
      launch_count: 7,
      recent_tags: ["swift", "kotlin"],
    });
  });
});
