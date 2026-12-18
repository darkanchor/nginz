import { writeFileSync } from "node:fs";
import { join } from "node:path";

export function privateCA(dir, name = "localhost") {
  function openssl(...args) {
    const result = Bun.spawnSync(["openssl", ...args], { cwd: dir });
    if (result.exitCode) throw new Error(result.stderr.toString());
  }
  openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-days", "1", "-subj", "/CN=Test CA", "-keyout", "ca.key", "-out", "ca.pem");
  openssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-subj", "/CN=" + name, "-keyout", "server.key", "-out", "server.csr");
  writeFileSync(join(dir, "san"), "subjectAltName=DNS:" + name + "\n");
  openssl("x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key",
    "-CAcreateserial", "-out", "server.pem", "-days", "1", "-extfile", "san");
  return { key: Bun.file(join(dir, "server.key")), cert: Bun.file(join(dir, "server.pem")) };
}
