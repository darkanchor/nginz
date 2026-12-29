import { spawn, spawnSync } from "bun";
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync, openSync, closeSync, unlinkSync } from "fs";
import { dirname, join, resolve } from "path";
import { TEST_PORT_NUM, renderPorts } from "./ports.js";
import { reserveRefusedPort } from "./refused-port.js";
export { MOCK_PORTS, TEST_PORT_NUM, fixturePort } from "./ports.js";

let active;
const NGINZ_BIN = "./zig-out/bin/nginz";
const TEST_PORT = TEST_PORT_NUM;
export const DEFAULT_PERF_OPTIMIZE = "ReleaseSafe";
const BUILD_LOCK_PATH = join(process.cwd(), ".zig-build.lock");

// Executable used to build nginz. Set ZIG to a
// full path when the toolchain on PATH is not the required version, e.g.
//   ZIG=/opt/zig-0.17.0/zig bun test tests/pgrest
const ZIG = process.env.ZIG || "zig";
// Keep in sync with required_zig_version in build.zig.
const REQUIRED_ZIG_SERIES = "0.17.x";
const SUPPORTED_ZIG_VERSION = /^0\.17\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function zigVersion(zig) {
  try {
    const result = spawnSync([zig, "version"], { stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) return null;
    return result.stdout ? Buffer.from(result.stdout).toString().trim() : null;
  } catch {
    return null;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function acquireBuildLock(timeoutMs = 120000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const fd = openSync(BUILD_LOCK_PATH, "wx");
      return fd;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      sleepSync(100);
    }
  }
  throw new Error("timed out waiting for zig build lock");
}

// Build nginz before running tests
// For performance-oriented runs, prefer ZIG_OPTIMIZE=ReleaseSafe.
// ReleaseSafe is the recommended optimized mode for Zig 0.17. The build
// preserves the requested mode for both Zig modules and C libraries.
export function ensureBuild() {
  const version = zigVersion(ZIG);
  if (!version || !SUPPORTED_ZIG_VERSION.test(version)) {
    throw new Error(
      `nginz requires Zig ${REQUIRED_ZIG_SERIES}, but \`${ZIG}\` reports ${version ?? "an unknown version"}.\n` +
        `Point the test harness at the required toolchain, e.g.\n` +
        `  ZIG=/path/to/zig-x86_64-linux-${REQUIRED_ZIG_SERIES}/zig bun test <suite>\n` +
        `or put that directory first on PATH.`,
    );
  }

  const lockFd = acquireBuildLock();
  const optimize = process.env.ZIG_OPTIMIZE;
  const args = [ZIG, "build"];

  try {
    if (optimize) {
      args.push(`-Doptimize=${optimize}`);
      console.log(`Building nginz with -Doptimize=${optimize}...`);
    } else {
      console.log("Building nginz...");
    }

    const result = spawnSync(args, {
      stdout: "inherit",
      stderr: "inherit",
      env: {
        ...process.env,
        ZIG_LOCAL_CACHE_DIR: join(process.cwd(), ".zig-cache"),
        ZIG_GLOBAL_CACHE_DIR: join(process.cwd(), ".zig-cache", "global"),
      },
    });
    if (result.exitCode !== 0) {
      throw new Error("zig build failed");
    }
    console.log("Build successful");
  } finally {
    closeSync(lockFd);
    try {
      unlinkSync(BUILD_LOCK_PATH);
    } catch {}
  }
}

const runtimes = new Map();

// Keep the same prefix through deliberate restarts (e.g. journal recovery).
// Only remove directories created by this process, never another checkout's run.
export function runtimeDir(moduleName) {
  if (!runtimes.has(moduleName)) {
    const parent = join(process.cwd(), "tests", moduleName);
    mkdirSync(parent, { recursive: true });
    const dir = mkdtempSync(join(parent, "runtime-"));
    runtimes.set(moduleName, dir);
    mkdirSync(join(dir, "logs"));
  }
  return runtimes.get(moduleName);
}

export function cleanupRuntime(moduleName) {
  const dir = runtimes.get(moduleName);
  runtimes.delete(moduleName);
  if (dir && !process.env.KEEP_LOGS) rmSync(dir, { recursive: true, force: true });
}

function writeConfig(run, reload = false) {
  // Keep the config beside its source so relative keys, imports and includes
  // still resolve from nginx's configuration prefix. Reread it on SIGHUP.
  let config = readFileSync(run.source, "utf8").replace(
    /^\s*include (capacity-[\w-]+\.conf);/gm,
    (_, file) => readFileSync(join(dirname(run.source), file), "utf8"),
  );
  config = renderPorts(config).replaceAll("@RUNTIME@", () => run.dir);
  if (config.includes("@REFUSED_PORT@")) {
    run.refused ??= reserveRefusedPort();
    config = config.replaceAll("@REFUSED_PORT@", String(run.refused.port));
  }
  for (const [key, value] of Object.entries(run.variables)) {
    config = config.replaceAll(`@${key}@`, () => String(value));
  }
  if (!/(^|[;\n])\s*pid\s+/m.test(config)) config = "pid logs/nginx.pid;\n" + config;
  const fd = openSync(run.file, reload ? "w" : "wx", 0o600);
  run.created = true;
  try { writeFileSync(fd, config); } finally { closeSync(fd); }
}

export async function startNginz(configPath, moduleName, variables = {}) {
  if (active) throw new Error("Previous test nginz is still running");
  const source = resolve(configPath);
  const dir = runtimeDir(moduleName);
  const file = join(dirname(source), `.nginz-${crypto.randomUUID()}.conf`);
  const run = { source, file, dir, variables };
  try {
    writeConfig(run);
    run.proc = spawn([NGINZ_BIN, "-c", file, "-p", dir], {
      detached: true, stdout: "inherit", stderr: "inherit", cwd: process.cwd(), env: process.env,
    });
    active = run;
    await waitForPort(TEST_PORT);
    return dir;
  } catch (error) {
    if (active) await stopNginz();
    else {
      run.refused?.close();
      if (run.created) rmSync(file, { force: true });
    }
    cleanupRuntime(moduleName);
    throw error;
  }
}

export async function stopNginz() {
  if (!active) return;
  const { proc, file, refused } = active;
  active = null;
  try {
    // A reload may leave a worker holding the listener after its master dies.
    // Only target this test's private process group, created via detached.
    const killGroup = () => {
      try { process.kill(-proc.pid, "SIGKILL"); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    };
    proc.kill("SIGTERM");
    const timer = setTimeout(killGroup, 3000);
    try { await proc.exited; } finally { clearTimeout(timer); }
    killGroup();
  } finally {
    refused?.close();
    if (!process.env.KEEP_LOGS) rmSync(file, { force: true });
  }
}

export async function reloadNginz() {
  if (!active) throw new Error("nginz is not running");
  writeConfig(active, true);
  active.proc.kill("SIGHUP");
  // Allow retiring workers to drain in-flight requests.
  await Bun.sleep(200);
  await waitForPort(TEST_PORT);
}

// Wait for a previous Bun mock to release its listener without signalling
// other processes or changing their containers.
export async function ensurePortFree(port, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (true) {
    try {
      const probe = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
      probe.stop(true);
      return;
    } catch (error) {
      if (error.code !== "EADDRINUSE" || Date.now() >= deadline) throw error;
      await Bun.sleep(25);
    }
  }
}

// Wait for port to be available
async function waitForPort(port, timeout = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (active.proc.exitCode !== null || active.proc.signalCode) {
      const log = readFileSync(join(active.dir, "logs/error.log"), "utf8");
      throw new Error(`nginz exited before readiness\n${log.slice(-2000)}`);
    }
    try {
      // nginx writes its PID only after successfully binding the listeners.
      const pid = readFileSync(join(active.dir, "logs/nginx.pid"), "utf8");
      if (Number(pid) !== active.proc.pid) throw new Error("waiting for nginx pid");
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        signal: AbortSignal.timeout(500), redirect: "manual",
        headers: { Connection: "close" },
      });
      await response.body?.cancel();
      return;
    } catch {
      await Bun.sleep(50);
    }
  }
  throw new Error(`Timeout waiting for port ${port}`);
}

