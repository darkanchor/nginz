import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:net";
import { ensureBuild } from "../harness.js";

test.skipIf(process.platform !== "linux")("measure worker delay on Netlink timeout under both policies", async () => {
  ensureBuild();
  const dir = mkdtempSync(join(import.meta.dir, "deadline-"));
  const lib = join(dir, "no-replies.so");
  const server = createServer();
  let proc;
  try {
    mkdirSync(join(dir, "logs"));
    const compiled = Bun.spawnSync(["cc", "-shared", "-fPIC", join(import.meta.dir, "no-replies.c"), "-o", lib]);
    if (compiled.exitCode) throw Error(compiled.stderr.toString());
    await new Promise(done => server.listen(0, "127.0.0.1", done));
    const port = server.address().port;
    await new Promise(done => server.close(done));
    const file = join(dir, "nginx.conf");
    writeFileSync(file, `daemon off;
master_process off;
error_log logs/error.log notice;
pid logs/nginx.pid;
events { worker_connections 128; }
http {
  variables_hash_max_size 2048; variables_hash_bucket_size 128;
  server {
    listen 127.0.0.1:${port};
    nftset_table filter; nftset_set test; nftset_family inet;
    nftset_cache_ttl 0;
    add_header X-Result $nftset_result always;
    location /open { nftset on; nftset_fail_open on; echozn "allowed"; }
    location /closed { nftset on; nftset_fail_open off; echozn "closed"; }
    location /ping { return 200 "available"; }
  }
}`);
    proc = Bun.spawn(["./zig-out/bin/nginz", "-p", dir + "/", "-c", file], {
      env: { ...process.env, LD_PRELOAD: lib }, stderr: "inherit",
    });
    const get = path => fetch(`http://127.0.0.1:${port}${path}`, {
      signal: AbortSignal.timeout(1200), headers: { Connection: "close" },
    });
    for (let i = 0; i < 80; ++i) {
      if (await get("/ping").then(r => r.ok, () => false)) break;
      await Bun.sleep(20);
    }
    const measurements = [];
    for (let i = 0; i < 12; i++) {
      const start = performance.now();
      const policy = get(i % 2 ? "/open" : "/closed");
      await Bun.sleep(2);
      const ping = await get("/ping");
      const latency = performance.now() - start;
      const res = await policy;
      expect(res.status).toBe(i % 2 ? 200 : 403);
      if (i % 2) expect(res.headers.get("x-result")).toBe("error");
      expect(await ping.text()).toBe("available");
      measurements.push(Math.round(latency));
    }
    measurements.sort((x,y) => x-y);
    console.info("single worker Netlink timeout with concurrent ping (ms)", measurements);
    expect(measurements[6]).toBeGreaterThanOrEqual(8);
    expect(measurements[6]).toBeLessThan(100);
  } finally {
    if (proc) { proc.kill(); await proc.exited; }
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);
