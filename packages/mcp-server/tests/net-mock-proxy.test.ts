import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { NetMockProxyService } from "../src/services/net-mock-proxy.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("NetMockProxyService", () => {
  it("supports rule management, times=1 fail-then-retry, upstream passthrough, delay, and net_assert", async () => {
    // Tiny real local upstream server
    const upstream = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: req.url, source: "upstream" }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upPort = (upstream.address() as AddressInfo).port;
    cleanups.push(() => new Promise((resolve) => upstream.close(() => resolve())));

    const proxy = new NetMockProxyService();
    const status = await proxy.start({ upstreamBaseUrl: `http://127.0.0.1:${upPort}` });
    cleanups.push(async () => {
      await proxy.stop();
    });

    expect(status.running).toBe(true);
    expect(status.baseUrl).toBeTruthy();

    // 1. Add times=1 500 error rule for /api/orders to simulate fail-once retry
    proxy.addRule({
      id: "fail-once",
      method: "POST",
      urlPattern: "/api/orders",
      status: 500,
      body: JSON.stringify({ error: "temporary outage" }),
      times: 1,
    });

    const firstRes = await fetch(`${status.baseUrl}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sku: "pro_monthly" }),
    });
    expect(firstRes.status).toBe(500);
    expect(firstRes.headers.get("x-mobile-pilot-mocked")).toBe("fail-once");

    // 2. Retry hits real upstream cleanly because times=1 was exhausted!
    const retryRes = await fetch(`${status.baseUrl}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sku: "pro_monthly" }),
    });
    expect(retryRes.status).toBe(200);
    const retryBody = (await retryRes.json()) as { source: string };
    expect(retryBody.source).toBe("upstream");

    // 3. Delay rule
    proxy.addRule({
      id: "slow-profile",
      urlPattern: "/api/profile",
      status: 200,
      delayMs: 100,
      body: JSON.stringify({ name: "Leo" }),
    });
    const t0 = Date.now();
    const slowRes = await fetch(`${status.baseUrl}/api/profile`);
    expect(slowRes.status).toBe(200);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(80);

    // 4. Assert recorded traffic via net_assert
    const assertOk = await proxy.assertTraffic({
      urlPattern: "/api/orders",
      method: "POST",
      expectedStatus: 200,
      bodyContains: "pro_monthly",
      minCount: 1,
      timeoutMs: 500,
    });
    expect(assertOk.passed).toBe(true);
    expect(assertOk.matchedCount).toBe(1);

    const assertFail = await proxy.assertTraffic({
      urlPattern: "/api/never-called",
      minCount: 1,
      timeoutMs: 250,
    });
    expect(assertFail.passed).toBe(false);
    expect(assertFail.matchedCount).toBe(0);
  });
});
