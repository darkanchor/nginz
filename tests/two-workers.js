import { expect } from "bun:test";

// Each request must open a new connection to sample both reuseport listeners.
// During a graceful reload, draining workers may still answer a request.
export async function checkBothWorkers(request, expected, draining = new Set()) {
  const seen = new Set();
  for (let round = 0; round < 40; round++) {
    const res = await request();
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(expected);
    const pid = res.headers.get("x-worker");
    expect(pid).toMatch(/^\d+$/);
    if (!draining.has(pid)) seen.add(pid);
    if (seen.size === 2) return seen;
    if (draining.has(pid)) await Bun.sleep(20);
  }
  throw new Error(`Expected responses from two workers, saw ${[...seen]}`);
}
