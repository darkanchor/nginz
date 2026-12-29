import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { privateCA } from "../private-ca.js";
import { startNginz, reloadNginz, stopNginz, cleanupRuntime, TEST_URL } from "../harness.js";

const get = path => fetch(TEST_URL + path, { headers: { Connection: "close" } });

async function until(predicate) {
  for (let i = 0; i < 150; i++) {
    const res = await (await get("/health")).json();
    if (predicate(res)) return res;
    await Bun.sleep(20);
  }
  throw new Error("probe did not finish");
}

test("verified service probes reject unknown CAs and IP/DNS mismatches", async () => {
  const dir = mkdtempSync(join(import.meta.dir, "probe-"));
  let hits = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: privateCA(dir),
    fetch() { hits++; return new Response("healthy"); } });
  try {
    for (const [host, trust, ok] of [["localhost", true, true], ["127.0.0.1", true, false], ["localhost", false, false]]) {
      hits = 0;
      await startProbe(dir, `https://${host}:${server.port}/check`, trust ? `health_probe_trusted_certificate ${dir}/ca.pem;` : "");
      const result = await until(x => x.probe_total_successes + x.probe_total_failures > 0);
      expect(result.probe_healthy).toBe(ok);
      expect(result.probe_last_status).toBe(ok ? 200 : 0);
      expect(hits > 0).toBe(ok);
      await stopNginz();
    }
  } finally {
    await stopNginz();
    cleanupRuntime("healthcheck");
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 16000);

test("service probes drop and restore private CA trust across graceful reloads", async () => {
  const dir = mkdtempSync(join(import.meta.dir, "probe-"));
  let server;
  try {
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: privateCA(dir),
      fetch() { return new Response("healthy"); } });
    const url = `https://localhost:${server.port}/check`;
    const trust = `health_probe_trusted_certificate ${dir}/ca.pem;`;
    await startProbe(dir, url, trust);
    const trusted = await until(x => x.probe_total_successes > 0);

    writeProbeConfig(dir, "");
    await reloadNginz();
    const rejected = await until(x => x.probe_total_failures > trusted.probe_total_failures);
    expect(rejected.probe_last_status).toBe(0);
    expect(rejected.probe_healthy).toBe(false);

    writeProbeConfig(dir, trust);
    await reloadNginz();
    const restored = await until(x => x.probe_total_successes > rejected.probe_total_successes);
    expect(restored.probe_last_status).toBe(200);
    expect(restored.probe_healthy).toBe(true);
  } finally {
    await stopNginz();
    cleanupRuntime("healthcheck");
    server?.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 16000);

test("a stalled DNS lookup or HTTP read leaves the only worker available and consumes one deadline", async () => {
  const dir = mkdtempSync(join(import.meta.dir, "probe-"));
  let queries = 0, hits = 0;
  const dns = await Bun.udpSocket({ hostname: "127.0.0.1", port: 0, socket: {
    data() { queries++; },
  } });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
    async fetch() { hits++; await Bun.sleep(2500); return new Response("late"); } });
  try {
    for (const host of ["slow.invalid", "127.0.0.1"]) {
      await startProbe(dir, `http://${host}:${server.port}/check`, "resolver 127.0.0.1:@DNS_PORT@ ipv6=off;", { DNS_PORT: dns.port });
      for (let i = 0; i < 120 && !(host === "slow.invalid" ? queries : hits); i++) await Bun.sleep(10);
      expect(host === "slow.invalid" ? queries : hits).toBeGreaterThan(0);
      const start = Date.now();
      expect(await (await get("/other")).text()).toBe("available");
      const pending = await (await get("/health")).json();
      expect(pending.probe_total_failures).toBe(0);
      expect(Date.now() - start).toBeLessThan(500);
      const failed = await until(x => x.probe_total_failures > 0);
      expect(failed.probe_last_status).toBe(0);
      expect(Date.now() - start).toBeLessThan(1800);
      await stopNginz();
    }
  } finally {
    await stopNginz();
    cleanupRuntime("healthcheck");
    server.stop(true);
    dns.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 14000);

async function startProbe(dir, url, settings, variables = {}) {
  await startNginz(writeProbeConfig(dir, settings), "healthcheck", { PROBE_URL: url, ...variables });
}

function writeProbeConfig(dir, settings) {
  const file = join(dir, "nginx.conf");
  writeFileSync(file, `daemon off;
worker_processes 1;
error_log logs/error.log debug;
pid logs/nginx.pid;
events { worker_connections 128; }
http {
  variables_hash_max_size 2048;
  variables_hash_bucket_size 128;
  ${settings}
  server {
    listen 8888;
    location /health {
      health_status;
      health_probe @PROBE_URL@;
      health_probe_interval 2s;
      health_probe_timeout 1000ms;
      health_probe_fails 1;
    }
    location /other { return 200 "available"; }
  }
}`);
  return file;
}
