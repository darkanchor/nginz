import { test, expect } from "bun:test";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { startNginz, stopNginz, cleanupRuntime, TEST_URL } from "../harness.js";

// Check the three body policies in one worker, including repeated fragment
// expansion, wide objects and a response exactly at its buffer limit.
test("bounded inspection under mixed GraphQL, schema and extraction load", async () => {
  const tmp = mkdtempSync(join(import.meta.dir, "bounds-"));
  const file = join(tmp, "nginx.conf");
  const response = JSON.stringify({ data: { value: "legacy" }, extra: "x".repeat(3000) });
  const backend = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      return new Response(response + (new URL(req.url).pathname === "/over" ? " " : ""),
        { headers: { "Content-Type": "application/json" } });
    },
  });
  writeFileSync(file, `daemon off;
worker_processes 1;
error_log logs/error.log notice;
pid logs/nginx.pid;
events { worker_connections 256; }
http {
  variables_hash_max_size 2048;
  variables_hash_bucket_size 128;
  access_log off;
  server {
    listen 8888;
    add_header X-Worker $pid always;
    location /graphql {
      graphql on;
      graphql_max_fields 4;
      graphql_body_max_size 4096;
      echozn ok;
    }
    location /schema {
      jsonschema '{"type":"object","properties":{"id":{"type":"integer"}}}';
      jsonschema_body_max_size 4096;
      echozn ok;
    }
    location / {
      transform_response $.data.value;
      transform_response_max_size ${response.length};
      proxy_pass http://127.0.0.1:@BACKEND_PORT@;
    }
  }
}`);
  const query = "query Small { ...F ...F } fragment F on T { a b } query Heavy { ...G0 } " +
    Array.from({length: 16}, (_, i) => `fragment G${i} on T { ...G${i+1} ...G${i+1} }`).join(" ") +
    " fragment G16 on T { a }";
  const wide = Object.fromEntries(Array.from({length: 320}, (_, i) => ["k" + i, i]));
  const sized = (value, size) => {
    const json = JSON.stringify(value);
    expect(json.length).toBeLessThanOrEqual(size);
    return json.padEnd(size);
  };
  const cases = [
    ["/graphql", sized({ query, operationName: "Small" }, 4096), 200, /^ok$/],
    ["/graphql", sized({ query, operationName: "Heavy" }, 4096), 400, /field count/],
    ["/graphql", sized({ query, operationName: "Small" }, 4097), 413],
    ["/schema", sized({ ...wide, id: 1 }, 4096), 200, /^ok$/],
    ["/schema", sized({ ...wide, id: 1.5 }, 4096), 400],
    ["/schema", sized(wide, 4097), 413],
    ["/exact", undefined, 200, /^"legacy"$/],
    ["/over", undefined, 502, /^$/],
  ];
  const workers = new Set();
  async function batch() {
    await Promise.all(cases.map(async ([path, body, status, pattern]) => {
      const res = await fetch(TEST_URL + path, { body, method: body ? "POST" : "GET",
        headers: { "Content-Type": "application/json", Connection: "close" } });
      const text = await res.text();
      expect(res.status, path + " " + text.slice(0, 120)).toBe(status);
      if (pattern) expect(text).toMatch(pattern);
      const pid = res.headers.get("x-worker");
      if (pid) workers.add(pid);
    }));
  }
  function sample() {
    const [pid] = workers;
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8").split(" ");
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    return { ticks: Number(stat[13]) + Number(stat[14]), peak: Number(status.match(/VmHWM:\s+(\d+)/)[1]) };
  }
  try {
    const runtime = await startNginz(file, "graphql", { BACKEND_PORT: backend.port });
    // The hard 100,000-field guard applies to every definition, even if
    // the selected operation is below the configured four-field limit.
    const over = query.replace("G16 on T { a }", "G16 on T { a b }");
    const result = await fetch(TEST_URL + "/graphql", { method: "POST",
      body: JSON.stringify({ query: over, operationName: "Small" }),
      headers: { Connection: "close", "Content-Type": "application/json" } });
    expect(result.status).toBe(400);
    expect(await result.text()).toContain("inspection limit");
    for (let n = 0; n < 6; n++) await batch();
    expect(workers.size).toBe(1);
    const before = process.platform === "linux" && sample();
    for (let n = 0; n < 96; n++) await batch();
    expect(workers.size).toBe(1);
    if (before) {
      const after = sample();
      const hz = Number(Bun.spawnSync(["getconf", "CLK_TCK"]).stdout.toString());
      const seconds = (after.ticks - before.ticks) / hz;
      const growth = after.peak - before.peak;
      console.info("768 mixed requests, worker CPU seconds", seconds, "peak growth KiB", growth);
      expect(seconds).toBeLessThan(8);
      expect(growth).toBeLessThan(32 * 1024);
    }
    expect(readFileSync(join(runtime, "logs/error.log"), "utf8")).not.toContain("exited on signal");
  } finally {
    backend.stop(true);
    await stopNginz();
    cleanupRuntime("graphql");
    rmSync(tmp, { recursive: true, force: true });
  }
}, 20000);
