import { expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function expectInvalidLocation(module, directives, message) {
  const dir = mkdtempSync(join(process.cwd(), "tests", module, "config-"));
  try {
    mkdirSync(join(dir, "logs"));
    const config = join(dir, "nginx.conf");
    writeFileSync(config, `error_log stderr notice; pid logs/nginx.pid;
events { worker_connections 16; }
http { server { listen 8888; location / { ${directives} return 200 ok; } } }
`);
    const result = Bun.spawnSync(["./zig-out/bin/nginz", "-t", "-p", dir, "-c", config]);
    expect(result.exitCode).toBe(1);
    const output = result.stderr.toString();
    expect(output).toContain("test failed");
    expect(output).toContain(message);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