// Wait for a TCP port to be listening
export async function waitForTCPPort(port, timeout = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      await Bun.connect({
        hostname: "127.0.0.1",
        port,
        socket: {
          data() {},
          open(socket) {
            socket.end();
          },
          close() {},
          error() {},
        },
      });
      return;
    } catch {
      await Bun.sleep(50);
    }
  }
  throw new Error(`Timeout waiting for TCP port ${port}`);
}

// Some suites reuse a mock between describes. Wait for Bun to release it.
export async function prepareMockPorts(...ports) {
  for (const port of ports) {
    await ensurePortFree(port, 5000);
  }
}

// Ordered teardown for modules that own nginz and Bun mocks.
// Stop nginz first (drops upstream sockets), then mocks, then free ports so
// the next suite's create*Mock can bind immediately.
export async function teardownModule(moduleName, mocks = [], ports = []) {
  await stopNginz();
  for (const mock of mocks) {
    try {
      mock?.stop?.();
    } catch {}
  }
  for (const port of ports) {
    try {
      await ensurePortFree(port, 3000);
    } catch {}
  }
  cleanupRuntime(moduleName);
}

// Bun keep-alive pool can race nginx FIN after non-2xx access/content
// responses ("socket connection was closed unexpectedly"). Always send
// Connection: close and retry a couple of times on reset/refused.
export async function stableFetch(url, init = {}) {
  const headers = { Connection: "close", ...(init.headers || {}) };
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await fetch(url, { ...init, headers });
    } catch (error) {
      lastError = error;
      const msg = String(error?.message || error);
      if (!/closed unexpectedly|ECONNRESET|ECONNREFUSED|socket/i.test(msg)) {
        throw error;
      }
      await Bun.sleep(40 * (attempt + 1));
    }
  }
  throw lastError;
}

// Convenience: stableFetch against the active TEST_URL.
export async function testFetch(path, init = {}) {
  const url = path.startsWith("http") ? path : `${TEST_URL}${path}`;
  return stableFetch(url, init);
}

// Export mock factories
export { createRedisMock, RedisMock } from "./mocks/redis.js";
export { createPostgresMock, PostgresMock } from "./mocks/postgres.js";
export { createConsulMock, ConsulMock } from "./mocks/consul.js";
export { createOIDCMock, OIDCMock } from "./mocks/oidc.js";
export { createACMEMock, ACMEMock } from "./mocks/acme.js";
export {
  createHTTPMock,
  createStaticMock,
  createProxyMock,
  HTTPMock,
  StaticMock,
  ProxyMock,
} from "./mocks/http.js";

// Mock server manager - helps manage multiple mock servers
export class MockManager {
  constructor() {
    this.mocks = new Map();
  }

  add(name, mock) {
    this.mocks.set(name, mock);
    return mock;
  }

  get(name) {
    return this.mocks.get(name);
  }

  async stopAll() {
    for (const [name, mock] of this.mocks) {
      try {
        if (mock.stop) {
          mock.stop();
        }
      } catch (err) {
        console.error(`Error stopping mock ${name}:`, err);
      }
    }
    this.mocks.clear();
  }
}

// Create a new mock manager
export function createMockManager() {
  return new MockManager();
}

export const TEST_URL = `http://127.0.0.1:${TEST_PORT}`;
