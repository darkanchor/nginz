import { expectInvalidLocation } from "../check-location-config.js";
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import {
  startNginz,
  stopNginz,
  cleanupRuntime,
  createHTTPMock,
  MOCK_PORTS,
  TEST_URL,
} from "../harness.js";

const MODULE_NAME = "transform";

let httpMock;

beforeAll(async () => {
  // Create mock backend that returns various JSON responses
  httpMock = createHTTPMock(MOCK_PORTS.HTTP);
  httpMock.setDefault((req) => {
    const url = new URL(req.url);

    if (url.pathname === "/projection" || url.pathname === "/split") {
      const payload = {
        data: { name: 'A"lice\n\\\t\b\f\u0001☃', active: false, extra: null, secret: "private" },
        items: [{ id: "number-token", tags: [1, true, null] }, "private"],
        ignored: "private".repeat(url.pathname === "/split" ? 4000 : 1),
      };
      const text = JSON.stringify(payload).replace('"number-token"', '9007199254740993');
      return new Response(text, { headers: { "Content-Type": "application/json", ETag: '"source"' } });
    }
    if (url.pathname === "/encoded") {
      return new Response(Bun.gzipSync('{"secret":"private"}'), {
        headers: { "Content-Type": "application/json", "Content-Encoding": "gzip" },
      });
    }
    if (url.pathname === "/unknown") {
      return new Response(new ReadableStream({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode('{"secret":"private",'));
          await Bun.sleep(20);
          controller.enqueue(new TextEncoder().encode('"data":{}}'));
          controller.close();
        },
      }), { headers: { "Content-Type": "application/json" } });
    }
    if (["/missing", "/wrong-case", "/duplicate", "/trailing"].includes(url.pathname)) {
      let text = '{"data":{"name":"private","active":true,"extra":null},"items":[1]}';
      if (url.pathname === "/missing") text = text.replace(',"extra":null', "");
      if (url.pathname === "/wrong-case") text = text.replace("name", "Name");
      if (url.pathname === "/duplicate") text = text.replace('"extra":null', '"extra":1,"extra":null');
      if (url.pathname === "/trailing") text += "garbage";
      return new Response(text, { headers: { "Content-Type": "application/json" } });
    }

    if (url.pathname === "/nested") {
      return Response.json({
        status: "ok",
        data: {
          value: 42,
          name: "test"
        }
      });
    }

    if (url.pathname === "/with-array") {
      return Response.json({
        items: [
          { id: 1, name: "first" },
          { id: 2, name: "second" },
          { id: 3, name: "third" }
        ],
        total: 3
      });
    }

    if (url.pathname === "/text") {
      return new Response("plain text response", {
        headers: { "Content-Type": "text/plain" }
      });
    }

    if (url.pathname === "/json-charset") {
      return new Response(JSON.stringify({
        data: { name: "charset-json", count: 7 }
      }), {
        headers: { "Content-Type": "application/json; charset=utf-8" }
      });
    }

    if (url.pathname === "/string-value") {
      return Response.json({
        data: { greeting: "hello world" }
      });
    }

    if (url.pathname === "/invalid-json") {
      return new Response('{"data":', {
        headers: { "Content-Type": "application/json" }
      });
    }

    if (url.pathname.startsWith("/sized/")) {
      const size = Number(url.pathname.split("/").pop());
      return new Response(`{"data":"${"x".repeat(size - 11)}"}`, {
        headers: { "Content-Type": "application/json", "Content-Length": String(size) }
      });
    }

    if (url.pathname === "/json-lookalike") {
      return new Response('{"data":{"leaked":true}}', {
        headers: { "Content-Type": "application/jsonp" }
      });
    }

    if (url.pathname === "/json-case") {
      return new Response('{"data":{"case":"ok"}}', {
        headers: { "Content-Type": "Application/JSON ; charset=utf-8" }
      });
    }

    return Response.json({ error: "not found" }, { status: 404 });
  });

  const runtime = await startNginz(`tests/${MODULE_NAME}/nginx.conf`, MODULE_NAME);
  await Bun.write(`${runtime}/payload.json`, '{"data":{"name":"file","secret":"private"}}');
});

afterAll(async () => {
  await stopNginz();
  httpMock?.stop();
  cleanupRuntime(MODULE_NAME);
});


// Always close the connection: nginx closes after some non-2xx module responses
// and Bun's keep-alive pool can race the FIN into the next test's fetch.
function fetchClose(url, init = {}) {
  const headers = { Connection: "close", ...(init.headers || {}) };
  return fetch(url, { ...init, headers });
}

