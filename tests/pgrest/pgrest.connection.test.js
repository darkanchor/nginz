import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { fixturePort, cleanupRuntime, startNginz, stopNginz, TEST_URL } from "../harness.js";
import { createPostgresMock } from "./mock.js";

const MODULE = "pgrest";

let resetPgMock;
let dnsErrorMock;

async function runConnectionCase(configPath, variables) {
  try {
    await startNginz(resolve(import.meta.dir, configPath), MODULE, variables);
    return await fetchClose(`${TEST_URL}/api/users`);
  } finally {
    await stopNginz();
    cleanupRuntime(MODULE);
  }
}

// Always close the connection: nginx closes after some non-2xx module responses
// and Bun's keep-alive pool can race the FIN into the next test's fetch.
function fetchClose(url, init = {}) {
  const headers = { Connection: "close", ...(init.headers || {}) };
  return fetch(url, { ...init, headers });
}

describe("pgrest connection error handling", () => {
  beforeAll(() => {
    resetPgMock = createPostgresMock(fixturePort(15434));
    resetPgMock.setQueryHandler(/^SELECT \* FROM users$/, () => ({ close: true }));

    // A separate mock that sends a startup error simulating DNS failure.
    // Uses hostaddr=127.0.0.1 (no real DNS) to avoid blocking the nginx worker.
    dnsErrorMock = createPostgresMock(fixturePort(15437));
    dnsErrorMock.connectionError = "could not translate host name \"does-not-resolve\" to address: Name or service not known";
  });

  afterAll(() => {
    if (resetPgMock) resetPgMock.stop();
    if (dnsErrorMock) dnsErrorMock.stop();
    cleanupRuntime(MODULE);
  });

  test("unreachable PostgreSQL returns 503", async () => {
    const res = await runConnectionCase("nginx.connection.unreachable.conf");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ message: "PostgreSQL is unreachable" });
  });

  test("DNS resolution failure returns 503", async () => {
    const res = await runConnectionCase("nginx.connection.dns.conf");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ message: "PostgreSQL DNS resolution failed" });
  });

  test("connection timeout returns 504", async () => {
    // Leave startup unanswered so pgrest_timeout fires regardless of network routing.
    let receivedStartup = false;
    const listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data() { receivedStartup = true; } },
    });
    try {
      const res = await runConnectionCase("nginx.connection.timeout.conf", { PGPORT: listener.port });
      expect(receivedStartup).toBe(true);
      expect(res.status).toBe(504);
      expect(await res.json()).toEqual({ message: "PostgreSQL connection timed out" });
    } finally {
      listener.stop(true);
    }
  }, 15000);

  test("connection reset mid-query returns 503", async () => {
    const res = await runConnectionCase("nginx.connection.reset.conf");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ message: "PostgreSQL connection reset" });
  }, 15000);
});
