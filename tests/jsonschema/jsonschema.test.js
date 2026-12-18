import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { startNginz, stopNginz, cleanupRuntime, TEST_URL } from "../harness.js";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const MODULE = "jsonschema";

function testSchemaConfig(schema) {
  const runtime = mkdtempSync(join(tmpdir(), "nginz-jsonschema-config-"));
  const config = join(runtime, "nginx.conf");
  mkdirSync(join(runtime, "logs"), { recursive: true });
  writeFileSync(config, `daemon off; error_log stderr notice; pid logs/nginx.pid;
events { worker_connections 16; }
http { server { listen 8899; location / { jsonschema '${schema}'; echozn ok; } } }
`);
  try {
    return spawnSync("./zig-out/bin/nginz", ["-t", "-p", runtime, "-c", config], {
      cwd: process.cwd(), encoding: "utf8",
    });
  } finally {
    rmSync(runtime, { recursive: true, force: true });
  }
}


// Always close the connection: nginx closes after some non-2xx module responses
// and Bun's keep-alive pool can race the FIN into the next test's fetch.
function fetchClose(url, init = {}) {
  const headers = { Connection: "close", ...(init.headers || {}) };
  return fetch(url, { ...init, headers });
}

describe("jsonschema module", () => {
  beforeAll(async () => {
    await startNginz(`tests/${MODULE}/nginx.conf`, MODULE);
  });

  afterAll(async () => {
    await stopNginz();
    cleanupRuntime(MODULE);
  });

  describe("non-validated endpoints", () => {
    test("allows any request to non-validated endpoint", async () => {
      const res = await fetchClose(`${TEST_URL}/`);
      expect(res.status).toBe(200);
    });

    test("allows GET requests without validation", async () => {
      const res = await fetchClose(`${TEST_URL}/api/users`);
      expect(res.status).toBe(200);
    });
  });

  describe("valid JSON validation", () => {
    test("accepts valid JSON with required fields", async () => {
      const res = await fetchClose(`${TEST_URL}/api/users`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "John", email: "john@example.com" }),
      });
      expect(res.status).toBe(200);
    });

    test("accepts valid JSON with all fields", async () => {
      const res = await fetchClose(`${TEST_URL}/api/users`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "John",
          email: "john@example.com",
          age: 25,
        }),
      });
      expect(res.status).toBe(200);
    });

    test("accepts valid object type", async () => {
      const res = await fetchClose(`${TEST_URL}/api/simple`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ any: "data" }),
      });
      expect(res.status).toBe(200);
    });

    test("accepts PUT requests when body matches schema", async () => {
      const res = await fetchClose(`${TEST_URL}/api/users`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "John",
          email: "john@example.com",
          age: 25,
        }),
      });
      expect(res.status).toBe(200);
    });

    test("accepts PATCH requests when body matches schema", async () => {
      const res = await fetchClose(`${TEST_URL}/api/users`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          name: "John",
          email: "john@example.com",
          age: 25,
        }),
      });
      expect(res.status).toBe(200);
    });

    test("accepts integer values for integer schemas", async () => {
      const res = await fetchClose(`${TEST_URL}/api/integer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ count: 2 }),
      });
      expect(res.status).toBe(200);
    });
  });

  describe("invalid JSON validation", () => {
    test("rejects a request body above the configured module limit", async () => {
      const res = await fetchClose(`${TEST_URL}/api/users`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "x".repeat(160), email: "john@example.com" }),
      });
      expect(res.status).toBe(413);
    });

    test("rejects invalid JSON syntax with 400", async () => {
      const res = await fetchClose(`${TEST_URL}/api/users`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "not valid json",
      });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toBe("validation_failed");
    });

    test("rejects missing required field with 400", async () => {
      const res = await fetchClose(`${TEST_URL}/api/users`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "John" }), // missing email
      });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toBe("validation_failed");
    });

    test("rejects wrong type with 400", async () => {
      const res = await fetchClose(`${TEST_URL}/api/users`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: 123, // should be string
          email: "test@example.com",
        }),
      });
      expect(res.status).toBe(400);
    });

    test("rejects number below minimum with 400", async () => {
      const res = await fetchClose(`${TEST_URL}/api/users`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "John",
          email: "john@example.com",
          age: -5, // minimum is 0
        }),
      });
      expect(res.status).toBe(400);
    });

    test("rejects string below minLength with 400", async () => {
      const res = await fetchClose(`${TEST_URL}/api/users`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "", // minLength is 1
          email: "john@example.com",
        }),
      });
      expect(res.status).toBe(400);
    });

    test("rejects non-object when object required", async () => {
      const res = await fetchClose(`${TEST_URL}/api/simple`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify("just a string"),
      });
      expect(res.status).toBe(400);
    });

    test("rejects fractional numbers for integer schemas", async () => {
      const res = await fetchClose(`${TEST_URL}/api/integer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ count: 1.5 }),
      });
      expect(res.status).toBe(400);
    });
  });

  describe("content type handling", () => {
    test("does not mistake JSON-like media types for JSON", async () => {
      const res = await fetchClose(`${TEST_URL}/api/users`, {
        method: "POST",
        headers: { "Content-Type": "application/jsonp" },
        body: "not json",
      });
      expect(res.status).toBe(200);
    });

    test("skips validation for non-JSON content type", async () => {
      const res = await fetchClose(`${TEST_URL}/api/users`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "not json",
      });
      // Should pass through without validation
      expect(res.status).toBe(200);
    });

    test("skips validation for missing content type", async () => {
      const res = await fetchClose(`${TEST_URL}/api/users`, {
        method: "POST",
        body: JSON.stringify({ name: 123 }),
      });
      expect(res.status).toBe(200);
    });

    test("allows empty JSON request bodies to pass through", async () => {
      const res = await fetchClose(`${TEST_URL}/api/users`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "",
      });
      expect(res.status).toBe(200);
    });
  });

  describe("array items and closed objects", () => {
    function post(path, data, type = "application/json") {
      return fetchClose(`${TEST_URL}/${path}`, {
        method: "POST",
        headers: { "Content-Type": type },
        body: JSON.stringify(data),
      });
    }
    async function rejected(path, data, message, expectedPath = "$") {
      const res = await post(path, data);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "validation_failed", message, path: expectedPath });
    }

    test("accepts exact limits, checks empty arrays and rejects one over", async () => {
      expect((await post("empty", [])).status).toBe(200);
      await rejected("empty", [1], "too many items");
      await rejected("batch", [], "too few items");
      expect((await post("batch", [{ id: 1 }])).status).toBe(200);
      expect((await post("batch", [{ id: 1 }, { id: 2, tags: [] }, { id: 3 }])).status).toBe(200);
      await rejected("batch", Array(4).fill({ id: 2 }), "too many items");
      expect((await post("batch", [], "text/plain")).status).toBe(200);
    });

    test("reports zero-based paths through nested properties, arrays and inherited schemas", async () => {
      await rejected("batch", [{ id: 1 }, { id: 2 }, { id: 1.5 }], "must be an integer", "$[2].id");
      await rejected("batch", [{ id: 1, tags: ["ok", 7] }], "must be a string", "$[0].tags[1]");
      await rejected("batch/inherited", [{ id: 1 }, {}], "missing required field", "$[1]");
    });

    test("closed objects allow only declared keys, matched case-sensitively", async () => {
      await rejected("batch", [{ ID: 2 }], "missing required field", "$[0]");
      await rejected("batch", [{ id: 1, ID: 2 }], "additional property not allowed", "$[0]");
      expect((await post("closed", {})).status).toBe(200);
      await rejected("closed", { extra: 2 }, "additional property not allowed");
      expect((await post("open", { id: 1, extra: true })).status).toBe(200);
      await rejected("open", { id: false, extra: true }, "must be an integer", "$.id");
    });

    test("bounds validation work independently of body size", async () => {
      expect((await post("many", Array(9999).fill(0))).status).toBe(200);
      await rejected("many", Array(10000).fill(0), "validation visit limit exceeded", "$[9999]");
      expect((await post("many", [1])).status).toBe(200);
    });

    test("rejects duplicate keys and non-document input", async () => {
      for (const body of ['[{"id":1,"id":2}]', '[{"id":1}] trailing']) {
        const res = await fetchClose(`${TEST_URL}/batch`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body,
        });
        expect(res.status).toBe(400);
        expect((await res.json()).message).toBe("invalid JSON");
      }
    });
  });

  describe("schema vocabulary validation", () => {
    test("rejects malformed item schemas, counts, depth and object policies at startup", () => {
      let deep = {};
      for (let i = 0; i < 101; i++) deep = { items: deep };
      for (const schema of [
        { items: [] }, { items: true }, { items: { properties: { x: { unknown: 1 } } } },
        { minItems: -1 }, { maxItems: "2" }, { minItems: 0.1 }, { minItems: 3, maxItems: 2 },
        { additionalProperties: {} }, { items: { additionalProperties: 0 } }, deep,
      ]) {
        const result = testSchemaConfig(JSON.stringify(schema));
        expect(result.stderr).toContain("test failed");
        expect(result.stderr).toContain("unsupported or malformed vocabulary");
      }
    });

    test("rejects unsupported schema keywords at configuration time", () => {
      const result = testSchemaConfig('{"type":"string","pattern":"^safe$"}');
      const output = `${result.stderr}${result.stdout}`;
      expect(output).toContain("configuration file");
      expect(output).toContain("test failed");
      expect(output).toContain("unsupported or malformed vocabulary");
    });

    test("rejects malformed supported keywords at configuration time", () => {
      const result = testSchemaConfig('{"type":"object","required":"name"}');
      const output = `${result.stderr}${result.stdout}`;
      expect(output).toContain("configuration file");
      expect(output).toContain("test failed");
      expect(output).toContain("unsupported or malformed vocabulary");
    });
  });
});
