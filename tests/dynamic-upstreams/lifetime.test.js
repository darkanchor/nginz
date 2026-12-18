import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startNginz, stopNginz, reloadNginz, cleanupRuntime, TEST_URL } from "../harness.js";

const get = (path, options = {}) => fetch(TEST_URL + path, {
  ...options, headers: { Connection: "close", ...options.headers },
});
const state = async () => (await get("/members")).json();
const mutate = (method, body) => get("/members", {
  method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});
const put = async (...addresses) => {
  const result = await mutate("PUT", { peers: addresses.map(address => ({ address })) });
  expect(result.status).toBe(200);
  return result.json();
};
async function waitFor(predicate) {
  let snapshot;
  for (let i = 0; i < 160; i++) {
    snapshot = await state();
    if (predicate(snapshot)) return snapshot;
    await Bun.sleep(20);
  }
  throw new Error("generation did not settle " + JSON.stringify(snapshot));
}

test("two workers retain retry pins across PATCH, drain, disconnect and reload", async () => {
  const dir = mkdtempSync(join(import.meta.dir, "lifetime-"));
  const gate = Promise.withResolvers();
  const attempts = [];
  const servers = ["first", "retry", "new"].map(name => Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      attempts.push(name + path);
      if (name === "first" && path !== "/proxy/live") {
        await gate.promise;
        return new Response("retry", { status: 503 });
      }
      return new Response(name);
    },
  }));
  const [a,b,c] = servers.map(s => "127.0.0.1:" + s.port);
  const file = join(dir, "nginx.conf");
  writeFileSync(file, `daemon off;
worker_processes 2;
error_log logs/error.log notice;
pid logs/nginx.pid;
events { worker_connections 512; }
http {
  variables_hash_max_size 2048;
  variables_hash_bucket_size 128;
  upstream managed {
    upstream_balancer_sticky_cookie route;
    upstream_balancer_fallback next;
    dynamic_upstreams_managed;
    server ${a};
  }
  server {
    listen 8888 reuseport;
    add_header X-Worker $pid always;
    location /members { dynamic_upstreams_api; dynamic_upstreams_target managed; }
    location /proxy {
      proxy_next_upstream error timeout http_503;
      proxy_next_upstream_tries 2;
      proxy_pass http://managed;
    }
    location / { return 200 ready; }
  }
}`);
  const proxy = (key, peer, signal) => get("/proxy/" + key, {
    headers: peer ? { Cookie: "route=peer:" + peer } : {}, signal,
  });
  try {
    const runtime = await startNginz(file, "dynamic-upstreams");
    await put(a, b);
    const controller = new AbortController();
    const live = proxy("retry", a);
    const abort = proxy("abort", a, controller.signal).catch(e => e.name);
    await waitFor(s => s.active_pins === 2 && attempts.length === 2);
    expect((await mutate("PATCH", { drain: a })).status).toBe(200);
    for (const key of [a, null, null]) expect(await (await proxy("live", key)).text()).toBe("retry");
    const replace = await mutate("PATCH", { replace: [{ current: a, address: c }] });
    expect(replace.status).toBe(200);
    expect((await state()).retired_pins).toBe(2);
    controller.abort();
    expect(await abort).toBe("AbortError");
    await waitFor(s => s.retired_pins === 1);
    const workers = new Set();
    const locks = [];
    for (let n = 0; n < 24; n++) {
      const [reads, drain, change, write] = await Promise.all([
        Promise.all(Array.from({ length: 12 }, () => proxy("live", c))),
        mutate("PATCH", { [n % 2 ? "drain" : "undrain"]: b }),
        mutate("PATCH", { replace: [{ current: c, address: c, weight: n % 2 + 2 }] }),
        put(c, b),
      ]);
      expect(drain.status).toBe(200);
      expect([200, 409]).toContain(change.status);
      expect(write.peer_count).toBe(2);
      for (const res of reads) {
        workers.add(res.headers.get("x-worker"));
        expect(await res.text()).toBe("new");
      }
      const s = await state();
      expect(s.retired_pins).toBe(1);
      expect(s.last_activation_lock_ns).toBeGreaterThan(0);
      locks.push(s.last_activation_lock_ns);
    }
    expect(workers.size).toBe(2);
    await put(c);
    expect((await mutate("PATCH", { drain: c })).status).toBe(200);
    expect((await proxy("live", null)).status).toBe(502);
    expect((await mutate("PATCH", { undrain: c })).status).toBe(200);
    await reloadNginz();
    const next = await proxy("live", c);
    expect(workers.has(next.headers.get("x-worker"))).toBe(false);
    expect(await next.text()).toBe("new");
    expect((await state()).retired_pins).toBe(1);
    gate.resolve();
    expect(await (await live).text()).toBe("retry");
    expect(attempts.filter(x => x.endsWith("/retry"))).toEqual(["first/proxy/retry", "retry/proxy/retry"]);
    expect(attempts.filter(x => x.endsWith("/abort"))).toEqual(["first/proxy/abort"]);
    await waitFor(s => !s.active_pins && !s.retired_pins && !s.retired_generations);
    const full = Array.from({ length: 256 }, (_, i) => "127.0.0.1:" + (20000 + i));
    const capacity = [];
    for (let i = 0; i < 8; i++) {
      await put(...full);
      const s = await state();
      expect(s.peers).toHaveLength(256);
      expect(s.retired_generations).toBe(0);
      capacity.push(s.last_activation_lock_ns);
    }
    console.info("activation lock ns (2 peers, 256 peers)", locks.sort((x,y) => x-y), capacity.sort((x,y) => x-y));
    await put(c);
    expect(await (await proxy("live", null)).text()).toBe("new");
    expect(readFileSync(runtime + "/logs/error.log", "utf8")).not.toContain("exited on signal");
  } finally {
    gate.resolve();
    await stopNginz();
    cleanupRuntime("dynamic-upstreams");
    for (const server of servers) server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);
