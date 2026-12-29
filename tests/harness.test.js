import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveImage } from "./docker.js";
import { cleanupRuntime, ensurePortFree, runtimeDir, startNginz, stopNginz, TEST_URL } from "./harness.js";
import { reserveRefusedPort } from "./refused-port.js";

test("image discovery can reuse a mirrored fixture image without requiring its original tag", () => {
  const reference = { image: "redis:8.6.2-trixie", fallbackContainer: "redis-nginz-test" };
  const entries = new Map([
    ["container redis-nginz-test {{.Image}}", "sha256:mirror"],
    ["image sha256:mirror {{.Id}}", "sha256:mirror"],
  ]);
  const lookup = (...args) => entries.get(args.join(" ")) ?? null;
  expect(resolveImage(reference, lookup)).toBe("sha256:mirror");
  expect(resolveImage("custom/redis:missing", lookup)).toBeNull();
  entries.delete("image sha256:mirror {{.Id}}");
  expect(resolveImage(reference, lookup)).toBeNull();
  entries.set("image redis:8.6.2-trixie {{.Id}}", "sha256:default");
  expect(resolveImage(reference, lookup)).toBe("sha256:default");
});

test("a refused endpoint cannot be claimed by another listener", async () => {
  const endpoint = reserveRefusedPort();
  const options = { hostname: "127.0.0.1", port: endpoint.port, socket: { data() {} } };
  try {
    expect(() => Bun.listen(options)).toThrow(/listen/);
    await expect(Bun.connect(options)).rejects.toMatchObject({ code: "ECONNREFUSED" });
  } finally {
    endpoint.close();
  }
  Bun.listen(options).stop(true);
});

test("a busy mock port leaves the existing process and service intact", async () => {
  // Console output can contain terminal colors or arrive in multiple chunks.
  const ready = Promise.withResolvers();
  const child = Bun.spawn([process.execPath, "-e", `
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
      fetch() { return new Response("still running"); } });
    process.send(server.port);
  `], {
    ipc(port) { ready.resolve(port); },
    onExit(_, code, signal) {
      ready.reject(new Error(`Mock server exited before reporting its port (${signal ?? code})`));
    },
    timeout: 5000,
  });
  try {
    const port = await ready.promise;
    expect(port).toBeGreaterThan(0);
    await expect(ensurePortFree(port, 50)).rejects.toMatchObject({ code: "EADDRINUSE" });
    const res = await fetch(`http://127.0.0.1:${port}/`, { headers: { Connection: "close" } });
    expect(await res.text()).toBe("still running");
  } finally {
    child.kill();
    await child.exited;
  }
});

test("generated configs and runtime files belong to one run", async () => {
  const module = "hello";
  const dir = runtimeDir(module);
  const config = join(dir, "test.conf");
  const source = `daemon off;
    error_log logs/error.log debug;
    events {}
    http { variables_hash_max_size 2048; variables_hash_bucket_size 128;
      server { listen 8888; location / { return 200 "@RUNTIME@ 127.0.0.1:@BACKEND_PORT@"; } } }`;
  try {
    writeFileSync(config, source);
    // A discovered port may have the same number as a fixture identifier.
    await startNginz(config, module, { BACKEND_PORT: 19001 });
    expect(await (await fetch(TEST_URL, { headers: { Connection: "close" } })).text()).toBe(`${dir} 127.0.0.1:19001`);
    expect(await Bun.file(config).text()).toBe(source);
  } finally {
    await stopNginz();
    cleanupRuntime(module);
  }
  expect(existsSync(dir)).toBe(Boolean(process.env.KEEP_LOGS));
});
