import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { docker, localImages, publishedPort } from "../docker.js";
import { existsSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { isIPv4 } from "node:net";
import {
  startNginz,
  stopNginz,
  cleanupRuntime as cleanupHarnessRuntime,
  runtimeDir,
  TEST_URL,
} from "../harness.js";

const MODULE = "acme";
const DOMAIN = "live-acme.test";
const images = localImages("acme",
  process.env.ACME_TEST_PEBBLE_IMAGE || "ghcr.io/letsencrypt/pebble:latest",
  process.env.ACME_TEST_CHALLENGE_IMAGE || "ghcr.io/letsencrypt/pebble-challtestsrv:latest",
);
const network = process.env.ACME_TEST_NETWORK || "bridge";
function challengeEndpoint() {
  if (!images) return;
  const info = JSON.parse(docker("network", "inspect", network))[0];
  if (info.Driver === "bridge") {
    // A bridge with no running containers can be DOWN and absent from
    // networkInterfaces() even though its gateway is already bindable.
    for (const { Gateway: host } of info.IPAM.Config || []) {
      if (!isIPv4(host)) continue;
      try {
        const probe = Bun.listen({ hostname: host, port: 0, socket: { data() {} } });
        const port = probe.port;
        probe.stop(true);
        return { host, port };
      } catch (error) {
        if (error.code !== "EADDRNOTAVAIL") throw error;
      }
    }
  }
  console.warn(`[acme] skipped: ${network} needs an IPv4 bridge gateway on the test host for HTTP-01`);
}
const endpoint = challengeEndpoint();
let pebble, challenge, storageDir, errorLogPath, variables;

async function waitForService(url, options = {}) {
  const deadline = Date.now() + 15000;
  let last;
  do {
    try {
      const res = await fetch(url, {
        ...options, signal: AbortSignal.timeout(1000), headers: { Connection: "close" },
      });
      const body = await res.text();
      if (!res.ok) throw new Error(`${url} returned ${res.status}: ${body}`);
      return body;
    } catch (error) { last = error; }
    await Bun.sleep(100);
  } while (Date.now() < deadline);
  throw last;
}

async function startServices() {
  const dir = runtimeDir(MODULE);
  storageDir = join(dir, "acme");
  errorLogPath = join(dir, "logs", "error.log");
  // DNS and Pebble share one private network namespace. Only Docker's
  // dynamically published loopback endpoints are visible to the test client.
  challenge = docker("create", "--pull=never", "--network", network,
    "-p", "127.0.0.1::8053/udp", "-p", "127.0.0.1::8055", "-p", "127.0.0.1::14000",
    images[1], "-defaultIPv6", "", "-defaultIPv4", "127.0.0.1");
  docker("start", challenge);
  const management = publishedPort(challenge, "8055/tcp");
  variables = {
    DNS_PORT: publishedPort(challenge, "8053/udp"),
    PEBBLE_PORT: publishedPort(challenge, "14000/tcp"),
    CHALLENGE_ADDRESS: `${endpoint.host}:${endpoint.port}`,
  };
  // Inside the container only the challenge domain should resolve back to
  // the host. nginx resolves Pebble's certificate name to loopback.
  await waitForService(`http://127.0.0.1:${management}/add-a`, {
    method: "POST", body: JSON.stringify({ host: DOMAIN + ".", addresses: [endpoint.host] }),
  });
  const config = JSON.parse(readFileSync(join(import.meta.dir, "pebble-config.json"), "utf8"));
  config.pebble.httpPort = endpoint.port;
  const file = join(dir, "pebble-config.json");
  writeFileSync(file, JSON.stringify(config));
  pebble = docker("create", "--pull=never", "--network", `container:${challenge}`,
    "-e", "PEBBLE_VA_NOSLEEP=1", "-e", "PEBBLE_VA_ALWAYS_VALID=0",
    "-e", "PEBBLE_WFE_NONCEREJECT=0", images[0],
    "-config", "/test/pebble-config.json", "-dnsserver", "127.0.0.1:8053");
  docker("cp", file, `${pebble}:/test/pebble-config.json`);
  docker("cp", `${pebble}:/test/certs/pebble.minica.pem`, join(dir, "pebble.minica.pem"));
  docker("start", pebble);
  // This readiness check precedes the actual nginx certificate tests below.
  const directory = await waitForService(`https://127.0.0.1:${variables.PEBBLE_PORT}/dir`,
    { tls: { rejectUnauthorized: false } });
  expect(JSON.parse(directory).newOrder).toBeDefined();
}

function runResult(command, options = {}) {
  const result = Bun.spawnSync(command, {
    stdout: options.capture === false ? "inherit" : "pipe",
    stderr: options.capture === false ? "inherit" : "pipe",
    cwd: process.cwd(),
    env: process.env,
  });

  return {
    exitCode: result.exitCode,
    stdout: result.stdout ? Buffer.from(result.stdout).toString() : "",
    stderr: result.stderr ? Buffer.from(result.stderr).toString() : "",
  };
}

function triggerAcmeFlow(renew = false) {
  return fetchClose(`${TEST_URL}/.well-known/acme-trigger${renew ? "?renew=1" : ""}`, {
    method: renew ? "POST" : "GET",
    headers: { Connection: "close" },
  }).then(async (res) => {
    const body = await res.text();
    try {
      return JSON.parse(body);
    } catch {
      const nginxLog = existsSync(errorLogPath) ? readFileSync(errorLogPath, "utf8") : "<error log unavailable>";
      throw new Error(`Failed to parse ACME trigger response as JSON. Status=${res.status}. Raw response:\n${body}\nnginx error log:\n${nginxLog}`);
    }
  });
}

async function waitForRunnerReady(timeout = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const res = await fetchClose(`${TEST_URL}/ready`, {
        headers: { Connection: "close" },
      });
      if (res.status === 200 && (await res.text()).includes("ready ok")) {
        return;
      }
    } catch {
      // still starting
    }
    await Bun.sleep(100);
  }
  throw new Error("Timeout waiting for containerized ACME runner");
}

