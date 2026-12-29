import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { privateCA } from "../private-ca.js";
import { OIDCMock } from "../mocks/oidc.js";
import { startNginz, stopNginz, cleanupRuntime, TEST_URL } from "../harness.js";

async function waitFor(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await Bun.sleep(10);
  }
  throw new Error("provider never received the expected requests");
}

const get = (path, signal, cookie) => fetch(TEST_URL + path, {
  redirect: "manual", signal, headers: { Connection: "close", ...(cookie && { Cookie: cookie }) },
});

test("one worker coalesces metadata, cancels abandoned reads, and never shares authorization codes", async () => {
  const dir = mkdtempSync(join(import.meta.dir, "provider-"));
  const provider = new OIDCMock(0);
  let discovery = 0, keys = 0, tokens = 0, abandoned = 0;
  const discoveryGate = Promise.withResolvers();
  const keysGate = Promise.withResolvers();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: privateCA(dir),
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/token") tokens++;
      if (path === "/.well-known/jwks.json") {
        keys++;
        if (keys === 2) await keysGate.promise;
      }
      if (path === "/.well-known/openid-configuration") {
        discovery++;
        await discoveryGate.promise;
      }
      if (path === "/cancel" || path === "/timeout") {
        if (path === "/cancel") abandoned++;
        await Bun.sleep(2200);
        return new Response("late");
      }
      return provider.handleRequest(req);
    },
  });
  provider.issuer = `https://localhost:${server.port}`;
  const trust = `oidc_trusted_certificate ${dir}/ca.pem;`;
  function location(path, endpoint, settings = trust) {
    return `location ${path} {
      oidc on;
      oidc_discovery ${endpoint};
      oidc_client_id test-client;
      oidc_client_secret test-secret;
      oidc_cookie_secret 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef;
      oidc_redirect_uri http://127.0.0.1:8888/callback;
      ${settings}
      echozn "valid";
    }`;
  }
  const issuer = "https://localhost:@ISSUER_PORT@";
  const metadata = issuer + "/.well-known/openid-configuration";
  const file = join(dir, "nginx.conf");
  writeFileSync(file, `daemon off;
worker_processes 1;
error_log logs/error.log debug;
pid logs/nginx.pid;
events { worker_connections 256; }
http {
  variables_hash_max_size 2048;
  variables_hash_bucket_size 128;
  oidc_metadata_timeout 1500ms;
  server {
    listen 8888;
    location = / { return 200 "ready"; }
    location /ping { return 200 "pong"; }
    ${location("/untrusted", metadata, "")}
    ${location("/mismatch", metadata.replace("localhost", "127.0.0.1"))}
    ${location("/cancel", issuer + "/cancel")}
    ${location("/timeout", issuer + "/timeout", trust + " oidc_metadata_timeout 100ms;")}
    ${location("/", metadata)}
  }
}`);
  async function flow(kid) {
    const redirect = await get("/protected");
    expect(redirect.status).toBe(302);
    if (kid) provider.setNextTokenOverrides({ kid });
    const auth = provider.handleAuthorize(new URL(redirect.headers.get("location")));
    const callback = new URL(auth.headers.get("location"));
    const cookie = redirect.headers.get("set-cookie").split(";")[0];
    return get(callback.pathname + callback.search, undefined, cookie);
  }
  try {
    await startNginz(file, "oidc", { ISSUER_PORT: server.port });
    expect((await get("/untrusted")).status).toBe(500);
    expect((await get("/mismatch")).status).toBe(500);
    expect(discovery).toBe(0);
    const start = Date.now();
    expect((await get("/timeout")).status).toBe(500);
    expect(Date.now() - start).toBeLessThan(900);
    for (let i = 1; i <= 2; i++) {
      const controller = new AbortController();
      const req = get("/cancel", controller.signal).catch(e => e.name);
      await waitFor(() => abandoned === i);
      controller.abort();
      expect(await req).toBe("AbortError");
      await Bun.sleep(60);
    }

    const controller = new AbortController();
    const first = get("/protected", controller.signal).catch(e => e.name);
    await waitFor(() => discovery === 1);
    const rest = Array.from({ length: 6 }, () => get("/protected"));
    await Bun.sleep(60);
    controller.abort();
    expect(await first).toBe("AbortError");
    expect(await (await get("/ping", AbortSignal.timeout(500))).text()).toBe("pong");
    discoveryGate.resolve();
    for (const res of await Promise.all(rest)) expect(res.status).toBe(302);
    expect(discovery).toBe(1);
    expect((await flow()).status).toBe(302);
    expect(keys).toBe(1);

    const batch = Array.from({ length: 8 }, () => flow("unknown"));
    await waitFor(() => keys === 2 && tokens === 9);
    expect(await (await get("/ping", AbortSignal.timeout(500))).text()).toBe("pong");
    await Bun.sleep(70);
    keysGate.resolve();
    for (const res of await Promise.all(batch)) {
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("Failed to validate id_token");
    }
    expect(keys).toBe(2);
    expect(tokens).toBe(9);
    provider.keyId = "rotated";
    expect((await flow()).status).toBe(302);
    expect(keys).toBe(3);
    expect(tokens).toBe(10);
  } finally {
    discoveryGate.resolve();
    keysGate.resolve();
    await stopNginz();
    cleanupRuntime("oidc");
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);
