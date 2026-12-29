import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startNginz, stopNginz, reloadNginz, cleanupRuntime, TEST_URL } from "../harness.js";
import { expectInvalidLocation } from "../check-location-config.js";

test("policy counters match access logs, preserve cohorts on reload and distinguish saturation", async () => {
  const tmp = mkdtempSync(join(import.meta.dir, "outcomes-"));
  const file = join(tmp, "nginx.conf");
  const probe = Promise.withResolvers();
  const release = Promise.withResolvers();
  let calls = 0;
  const backend = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch() {
      if (++calls === 1) return new Response("failed", { status: 500 });
      probe.resolve();
      await release.promise;
      return new Response("recovered");
    },
  });
  const configure = directive => writeFileSync(file, `daemon off;
worker_processes 2;
error_log logs/error.log notice;
pid logs/nginx.pid;
events { worker_connections 256; }
http {
  variables_hash_max_size 2048;
  variables_hash_bucket_size 128;
  ${directive}
  log_format decisions '$pid $uri $status $ngz_canary $ngz_circuit_admission';
  access_log logs/access.log decisions;
  server {
    listen 8888 reuseport;
    add_header X-Worker $pid always;
    location /metrics { prometheus_metrics; access_log off; }
    location /cohort {
      canary_key $http_x_account;
      canary_percentage 50;
      echozn "$ngz_canary$ngz_canary";
    }
    location /quota { ratelimit_key $arg_id; ratelimit_rate 1; ratelimit_window 24h; echozn ok; }
    location /skip { set $bypass 1; ratelimit_skip $bypass; ratelimit_rate 1; echozn ok; }
    location /probe {
      circuit_breaker_threshold 1;
      circuit_breaker_timeout 500;
      proxy_pass http://127.0.0.1:@BACKEND_PORT@;
    }
    ${Array.from({ length: 64 }, (_, i) => `location = /b${i} { circuit_breaker_threshold 2; echozn ok; }`).join("\n")}
  }
}`);
  const get = async (path, status = 200, key = "") => {
    const res = await fetch(TEST_URL + path, { headers: { Connection: "close", "X-Account": key } });
    const text = await res.text();
    expect(res.status).toBe(status);
    return { text, pid: res.headers.get("x-worker") };
  };
  const family = "nginx_http_policy_decisions_total";
  const scrape = async () => (await get("/metrics")).text;
  async function reload(directive) {
    const old = new Set();
    for (let i = 0; i < 60 && old.size < 2; ++i) old.add((await get("/metrics")).pid);
    expect(old.size).toBe(2);
    configure(directive);
    await reloadNginz();
    const current = new Set();
    for (let i = 0; i < 80 && current.size < 2; ++i) {
      const pid = (await get("/metrics")).pid;
      if (!old.has(pid)) current.add(pid);
    }
    expect(current.size).toBe(2);
  }
  const cohorts = async () => {
    const values = [];
    for (let i = 0; i < 48; i++) {
      const { text } = await get("/cohort", 200, "private-" + i);
      expect(text).toMatch(/^(00|11)$/);
      values.push(text);
    }
    expect(new Set(values).size).toBe(2);
    return values;
  };
  try {
    configure("");
    const runtime = await startNginz(file, "prometheus", { BACKEND_PORT: backend.port });
    expect(await scrape()).not.toContain(family);
    await reload("prometheus_outcomes on;");
    const before = await cohorts();
    await get("/probe", 500);
    await get("/probe", 503);
    await Bun.sleep(600);
    const pending = get("/probe");
    await probe.promise;
    await get("/probe", 503);
    release.resolve();
    await pending;
    expect(calls).toBe(2);
    for (let i = 0; i < 64; i++) await get("/b" + i, i < 63 ? 200 : 503);
    await get("/skip");
    for (let i = 0; i < 1024; i += 32) {
      await Promise.all(Array.from({ length: 32 }, (_, n) => get("/quota?id=" + (i + n))));
    }
    await get("/quota?id=0", 429);
    await get("/quota?id=1024", 429);
    await reload("prometheus_outcomes on;");
    expect(await cohorts()).toEqual(before);
    const metrics = await scrape();
    expect(metrics).not.toContain("private-");
    const lines = metrics.split("\n").filter(line => line.startsWith(family + "{"));
    expect(lines).toHaveLength(11);
    const log = readFileSync(join(runtime, "logs/access.log"), "utf8").trim().split("\n").map(row => row.split(" "));
    expect(new Set(log.filter(row => row[1] === "/quota").map(row => row[0])).size).toBe(2);
    const count = (uri, status, decision) => log.filter(([,path, code, canary, admission]) =>
      path.startsWith(uri) && code === String(status) && (!decision || decision === canary || decision === admission)).length;
    function check(module, outcome, expected) {
      expect(expected).toBeGreaterThan(0);
      expect(lines).toContain(`${family}{module="${module}",outcome="${outcome}"} ${expected}`);
    }
    check("canary", "stable", count("/cohort", 200, "0"));
    check("canary", "selected", count("/cohort", 200, "1"));
    check("breaker", "allowed", count("/b", 200) + count("/probe", 500));
    check("breaker", "probe", count("/probe", 200));
    check("breaker", "busy", count("/probe", 503, "half_open_busy"));
    check("breaker", "open", count("/probe", 503, "open"));
    check("breaker", "capacity", count("/b", 503, "capacity"));
    check("ratelimit", "allowed", count("/quota", 200));
    check("ratelimit", "skipped", count("/skip", 200));
    expect(count("/quota", 429)).toBe(2);
    check("ratelimit", "rejected", 1);
    check("ratelimit", "capacity", 1);
    await reload("prometheus_outcomes off;");
    expect(await scrape()).not.toContain(family);
    // A full store used to turn a missing optional pointer into a worker
    // panic at the access handler. Also check this with metrics disabled.
    const workers = new Set();
    for (let i = 0; i < 30; i++) {
      workers.add((await get("/b63", 503)).pid);
      await get("/b0");
    }
    expect(workers.size).toBe(2);
    expect(readFileSync(join(runtime, "logs/error.log"), "utf8")).not.toContain("exited on signal");
  } finally {
    release.resolve();
    backend.stop(true);
    await stopNginz();
    cleanupRuntime("prometheus");
    rmSync(tmp, { recursive: true, force: true });
  }
}, 20000);

test("policy export is restricted to http scope", () => {
  expectInvalidLocation("prometheus", "prometheus_outcomes on;", "not allowed here");
});
