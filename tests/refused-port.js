import { dlopen, ptr } from "bun:ffi";

// A bound TCP socket without listen() reserves the port and makes Linux
// refuse connects. Closing a temporary listener before the test leaves a
// race in which a different service can acquire the port.
const functions = {
  socket: { args: ["int", "int", "int"], returns: "int" },
  bind: { args: ["int", "ptr", "u32"], returns: "int" },
  getsockname: { args: ["int", "ptr", "ptr"], returns: "int" },
  close: { args: ["int"], returns: "int" },
};
let libc;
export function reserveRefusedPort() {
  if (!libc) {
    try { libc = dlopen("libc.so.6", functions); }
    catch { libc = dlopen("libc.so", functions); } // musl
  }
  const { socket, bind, getsockname, close } = libc.symbols;
  const AF_INET = 2, SOCK_STREAM = 1, SOCK_CLOEXEC = 0x80000;
  const fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) throw new Error("could not create test socket");
  const address = new Uint8Array(16);
  new Uint16Array(address.buffer)[0] = AF_INET;
  address.set([127, 0, 0, 1], 4);
  const size = new Uint32Array([address.length]);
  if (bind(fd, ptr(address), address.length) || getsockname(fd, ptr(address), ptr(size))) {
    close(fd);
    throw new Error("could not reserve a refused loopback port");
  }
  let open = true;
  return {
    port: new DataView(address.buffer).getUint16(2),
    close() { if (open) { open = false; close(fd); } },
  };
}
