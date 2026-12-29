import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { privateCA } from "../private-ca.js";
import { fixturePort, startNginz, reloadNginz, stopNginz, cleanupRuntime, TEST_URL } from "../harness.js";

const get = path => fetch(TEST_URL + path, { headers: { Connection: "close" } });
async function until(predicate) {
  let snapshot;
  for (let i = 0; i < 160; i++) {
    snapshot = await (await get("/members")).json();
    if (predicate(snapshot)) return snapshot;
    await Bun.sleep(20);
  }
  throw new Error("Consul refresh did not settle " + JSON.stringify(snapshot));
}

test("two workers share one verified Consul poll through reload and preserve membership until a valid empty catalog", async () => {
  const dir = mkdtempSync(join(import.meta.dir, "agent-"));
  const config = join(dir, "nginx.conf");
  const gate = Promise.withResolvers();
  let mode = "good", hits = 0;
  const requests = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", tls: privateCA(dir, "consul.test"),
    async fetch(req) {
      requests.push(req.headers.get("x-consul-token"));
      if (mode === "hold") { hits++; await gate.promise; }
      if (mode === "timeout") await Bun.sleep(1800);
      if (mode === "invalid") return new Response('{"not":"an array"}');
      if (mode === "bad row") return Response.json([{ Service: {} }]);
      if (mode === "trailing") return new Response("[] invalid");
      if (mode === "empty") return Response.json([]);
      return Response.json([{ Service: { Address: "127.0.0.1", Port: fixturePort(19002) } }]);
    },
  });
  const write = (name = "consul.test", trust = true) => writeFileSync(config, `daemon off;
worker_processes 2;
error_log logs/error.log notice;
pid logs/nginx.pid;
events { worker_connections 256; }
http {
  variables_hash_max_size 2048;
  variables_hash_bucket_size 128;
  upstream service { server 127.0.0.1:19003; dynamic_upstreams_managed; }
  server {
    listen 8888 reuseport;
    add_header X-Worker $pid always;
    location /members {
      dynamic_upstreams_api;
      dynamic_upstreams_target service;
      dynamic_upstreams_source consul;
      dynamic_upstreams_consul_address 127.0.0.1:@CONSUL_PORT@;
      dynamic_upstreams_consul_tls on;
      dynamic_upstreams_consul_tls_name ${name};
      ${trust ? "dynamic_upstreams_consul_trusted_certificate " + dir + "/ca.pem;" : ""}
      dynamic_upstreams_consul_service api;
      dynamic_upstreams_consul_token test-token;
      dynamic_upstreams_refresh 100;
    }
    location /proxy { proxy_pass http://service; }
    location / { return 200 ready; }
  }
}`);
  try {
    write();
    const runtime = await startNginz(config, "dynamic-upstreams", { CONSUL_PORT: server.port });
    const good = await until(s => s.generation === 1);
    expect(good.peers[0].address).toBe(`127.0.0.1:${fixturePort(19002)}`);
    mode = "hold";
    const owner = (await until(s => hits === 1 && s.refresh_owner > 0)).refresh_owner;
    await reloadNginz();
    await Bun.sleep(100);
    expect(hits).toBe(1);
    mode = "good";
    gate.resolve();
    await until(s => s.last_success_at_msec > good.last_success_at_msec);
    mode = "timeout";
    await until(s => s.refresh_owner > 0 && s.refresh_owner !== owner);
    const failed = await until(s => s.last_error_code === 5002);
    expect(failed.generation).toBe(1);
    for (mode of ["invalid", "bad row", "trailing"]) {
      const saved = await until(s => s.last_error_code === 4001);
      expect(saved.peers).toEqual(good.peers);
      expect(saved.generation).toBe(1);
      mode = "good";
      await until(s => !s.last_error_code);
    }
    for (const [name, trust] of [["wrong.test", true], ["consul.test", false]]) {
      write(name, trust);
      await reloadNginz();
      // The preceding bad configuration can leave the same error code
      // behind. Require a fresh failed poll after each reload.
      const reloadedAt = Date.now();
      const saved = await until(s => s.last_error_code === 5002 && s.last_error_at_msec > reloadedAt);
      expect(saved.generation).toBe(1);
      expect(saved.peers).toEqual(good.peers);
      const n = requests.length;
      await Bun.sleep(250);
      expect(requests.length).toBe(n);
    }
    // Recover trust first. During graceful reload a retiring worker with
    // the previous trust store can still report a failed attempt, even
    // after a new worker has published an updated catalog.
    write();
    mode = "good";
    await reloadNginz();
    const reloadedAt = Date.now();
    const recovered = await until(s => !s.last_error_code && s.last_success_at_msec > reloadedAt);
    expect(recovered.generation).toBe(1);
    expect(recovered.peers).toEqual(good.peers);
    mode = "empty";
    const empty = await until(s => s.generation === 2 && s.peer_count === 0);
    expect(empty.last_error_code).toBe(0);
    const repeated = await until(s => s.last_success_at_msec > empty.last_success_at_msec);
    expect(repeated.last_error_code).toBe(0);
    expect(repeated.generation).toBe(2);
    expect(repeated.peer_count).toBe(0);
    expect((await get("/proxy")).status).toBe(502);
    expect(requests.every(t => t === "test-token")).toBe(true);
    expect(readFileSync(runtime + "/logs/error.log", "utf8")).not.toContain("exited on signal");
  } finally {
    gate.resolve();
    await stopNginz();
    cleanupRuntime("dynamic-upstreams");
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 18000);
