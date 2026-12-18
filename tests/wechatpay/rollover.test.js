import { test, expect } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startNginz, reloadNginz, stopNginz, cleanupRuntime, TEST_URL } from "../harness.js";
import { buildWechatpayHeaders } from "../mocks/wechatpay.js";

test("payment callback replay protection survives concurrent delivery and platform key rotation", async () => {
  const dir = mkdtempSync(join(import.meta.dir, "rotation-"));
  const config = join(dir, "nginx.conf");
  const old = readFileSync(join(import.meta.dir, "fixtures/test_private.pem"));
  const next = generateKeyPairSync("rsa", { modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
  const keyPath = join(dir, "public.pem");
  const configure = (serial, pubkey) => {
    writeFileSync(keyPath, pubkey);
    writeFileSync(config, `daemon off;
worker_processes 2;
error_log logs/error.log notice;
pid logs/nginx.pid;
events { worker_connections 256; }
http {
  variables_hash_max_size 2048; variables_hash_bucket_size 128;
  wechatpay_apiclient_key_file ${join(import.meta.dir, "fixtures/test_private.pem")};
  wechatpay_apiclient_serial APICLIENTSERIAL123;
  wechatpay_mch_id 1900001111;
  wechatpay_public_key_file ${keyPath};
  wechatpay_serial ${serial};
  server {
    listen 8888 reuseport;
    add_header X-Worker $pid always;
    location /notify { wechatpay_access; echozn "verified"; }
    location / { return 200 ready; }
  }
}`);
  };
  const body = JSON.stringify({ event: "payment.succeeded", id: "evt-rotation" });
  const sign = (privateKey, serial, nonce) => buildWechatpayHeaders(body, { privateKey, serial, nonce });
  const send = async headers => {
    const res = await fetch(TEST_URL + "/notify", { method: "POST", headers: { ...headers, Connection: "close" }, body });
    await res.text();
    return [res.status, res.headers.get("x-worker")];
  };
  try {
    configure("SERIAL1", readFileSync(join(import.meta.dir, "fixtures/test_public.pem")));
    await startNginz(config, "wechatpay");
    const retry = sign(old, "SERIAL1", "delivery-1");
    const burst = await Promise.all(Array.from({ length: 24 }, () => send(retry)));
    expect(burst.filter(([s]) => s === 200)).toHaveLength(1);
    expect(burst.filter(([s]) => s === 401)).toHaveLength(23);
    const workers = new Set(burst.map(([,pid]) => pid));
    expect(workers.size).toBe(2);
    configure("SERIAL2", next.publicKey);
    await Promise.all([reloadNginz(), ...Array.from({ length: 12 }, async () => {
      expect((await send(retry))[0]).toBe(401);
    })]);
    const current = new Set();
    for (let i = 0; i < 40; i++) {
      const [status, pid] = await send(sign(next.privateKey, "SERIAL2", "rotated-" + i));
      if (workers.has(pid)) continue;
      current.add(pid);
      expect(status).toBe(200);
    }
    expect(current.size).toBe(2);
    expect((await send(sign(old, "SERIAL2", "bad-key")))[0]).toBe(401);
    expect((await send(sign(next.privateKey, "SERIAL1", "bad-serial")))[0]).toBe(401);
    expect((await send(sign(next.privateKey, "SERIAL2", "delivery-1")))[0]).toBe(401);
  } finally {
    await stopNginz();
    cleanupRuntime("wechatpay");
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);