describe("transform_response directive", () => {
  test("extracts nested object with $.data path", async () => {
    const res = await fetchClose(`${TEST_URL}/extract-object`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ value: 42, name: "test" });
  });

  test("extracts array with $.items path", async () => {
    const res = await fetchClose(`${TEST_URL}/extract-array`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toBeArray();
    expect(body.length).toBe(3);
    expect(body[0]).toEqual({ id: 1, name: "first" });
  });

  test("extracts nested value with $.data.value path", async () => {
    const res = await fetchClose(`${TEST_URL}/extract-nested`);
    expect(res.status).toBe(200);
    const text = await res.text();
    // Parse as number since cJSON may add trailing characters
    expect(parseInt(text, 10)).toBe(42);
  });

  test("extracts array element with $.items.0 path", async () => {
    const res = await fetchClose(`${TEST_URL}/extract-element`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ id: 1, name: "first" });
  });

  test("passes through response without transform directive", async () => {
    const res = await fetchClose(`${TEST_URL}/passthrough`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      status: "ok",
      data: { value: 42, name: "test" }
    });
  });

  test("passes through when path does not exist", async () => {
    const res = await fetchClose(`${TEST_URL}/invalid-path`);
    expect(res.status).toBe(200);
    const body = await res.json();
    // Original response passed through on transform failure
    expect(body).toEqual({
      status: "ok",
      data: { value: 42, name: "test" }
    });
  });

  test("passes through non-JSON responses", async () => {
    const res = await fetchClose(`${TEST_URL}/non-json`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toBe("plain text response");
  });

  test("transforms JSON responses with charset content-type", async () => {
    const res = await fetchClose(`${TEST_URL}/json-charset`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ name: "charset-json", count: 7 });
  });

  test("extracts string values as JSON strings", async () => {
    const res = await fetchClose(`${TEST_URL}/extract-string`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toBe('"hello world"');
  });

  test("passes through invalid JSON bodies unchanged", async () => {
    const res = await fetchClose(`${TEST_URL}/invalid-json-transform`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toBe('{"data":');
  });

  test("transforms a response exactly at the configured buffer limit", async () => {
    const res = await fetchClose(`${TEST_URL}/limit-exact`);
    expect(res.status).toBe(200);
    expect(await res.json()).toBe("x".repeat(117));
  });

  test("rejects a known response one byte above the configured buffer limit", async () => {
    const res = await fetchClose(`${TEST_URL}/limit-over`);
    expect(res.status).toBe(502);
    expect(await res.text()).toBe("");
  });

  test("does not transform JSON-like media types", async () => {
    const res = await fetchClose(`${TEST_URL}/json-lookalike`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { leaked: true } });
  });

  test("matches the JSON media type case-insensitively", async () => {
    const res = await fetchClose(`${TEST_URL}/json-case`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ case: "ok" });
  });

});

describe("transform_field", () => {
  test("projects typed values, escaped strings and exact integers across buffers", async () => {
    for (const path of ["projection", "split", "inherit"]) {
      const res = await fetchClose(`${TEST_URL}/project/${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("etag")).toBeNull();
      const text = await res.text();
      expect(text).toContain("9007199254740993");
      expect(JSON.parse(text.replace("9007199254740993", "1"))).toEqual({
        label: 'A"lice\n\\\t\b\f\u0001☃',
        first: { id: 1, tags: [1, true, null] },
        active: false,
        extra: null,
      });
    }
  });

  test("a child can replace the entire field list", async () => {
    const res = await fetchClose(`${TEST_URL}/project/replace`);
    expect(await res.json()).toEqual({ allowed: false });
  });

  test("an invalid document or path cannot disclose original or partial data", async () => {
    for (const path of ["project/invalid-json", "project/missing", "project/wrong-case",
      "project/duplicate", "project/trailing", "project-index", "project-out-over"]) {
      const res = await fetchClose(`${TEST_URL}/${path}`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("{}");
    }
  });

  test("rejects unsafe headers and bounds both input and output", async () => {
    for (const path of ["project/json-lookalike", "project/unknown", "project/encoded", "project-in-over"]) {
      const res = await fetchClose(`${TEST_URL}/${path}`);
      expect([path, res.status, await res.text()]).toEqual([path, 502, ""]);
      expect(res.headers.get("content-encoding")).toBeNull();
    }
    const exact = await fetchClose(`${TEST_URL}/project-in-limit`);
    expect(await exact.json()).toEqual({ data: "x".repeat(117) });
  });

  test("drops nginx error pages without masking 403 or 429 and retry timing", async () => {
    const first = await fetchClose(TEST_URL + "/project-limited");
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ allowed: false });
    const denied = await fetchClose(TEST_URL + "/project-limited");
    expect(denied.status).toBe(429);
    expect(Number(denied.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await denied.text()).toBe("");
    const forbidden = await fetchClose(TEST_URL + "/project-forbidden");
    expect(forbidden.status).toBe(403);
    expect(await forbidden.text()).toBe("");
  });

  test("projects file-backed input and removes source validators", async () => {
    const res = await fetchClose(`${TEST_URL}/project-file`);
    expect(res.status).toBe(200);
    expect(res.headers.get("last-modified")).toBeNull();
    expect(await res.json()).toEqual({ label: "file" });
  });

  test("SSI receives only the projected subrequest and continues the parent", async () => {
    const res = await fetchClose(`${TEST_URL}/project-parent`);
    expect(await res.text()).toBe('before{"visible":"ok"}after');
  });

  test("rejects ambiguous mappings and malformed or excessive paths", () => {
    const one = "transform_field v $.data;";
    expectInvalidLocation(MODULE_NAME, one + one, "duplicate output name");
    expectInvalidLocation(MODULE_NAME, one + "transform_response $.data;", "cannot mix");
    expectInvalidLocation(MODULE_NAME, "transform_response $.data;" + one, "cannot mix");
    expectInvalidLocation(MODULE_NAME, "transform_field v $.a..b;", "invalid path");
    expectInvalidLocation(MODULE_NAME, "transform_field v $.a.99999999999;", "array index too large");
    expectInvalidLocation(MODULE_NAME, "transform_field v $" + ".a".repeat(33) + ";", "invalid path");
    expectInvalidLocation(MODULE_NAME, Array.from({ length: 33 },
      (_, i) => `transform_field v${i} $.a;`).join("\n"), "too many fields");
  });
});
