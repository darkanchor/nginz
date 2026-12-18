## Health Check Module

Active and passive health/readiness endpoints for nginx with shared-memory aggregation, active HTTP/HTTPS probing, per-upstream probes, match rules, slow-start recovery, and Prometheus metrics.

### Status

**Feature-complete for probing/reporting, with balancer and worker-events integration landed** — The module provides service-level readiness, per-upstream probes, per-peer probes, body/status match rules, HTTPS support, slow-start recovery tracking, a Prometheus-format metrics endpoint, nginx variables, worker-events transition fanout, and a balancer-facing peer-eligibility contract consumed by `upstream-balancer`. It still does not mark nginx upstream peers `down` directly, and upstream/peer probe failures still do not drive `/ready` by themselves.

### Rationale

The `healthcheck` module is different from the pure scaffolded milestone-2 modules because it already does real work today. Its job is to give nginx a shared answer to two different questions:

- “Am I alive?”
- “Am I ready to serve traffic?”

It does that with two signal types:

- passive request/failure counters aggregated across workers
- active probes that periodically check a target and publish the result into shared memory

The design is intentionally simple at the core. One worker owns the probe timers, updates shared state, and every worker reads the same readiness/health view. That keeps `/health`, `/healthz`, `/ready`, variables, and metrics consistent across workers instead of each worker inventing a private answer.

This module currently solves the reporting/probing side of the problem well:

- service-level liveness and readiness endpoints
- active HTTP/HTTPS probes with thresholds
- per-upstream and per-peer probe reporting
- match rules, slow-start tracking, and metrics

What it still does **not** do is the narrower remaining part of milestone 2:

- mark upstream peers down in nginx core structures
- make upstream or peer probe failures change `/ready` by themselves
- define broader routing policy beyond the balancer-side eligibility contract

That remaining work belongs at the integration boundary with `upstream-balancer` and `worker-events`, not inside probe execution itself.

### Features

- **Shared-memory counters**: passive request and failure counts aggregate across nginx workers
- **Shared readiness state**: `/ready` and `/health` read the same probe result from shared memory
- **Active HTTP/HTTPS probing**: one worker periodically probes configured targets and shares the result across workers
- **Threshold-based health transitions**: configurable consecutive fail/pass thresholds drive readiness and probe health
- **Per-upstream and per-peer visibility**: `/health` reports service-level, upstream-level, and peer-level probe state
- **Prometheus metrics**: `/metrics` exports the module state in text format for scraping
- **Nginx variables**: readiness/liveness/probe-state variables are available to scripted or native routing logic
- **Worker-events transition fanout**: service-level probe state transitions can publish notifications into the worker-events ring
- **Balancer-facing peer eligibility**: `upstream-balancer` can exclude unhealthy or slow-starting peers through `ngz_healthcheck_is_peer_eligible()`

### Directives

#### Location-context

| Directive | Args | Default | Description |
|---|---|---|---|
| `health_status` | — | — | Enable `/health` JSON endpoint |
| `health_liveness` | — | — | Enable `/healthz` liveness endpoint |
| `health_readiness` | — | — | Enable `/ready` readiness endpoint |
| `health_metrics` | — | — | Enable Prometheus-format metrics endpoint |
| `health_probe` | `http[s]://host:port/path` | — | Service-level probe target |
| `health_probe_interval` | `<time>` | `5000ms` | Probe interval |
| `health_probe_trusted_certificate` | `<pem-file>` at `http` | system roots | Add a CA bundle for all HTTPS probes |
| `health_probe_timeout` | `<time>` | `1000ms` | Total probe deadline |
| `health_probe_fails` | `<count>` | `2` | Consecutive failures to go unhealthy |
| `health_probe_passes` | `<count>` | `1` | Consecutive successes to recover |
| `health_probe_slow_start` | `<time>` | `0` (disabled) | Recovery ramp duration |
| `health_probe_match` | `status=<min>-<max> [body=<str>]` | — | Match rules for probe response |
| `health_worker_events_zone` | `<zone>` | — | Explicit worker-events zone for service-level transition events |
| `health_worker_events_channel` | `<channel>` | — | Channel within the configured worker-events zone |

#### Upstream-context

