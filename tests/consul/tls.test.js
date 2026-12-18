import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startNginz, stopNginz, cleanupRuntime, TEST_URL } from "../harness.js";
import { expectInvalidLocation } from "../check-location-config.js";

test("Consul HTTPS verifies private trust, peer name and read deadlines", async () => {
  const dir = mkdtempSync(join(import.meta.dir, "tls-"));
  let endpoint;
  try {
    function openssl(...args) {
      const result = Bun.spawnSync(["openssl", ...args], { cwd: dir });
      if (result.exitCode) throw new Error(result.stderr.toString());
    }
    openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-nodes", "-days", "1", "-subj", "/CN=Test CA", "-keyout", "ca.key", "-out", "ca.pem");
    openssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-nodes", "-subj", "/CN=consul.test", "-keyout", "server.key", "-out", "server.csr");
    writeFileSync(join(dir, "san"), "subjectAltName=DNS:consul.test\n");
    openssl("x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key",
      "-CAcreateserial", "-out", "server.pem", "-days", "1", "-extfile", "san");

    const requests = [];
    endpoint = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      tls: { key: Bun.file(join(dir, "server.key")), cert: Bun.file(join(dir, "server.pem")) },
      async fetch(req) {
        requests.push(req.headers.get("host"));
        if (req.headers.get("x-consul-token") === "slow") await Bun.sleep(500);
        return Response.json({ inventory: [] });
      },
    });
    const catalog = `consul_catalog 127.0.0.1:${endpoint.port}; consul_tls on;`;
    const trust = `consul_trusted_certificate ${dir}/ca.pem;`;
    const identity = "consul_tls_name consul.test;";
    const file = join(dir, "nginx.conf");
    writeFileSync(file, `daemon off;
error_log logs/error.log debug;
pid logs/nginx.pid;
events { worker_connections 128; }
http {
  variables_hash_max_size 2048;
  variables_hash_bucket_size 128;
  server {
    listen 8888;
    location /trusted { ${catalog} ${trust} ${identity} }
    location /untrusted { ${catalog} ${identity} }
    location /mismatch { ${catalog} ${trust} consul_tls_name wrong.test; }
    location /timeout { ${catalog} ${trust} ${identity} consul_read_timeout 75ms; consul_token slow; }
  }
}`);
    await startNginz(file, "consul");
    const get = path => fetch(TEST_URL + path, { headers: { Connection: "close" } });
    const ok = await get("/trusted");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ services: ["inventory"] });
    expect((await get("/untrusted")).status).toBe(502);
    expect((await get("/mismatch")).status).toBe(502);
    expect(requests).toEqual([`consul.test:${endpoint.port}`]);
    expect((await get("/timeout")).status).toBe(504);
    expect((await get("/trusted")).status).toBe(200);
    expectInvalidLocation("consul", `${catalog} consul_trusted_certificate ${dir}/san;`, "certificate");
  } finally {
    await stopNginz();
    cleanupRuntime("consul");
    endpoint?.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 12000);
