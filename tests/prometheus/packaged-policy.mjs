// Run after packaging. A monolithic zig build cannot exercise cross-object linkage.
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dockerCommand } from "../docker.js";

const images = process.argv.slice(2);
if (!images.length) throw Error("Usage: bun tests/prometheus/packaged-policy.mjs <local-image> ...");

function docker(...args) {
  const result = Bun.spawnSync([...dockerCommand(), ...args], { timeout: 60000 });
  if (result.exitCode !== 0) throw Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

const tmp = mkdtempSync(join(import.meta.dir, "packaged-"));
const conf = join(tmp, "nginx.conf");
writeFileSync(conf, `daemon off;
error_log stderr notice;
worker_processes 2;
events { worker_connections 128; }
http {
  variables_hash_max_size 2048;
  variables_hash_bucket_size 128;
  access_log off;
  prometheus_outcomes on;
  server {
    listen 8082 reuseport;
    location /ready { return 200 ok; }
    location /decision {
      ratelimit_rate 1;
      ratelimit_window 24h;
      ratelimit_key $arg_id;
      canary_percentage 100;
      circuit_breaker_threshold 2;
      echozn "$ngz_canary$ngz_canary";
    }
    location /metrics { prometheus_metrics; }
  }
}`);

async function verify(image) {
  const id = docker("run", "--pull=never", "-d", "--entrypoint", "nginx",
    "-p", "127.0.0.1::8082", "-v", conf + ":/etc/nginx/nginx.conf:ro", image);
  try {
    const url = "http://" + docker("port", id, "8082/tcp").split("\n")[0];
    const get = path => fetch(url + path, { headers: { Connection: "close" }, signal: AbortSignal.timeout(3000) });
    let ready = false;
    for (let n = 0; n < 100; n++) {
      if (await get("/ready").then(res => res.text(), () => "") === "ok") {
        ready = true;
        break;
      }
      await Bun.sleep(100);
    }
    assert(ready, image + " did not start");
    for (let i = 0; i < 7; i++) assert.equal(await (await get("/decision?id=" + i)).text(), "11");
    const text = await (await get("/metrics")).text();
    for (const [mod, outcome] of [["canary", "selected"], ["breaker", "allowed"], ["ratelimit", "allowed"]]) {
      const prefix = `nginx_http_policy_decisions_total{module="${mod}",outcome="${outcome}"} `;
      assert.equal(text.split("\n").find(l => l.startsWith(prefix)), prefix + "7", image + " " + mod);
    }
    console.log(image, "all three packaged policy modules counted seven decisions");
  } finally {
    docker("rm", "-f", id);
  }
}

try {
  for (const image of images) await verify(image);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