| Directive | Args | Default | Description |
|---|---|---|---|
| `health_upstream_probe` | `http[s]://host:port/path` | — | Per-upstream probe target |
| `health_upstream_probe_interval` | `<time>` | `5000ms` | Probe interval |
| `health_upstream_probe_timeout` | `<time>` | `1000ms` | Total probe deadline |
| `health_upstream_probe_fails` | `<count>` | `2` | Fail threshold |
| `health_upstream_probe_passes` | `<count>` | `1` | Pass threshold |
| `health_upstream_probe_slow_start` | `<time>` | `0` | Recovery ramp |
| `health_upstream_probe_match` | `status=<min>-<max> [body=<str>]` | — | Match rules |
| `health_upstream_peer_probe` | `<addr> <http[s]://host:port/path>` | — | Per-peer probe (repeatable) |

### Architecture

```
┌──────────────────────────────────────────────────────────┐
│                      Shared Memory                        │
│  ┌─────────────────┐ ┌──────────────┐ ┌──────────────┐  │
│  │ Service-level    │ │ Per-upstream  │ │ Per-peer       │  │
│  │ store            │ │ stores        │ │ stores         │  │
│  └─────────────────┘ └──────────────┘ └──────────────┘  │
└──────────────────────────────────────────────────────────┘
         ▲                    ▲                 ▲
         │ write (w0)         │ write (w0)      │ write (w0)
         │                    │                 │
┌────────┴──────┐  ┌─────────┴────┐  ┌────────┴──────┐
│ Service probe │  │ Upstream     │  │ Peer probes   │
│ timer         │  │ timers       │  │ timers         │
└───────────────┘  └──────────────┘  └───────────────┘
         ▲ read (all workers)
         │
┌────────┴────────────────────────────────────────────────┐
│  /health   → JSON (service + upstreams + peers)          │
│  /ready    → 200 or 503                                  │
│  /healthz  → 200                                         │
│  /metrics  → Prometheus text                             │
└─────────────────────────────────────────────────────────┘
```

### Behavior Notes

- Passive `requests`, `failed`, and `success_rate` counters exclude the health endpoints themselves.
- Active probe results are shared across workers, but only worker `0` performs the periodic probe loops.
- Liveness and readiness are intentionally different. Nginx can be alive while readiness is failing.
- Fail/pass thresholds are there to avoid flapping under a noisy backend.
- Service-level readiness currently follows the service-level `health_probe`; upstream and peer probe failures are reported, but do not yet change `/ready` by themselves.
- Upstream peer selection can consume probe state through `upstream-balancer`, which excludes unhealthy peers and peers still inside slow-start recovery.
- The peer-eligibility lookup used by `upstream-balancer` is indexed by peer address rather than linearly scanning every configured peer probe, so read-path cost stays bounded as probe count grows.
- Slow-start metadata is not a general-purpose traffic shaper; it is currently used only by the balancer-side peer-eligibility check.

### Phases

- **Phase 1** ✅ Shared counters, readiness/liveness, active HTTP probe, thresholds, per-upstream probes, nginx variables
- **Phase 2** Partial: per-upstream probes, `upstreams_summary`, per-peer probe reporting, match rules. Remaining: balancer-facing peer health contract
- **Phase 3** Mostly complete: HTTPS/TLS probing, body/status match rules, slow-start recovery, Prometheus metrics, worker-events transition fanout, and balancer-facing peer eligibility are implemented. Remaining: direct nginx peer marking and any future readiness-policy expansion.

#### Phase 1 - shared health and readiness

This is the original foundation of the module:

- shared-memory passive request/failure counters
- shared liveness/readiness endpoints
- active probe loop with fail/pass thresholds
- one consistent readiness answer across workers

This phase is complete and real, not scaffold-only.

#### Phase 2 - upstream-keyed health visibility

This phase expands the module from one service-level readiness view into upstream-aware visibility:

- per-upstream probe definitions
- per-upstream reporting instead of one shared probe only
- `upstreams_summary`
- per-peer probe reporting
- richer match rules for status/body expectations

Most of the reporting side of this phase is implemented. The part that is still open is the contract that lets this health data affect upstream behavior through `upstream-balancer`.

#### Phase 3 - operational depth and integration

This phase adds recovery depth and operator-facing polish:

- HTTPS/TLS probing
- body/status match rules
- slow-start recovery metadata
- Prometheus-format metrics
- transition fanout through `worker-events`
- health-aware upstream control through `upstream-balancer`

