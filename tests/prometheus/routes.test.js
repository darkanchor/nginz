import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startNginz, stopNginz, reloadNginz, cleanupRuntime, TEST_URL } from "../harness.js";
import { expectInvalidLocation } from "../check-location-config.js";

test("route series retain exact names through reordered and renamed locations", async () => {
  const tmp = mkdtempSync(join(import.meta.dir, "routes-"));
  const file = join(tmp, "nginx.conf");
  function configure(first, second) {
    writeFileSync(file, `daemon off;
worker_processes 2;
error_log logs/error.log debug;
pid logs/nginx.pid;
events { worker_connections 128; }
http {
  variables_hash_max_size 2048;
  variables_hash_bucket_size 128;
  server {
    listen 8888 reuseport;
    add_header X-Worker $pid always;
    location /a { prometheus_route ${first}; return 200 ok; }
    location /b { prometheus_route ${second}; return 503 busy; }
    location /metrics { prometheus_route ${first}; prometheus_metrics; }
  }
}`);
  }
  const get = (path) => fetch(TEST_URL + path, { headers: { Connection: "close" } });
  const scrape = async () => (await get("/metrics")).text();
  function verify(body, route, total, successes) {
    const lines = body.split("\n").filter(line => line.includes(`route="${route}"`));
    const sample = (key) => Number(lines.find(line => line.includes(key))?.split(" ").pop());
    expect(sample('status="2xx"')).toBe(successes);
    expect(sample('status="5xx"')).toBe(total - successes);
    expect(sample("seconds_count")).toBe(total);
    expect(sample('le="+Inf"')).toBe(total);
    const counts = lines.filter(l => l.includes("_bucket")).map(l => Number(l.split(" ").pop()));
    expect(counts.length).toBe(12);
    expect(counts).toEqual([...counts].sort((a, b) => a - b));
  }
  try {
    configure("read", "write");
    await startNginz(file, "prometheus");
    const before = await scrape();
    for (const path of ["/a", "/b"]) {
      const workers = new Set();
      for (let i = 0; i < 30; i++) {
        const res = await get(path + "?secret=private");
        workers.add(res.headers.get("x-worker"));
        await res.text();
      }
      expect(workers.size).toBe(2);
    }
    const after = await scrape();
    const total = text => Number(text.match(/^nginx_http_requests_total (\d+)/m)[1]);
    expect(total(after) - total(before)).toBe(60);
    expect(after).not.toContain("private");
    verify(after, "read", 30, 30);
    verify(after, "write", 30, 0);
    expect(await scrape()).toBe(after);
    configure("write", "fresh");
    await reloadNginz();
    await (await get("/a")).text();
    const reloaded = await scrape();
    expect(reloaded).not.toContain('route="read"');
    verify(reloaded, "write", 31, 1);
    verify(reloaded, "fresh", 0, 0);
  } finally {
    await stopNginz();
    cleanupRuntime("prometheus");
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("route labels reject request variables and duplicate directives", () => {
  expectInvalidLocation("prometheus", "prometheus_route $uri;", "literal route label");
  expectInvalidLocation("prometheus", "prometheus_route a; prometheus_route b;", "duplicate");
});