async function triggerUntilIssued({ maxSteps = 48, stepDelayMs = 100 } = {}) {
  const accountKeyPath = join(storageDir, "account.key");
  const certPath = join(storageDir, "certs", DOMAIN, "fullchain.pem");
  const keyPath = join(storageDir, "certs", DOMAIN, "privkey.pem");

  let last;
  for (let i = 0; i < maxSteps; i++) {
    last = await triggerAcmeFlow();
    if (last.status === "complete") {
      return last;
    }
    if (issuedArtifactsReady({ accountKeyPath, certPath, keyPath })) {
      return last;
    }
    await Bun.sleep(stepDelayMs);
    if (issuedArtifactsReady({ accountKeyPath, certPath, keyPath })) {
      return last;
    }
  }
  return last;
}

async function assertTlsRejected(configName) {
  await stopNginz();
  rmSync(storageDir, { recursive: true, force: true });
  const before = readFileSync(errorLogPath, "utf8").length;
  await startNginz(`tests/${MODULE}/${configName}`, MODULE, variables);
  await waitForRunnerReady();

  // First call initializes the durable ACME session; subsequent calls attempt
  // the verified TLS connection. A transport failure may be rendered as JSON
  // or terminate the upstream request, so accept either client manifestation.
  await triggerAcmeFlow();
  for (let i = 0; i < 2; i++) {
    try { await triggerAcmeFlow(); } catch {}
  }
  await Bun.sleep(100);

  const certPath = join(storageDir, "certs", DOMAIN, "fullchain.pem");
  expect(existsSync(certPath)).toBe(false);
  const errorLog = readRunnerLog(errorLogPath).slice(before);
  expect(errorLog).toMatch(/certificate verify|certificate does not match|upstream SSL/i);
}

function readRunnerLog(path) {
  return readFileSync(path, "utf8");
}

function fileContains(path, needle) {
  if (!existsSync(path)) {
    return false;
  }
  return readFileSync(path, "utf8").includes(needle);
}

function issuedArtifactsReady({ accountKeyPath, certPath, keyPath }) {
  return (
    fileContains(accountKeyPath, "-----BEGIN ") &&
    fileContains(certPath, "-----BEGIN CERTIFICATE-----") &&
    fileContains(keyPath, "-----BEGIN ")
  );
}