The probing/visibility parts of this phase are largely implemented. The routing/control parts are still pending because they depend on other milestone-2 modules.

### Probe transport

Probe timers run on worker 0. Status and readiness requests read the shared
snapshot. One timeout covers DNS, connect, TLS, send and response reads.
Configure nginx `resolver` in `http` for DNS targets. Without it the client
uses nameservers from `/etc/resolv.conf` at configuration time. A numeric
address or `localhost` (IPv4 loopback) needs no DNS lookup.
Local aliases in `/etc/hosts` are loaded at configuration time and checked
before DNS. Reload after changing the file. Use fully qualified DNS names
for remote services. The asynchronous resolver does not expand search domains.

**HTTPS migration**. Older probes accepted unverified certificates. All three
probe types now verify the chain against system roots and match the DNS name
or IP in the URL. Use the certificate's name in the target and install your
private CA before upgrading. A handshake failure counts as status `0`.

```nginx
# In http, alongside server blocks
health_probe_trusted_certificate /etc/nginx/probe-ca.pem;
server {
    listen 127.0.0.1:8081;
    location /health {
        health_status;
        health_probe https://app.example.org:443/health;
        health_probe_timeout 1s;
    }
}
```

### Limitations

- **No direct peer marking yet**: probe failures are observable and can exclude peers through `upstream-balancer`, but the module does not mark nginx upstream peers `down` directly.
- **Readiness remains service-level**: upstream and peer probe failures do not automatically flip `/ready` unless the service-level probe itself fails.
- **Reload/restart reset**: shared-memory probe state resets when zones are recreated.

## Next-Term Roadmap

### Module role for the next term

The next-term roadmap does not move persistence or PATCH control into `healthcheck`. Its role is narrower: keep the peer-eligibility contract precise while `dynamic-upstreams` and `upstream-balancer` add operator-driven drain and restart-time restore behavior.

### Phase 4 - Explicit interaction contract with drain state

**Goal**

Make health-driven exclusion and operator-driven drain complementary instead of ambiguous.

**TODO**

- [ ] Document the precedence rule: a peer is selectable only if it is both health-eligible and not operator-draining.
- [ ] Keep slow-start behavior health-owned; a peer leaving `draining` should still wait for health-owned slow-start recovery before re-entering sticky rotation when probes say it is recovering.
- [ ] If needed by the balancer contract, add a richer exported helper or bitmask-oriented API so callers can distinguish `unhealthy`, `slow_start`, and `healthy` without overloading one boolean.
- [ ] Keep fail-open semantics for unprobed peers unless the upstream explicitly opts into stricter behavior later.

**Verification scope**

- Add integration coverage with `dynamic-upstreams` + `upstream-balancer` proving a peer marked draining is excluded even when probes are healthy.
- Add recovery tests proving undraining a peer does not bypass slow-start when healthcheck says the peer is still in recovery.
- Add regression tests proving unprobed peers still behave exactly as they do today.

### Phase 5 - Readiness policy review after upstream drain exists

**Goal**

Revisit whether service readiness should remain purely service-probe-driven once upstream-level drain and restore flows are first-class.

**TODO**

- [ ] Decide whether `/ready` should stay service-probe-only or optionally consider “all upstream peers unavailable” as not-ready.
- [ ] If readiness policy expands, make it explicit and opt-in; do not silently change existing `/ready` semantics.
- [ ] Surface enough reason data in `/health` or metrics for operators to distinguish “probe unhealthy” from “all peers drained or excluded.”

**Verification scope**

- Add policy-specific tests for whichever readiness mode is chosen.
- Add metrics/JSON assertions proving the reason data is operator-visible and not inferred indirectly from status codes.

### Engineering Audit Verdict (2026-07-12)

**Verdict: S0 RELOAD LIFETIME FIXED; S1 PROBE I/O VERIFIED.** Preconfiguration now resets every service-probe option, fixed buffer, event-channel pointer, zone descriptor, and upstream/peer registry before a new cycle is parsed. Removing directives therefore restores defaults instead of inheriting retired-cycle state, with a unit regression covering the reset and the 37-case focused reload/probe suite green. `tests/healthcheck/transport.test.js` covers private trust, peer mismatch, unknown trust and single-worker progress during DNS and read stalls. Capacity telemetry remains open.
