// The checked-in nginx configs use stable numbers as fixture identifiers.
// Raw clients, mocks and nginx must agree on the same port through reloads.
const assigned = new Map();
const used = new Set();

export function fixturePort(id) {
  if (assigned.has(id)) return assigned.get(id);
  for (let attempt = 0; attempt < 32; attempt++) {
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = listener.port;
    listener.stop(true);
    if (used.has(port)) continue;
    assigned.set(id, port);
    used.add(port);
    return port;
  }
  throw new Error(`No distinct loopback port available for fixture ${id}`);
}

export const TEST_PORT_NUM = fixturePort(8888);
export const MOCK_PORTS = {
  REDIS: fixturePort(16379),
  POSTGRES: fixturePort(15432),
  CONSUL: fixturePort(18500),
  OIDC: fixturePort(9999),
  ACME: fixturePort(14001),
  HTTP: fixturePort(19001),
  HTTP_UPSTREAM_1: fixturePort(19002),
  HTTP_UPSTREAM_2: fixturePort(19003),
};

// Secondary servers and mocks that may start after nginx has read its config.
const additional = new Set([
  8889, 8890, 8891, 8892, 15434, 15437, 16381,
  19004, 19005, 19006, 19102, 19103, 19112, 19113, 19123,
]);

export function renderPorts(config) {
  // Match only fixture addresses. Discovered endpoints are substituted after
  // this pass so their numbers can safely coincide with a fixture identifier.
  return config
    .replace(/\b(127\.0\.0\.1:|localhost:|port=)(\d+)\b/g, (value, prefix, id) =>
      assigned.has(+id) || additional.has(+id) ? prefix + fixturePort(+id) : value)
    .replace(/\blisten\s+(8888|8889|8890)\b/g, (_, id) => `listen 127.0.0.1:${fixturePort(+id)}`);
}