// Always close the connection: nginx closes after some non-2xx module responses
// and Bun's keep-alive pool can race the FIN into the next test's fetch.
function fetchClose(url, init = {}) {
  const headers = { Connection: "close", ...(init.headers || {}) };
  return fetch(url, { ...init, headers });
}

describe.skipIf(!endpoint)("acme module live Pebble integration", () => {
  beforeAll(async () => {
    await startServices();
    await startNginz(`tests/${MODULE}/nginx.live.conf`, MODULE, variables);
    await waitForRunnerReady();
  }, 60000);

  afterAll(async () => {
    try { await stopNginz(); }
    finally {
      cleanupHarnessRuntime(MODULE);
      try { if (pebble) docker("rm", "-fv", pebble); }
      finally { if (challenge) docker("rm", "-fv", challenge); }
    }
  }, 30000);

  test("trigger-driven flow completes real HTTP-01 validation and stores artifacts", async () => {
    const accountKeyPath = join(storageDir, "account.key");
    const certPath = join(storageDir, "certs", DOMAIN, "fullchain.pem");
    const keyPath = join(storageDir, "certs", DOMAIN, "privkey.pem");

    const final = await triggerUntilIssued({ maxSteps: 48, stepDelayMs: 100 });

    if (!issuedArtifactsReady({ accountKeyPath, certPath, keyPath })) {
      expect(["complete", "started"]).toContain(final.status);
    }
    expect(existsSync(accountKeyPath)).toBe(true);
    expect(existsSync(certPath)).toBe(true);
    expect(existsSync(keyPath)).toBe(true);

    expect(issuedArtifactsReady({ accountKeyPath, certPath, keyPath })).toBe(true);

    const before = readFileSync(certPath, "utf8");
    const account = readFileSync(accountKeyPath, "utf8");
    const key = readFileSync(keyPath, "utf8");
    expect((await triggerAcmeFlow()).status).toBe("complete");
    expect((await triggerAcmeFlow(true)).status).toBe("initialized");
    expect(readFileSync(certPath, "utf8")).toBe(before);
    expect((await triggerAcmeFlow(true)).status).toBe("error");
    // Do not short-circuit on existing artifacts during renewal.
    let renewed;
    for (let i = 0; i < 48; i++) {
      renewed = await triggerAcmeFlow();
      if (renewed.status === "complete" || renewed.status === "error") break;
      await Bun.sleep(120);
    }
    expect(renewed.status).toBe("complete");
    expect(issuedArtifactsReady({ accountKeyPath, certPath, keyPath })).toBe(true);
    expect(readFileSync(certPath, "utf8")).not.toBe(before);
    expect(readFileSync(accountKeyPath, "utf8")).toBe(account);
    expect(readFileSync(keyPath, "utf8")).toBe(key);

    const errorLog = readRunnerLog(errorLogPath);
    expect(errorLog).not.toContain("header already sent");
  }, 60000);

  test("rejects Pebble when its private CA is not explicitly trusted", async () => {
    await assertTlsRejected("nginx.live-untrusted.conf");
  }, 30000);

  test("rejects a trusted certificate when the ACME hostname does not match", async () => {
    await assertTlsRejected("nginx.live-hostname-mismatch.conf");
  }, 30000);

  test("rejects malformed trust material during configuration", async () => {
    // Prior tests leave a live nginz on the shared runtime prefix; -t against
    // the same -p can stall on pid/lock files under load.
    await stopNginz();
    const result = runResult([
      "./zig-out/bin/nginz",
      "-t",
      "-p",
      runtimeDir(MODULE),
      "-c",
      join(process.cwd(), "tests", MODULE, "nginx.live-malformed-trust.conf"),
    ]);
    expect(result.exitCode).not.toBe(0);
    const diagnostic = `${result.stdout}${result.stderr}${existsSync(errorLogPath) ? readFileSync(errorLogPath, "utf8") : ""}`;
    expect(diagnostic).toMatch(/certificate|PEM|SSL/i);
  }, 15000);
});
