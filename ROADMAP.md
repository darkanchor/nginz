# ROADMAP

## Direction

Nginz should grow toward a platform that is credible at both:

- the **commercial nginx** layer: traffic control, upstream policy, security, observability, gateway behavior
- the **OpenResty ecosystem** layer: programmable edge behavior, shared state, internal composition, policy logic

The project should **not** branch into a separate Lua story. `build.zig` already shows the intended scripting/runtime direction:

- `njs` is part of the build
- `quickjs` is part of the build

So the roadmap should amplify that direction rather than compete with it.

## Existing module feature ledger

Opened 2026-12-18 against `ecd76f3`. This is the current feature queue for the 26
directories in [src/modules](src/modules). The earlier platform plan and the
[engineering audit](#whole-module-engineering-audit--2026-07-12) remain below.
Feature rank is independent of audit severity. The [S1 checklist](#remaining-s1-checklist-work-in-order)
includes the full-suite result for the first batch. Keep the audit's S0/S1
and performance requirements in force before shipping new features.

The ranking favors gaps that prevent common tasks, then changes that solve
them with a small, testable addition. A narrowly focused module that already
does its job can stay small. The review used command tables, handlers,
module READMEs and existing test cases. S0 and F01–F12 are complete as of 2026-12-18.
Implementation commit `f3ca5d3` covers S0 and F01–F12. The
[release review](#module-readme-review) sets the next priorities.

### Managed upstream release blocker

- [x] **S0 · Managed upstream proxying without a sticky policy** (2026-12-18).
  The bundled nginx 1.30.9 wraps peer initialization with keepalive before
  postconfiguration. The late managed hook treated keepalive state as
  round-robin data after a membership PUT. Managed and sticky groups now
  share the [early hook](src/modules/upstream-balancer-nginx-module/ngx_http_upstream_balancer.zig).
  [Dynamic upstream tests](tests/dynamic-upstreams/dynamic-upstreams.test.js)
  confirm both workers proxy the original and replacement backends, keep
  serving on the same PIDs and retain the replacement on graceful reload.
  A single-process run also passed without sticky routing.

### First five, in order

- [x] **F01 · Canary — keep a rollout stable for each client** (2026-12-18).
  [Canary](src/modules/canary-nginx-module/README.md) accepts
  `canary_key $cookie_account;` or another nginx variable. A matching header
  still wins. Missing and empty keys keep per-request sampling.
  [Canary tests](tests/canary/canary.test.js) pin six buckets, cover 0% and
  100%, and prove 5% to 10% expansion across two workers and graceful reload.

- [x] **F02 · Transform — select several fields safely** (2026-12-18).
  [Transform](src/modules/transform-nginx-module/README.md) adds repeatable
  `transform_field name $.path;` rules. A failed projection returns `{}`
  after headers or an empty 502 for unsupported input headers. Single-path
  extraction keeps its original fallback. [Transform tests](tests/transform/transform.test.js)
  cover nested and array values, exact numbers, escaping, missing and invalid
  data, size limits, unknown length, split buffers, files and SSI subrequests.

- [x] **F03 · JSON Schema — validate collections and closed objects** (2026-12-18).
  [JSON Schema](src/modules/jsonschema-nginx-module/README.md) checks
  `items`, `minItems`, `maxItems` and boolean `additionalProperties`.
  It reports indexed error paths and limits validation to 10,000 visits.
  [Schema tests](tests/jsonschema/jsonschema.test.js) cover malformed nested
  rules, item and size boundaries, inherited schemas, the last bad item,
  visit exhaustion, exact key matching and non-JSON passthrough.

- [x] **F04 · GraphQL — measure the selected operation** (2026-12-18).
  The [selection parser](src/modules/graphql-nginx-module/selection.zig)
  follows `operationName`, expands named and inline fragments and counts
  repeated spreads against `graphql_max_fields`. [Tests](tests/graphql)
  cover depth, width, aliases, input objects, exact introspection fields,
  comments, strings, ambiguity, cycles, missing fragments and parser limits.

- [x] **F05 · Prometheus — report latency by route** (2026-12-18).
  [Route metrics](src/modules/prometheus-nginx-module/README.md) support
  32 literal labels, with separate shared counters and latency buckets.
  Global totals stay available. [Two-worker tests](tests/prometheus/routes.test.js)
  reconcile totals, exclude scrapes and preserve label identity on reload.
  The duration calculation now uses the request start clock. A local
  80 ms backend measured 82 ms. Six 10,000-request keepalive runs per
  configuration on a debug build measured 13,616 requests/s without groups
  and 13,752 with groups. These are end-to-end rates within run noise.
  The exporter recorded 120,000 total and 60,000 grouped requests.

### Remaining feature work completed · 2026-12-18

- [x] **F06 · [Circuit breaker](src/modules/circuit-breaker-nginx-module)**
  accepts failure status codes and ranges. [Tests](tests/circuit-breaker)
  exercise 429, excluded 5xx responses, unchanged 5xx defaults and one
  half-open probe across workers.
- [x] **F07 · [Rate limiting](src/modules/ratelimit-nginx-module)**
  compares full keys and scopes up to 256 bytes and uses separate SHA-256
  digests for longer values. Equal index hashes do not merge budgets. [Tests](tests/ratelimit) cover 1 s through 24 h,
  Retry-After, rollover, capacity, key bounds and graceful reload.
- [x] **F08 · [Cache tags](src/modules/cache-tags-nginx-module) and
  [purge](src/modules/cache-purge-nginx-module)** share optional tag expiry
  and bounded slot reclamation. [Tests](tests/cache-purge) check refresh,
  capacity reuse and cross-worker lists and purge counts. Purging metadata
  continues to report `physical_cache_invalidated: false`.
- [x] **F09 · [Consul](src/modules/consul-nginx-module)** supports verified
  HTTPS for catalog, service and KV reads. [TLS tests](tests/consul/tls.test.js)
  cover private trust, name mismatch, untrusted and malformed roots and
  timeout. Dynamic upstream refresh retains its separate transport.
  The shared TLS wrapper now logs trust setup failures safely, and
  `nginz -t` propagates the nginx exit code.
- [x] **F10 · [Redis](src/modules/redis-nginx-module)** supports per-location
  connect, send and read timeouts and a variable key of 1–512 bytes.
  [Redis tests](tests/redis) cover URI and literal keys, missing variables,
  MGET and stalled AUTH. [njs](tests/njs/redis-subrequest.test.js)
  verifies exactly one increment on the selected key.
- [x] **F11 · [ACME](src/modules/acme-nginx-module)** reports `X-ACME-Step`
  and `Retry-After` and coalesces concurrent triggers per domain. The
  [two-worker mock](tests/acme/acme.test.js) holds one order through a
  reload and 12 overlapping triggers, then resumes after a 503 without
  a nonce. [Pebble](tests/acme/acme.container.test.js) verifies HTTP-01.
- [x] **F12 · [Worker events](src/modules/worker-events-nginx-module)**
  documents the existing exact `type` filter and reports `history_gap`
  for an exclusive cursor. [Ring tests](tests/worker-events/worker-events-phase2.test.js)
  cover combined filters, wrap, empty matches and fully escaped payloads.
  JSON rendering now runs after releasing the ring lock.

### Modules staying on their existing tracks

| Modules | Reason to defer further feature work |
|---|---|
| `healthcheck`, `dynamic-upstreams`, `upstream-balancer` | Active probes, asynchronous Consul refresh, journal restore and sticky selection exist. Verify peer lifetimes under churn and move health probes to event-driven I/O with certificate verification. |
| `jwt`, `oidc`, `waf`, `nftset` | Multiple key sources, discovery login, rule processing and kernel set policy already have substantial coverage. Keep transport, policy isolation and worker latency work ahead of more protocol variants. |
| `pgrest`, `wechatpay` | Follow the [pgrest parity plan](src/modules/pgrest-nginx-module/ROADMAP.md) and the payment, XPay and message-push suites. Preserve database and provider contracts. |
| `requestid`, `echoz`, `hello`, `njs` | Keep ID propagation and diagnostics focused. Hello is a reference module. The built-in QuickJS runtime already supports composition and shared dictionaries. |

### First batch verification · 2026-12-18

- `zig build test` passed. All 156 tests across the five affected suites
  passed on the final fixtures. The [full integration run](#remaining-s1-checklist-work-in-order)
  had no failures.
- Two workers handled 2,400 proxied requests during 120 managed membership
  replacements. After graceful reload, both new workers served generation
  120. A separate 2,400 mixed requests checked canary decisions, response
  projections and indexed validation errors over persistent connections
  before and after reload.
- The updated references in `../nginz-website` passed strict module
  validation, site tests and the production build. All 54 nginx examples
  passed `nginz -t` with local fixtures. Live checks verified the new
  example responses through the proxy.

### Closing an entry

Record the implementation commit, date and focused test paths when the batch
lands. Run `zig build test` and the relevant Bun suites. For shared state,
apply the [shared-memory checks](#shared-memory-proof-obligations). Update the
module README, website reference and example together. Verify examples with
`nginz -t` and check for nginx's explicit success message.

## Module README review

Reviewed all 26 module READMEs on 2026-12-18 against the exported directives,
handlers and regression suites. This queue supersedes the historical TODO
lists below. Prioritize incorrect results and worker availability, then
missing regression coverage, then measured performance and opt-in features.
A confirmed regression in any module takes precedence over the queue.

### Compatibility and test requirements

- Keep existing configuration syntax, defaults, valid inputs, status codes,
  response fields, identifiers and persisted formats working. Make new
  behavior opt-in when it changes an existing contract.
- Every feature needs automated tests for its new behavior and regression
  tests for the old path with the feature disabled. Preserve existing
  assertions. Include invalid inputs, inheritance and boundary values where
  applicable. A bug fix needs a reproducer and a note on the old behavior.
- For shared state, exercise at least two workers, capacity and graceful
  reload. For mutations, verify the side effect count at the backend.
  Run the [closing checks](#closing-an-entry) before checking off work.

### Priority 1 · Worker availability and correctness

1. [x] **[Health checks](src/modules/healthcheck-nginx-module/README.md)**. (2026-12-18)
   `37d6856` verifies peer identity and private trust. Timers drive DNS,
   connect, TLS and response reads under one deadline. [Transport tests](tests/healthcheck/transport.test.js)
   cover slow DNS, stalled reads and TLS failures on one worker. The
   [existing suite](tests/healthcheck/healthcheck.test.js) covers readiness and reload.
   `fbfd378` preserves local hosts aliases for probes, OIDC and Consul.
   [Transport unit tests](src/ngx/ngx_fetch.zig) cover alias lifetimes and framing.
2. [x] **[OIDC](src/modules/oidc-nginx-module/README.md)**. (2026-12-18)
   `0e831a6` shares pending discovery and JWKS per location and worker.
   [Refresh tests](tests/oidc/refresh.test.js) cover cancellation, TLS negatives,
   stalls and eight simultaneous unknown keys sharing one refresh.
   [Session tests](tests/oidc/oidc.test.js) retain the 1 MiB limit.
3. [x] **[Dynamic upstreams](src/modules/dynamic-upstreams-nginx-module/README.md)
   and [upstream balancer](src/modules/upstream-balancer-nginx-module/README.md)**. (2026-12-18)
   `6a9ecce` keeps pins until request cleanup, checks drains under the
   write lock and rejects stale membership PATCH with 409. [Two-worker tests](tests/dynamic-upstreams/lifetime.test.js)
   mix retries, client aborts, concurrent writes and reload. Retired pins
   return to zero. Activation lock samples on a debug build ranged from
   5–16 µs for two peers and 342–835 µs for 256. Allocation is unchanged.
   [Balancer tests](tests/upstream-balancer/upstream-balancer.test.js) retain slow-start gating.
4. [x] **[ACME](src/modules/acme-nginx-module/README.md)**. (2026-12-18)
   `fa0978c` commits complete replies before returning a step, publishes
   the first account key atomically and recovers dead worker claims.
   [Mock tests](tests/acme/acme.test.js) cover delayed bodies, cancellation,
   worker loss, two domains, capacity and one order through reload.
   [Pebble](tests/acme/acme.container.test.js) verified explicit renewal with new
   certificate bytes and unchanged keys. Scheduling stays external.

### Priority 2 · Integration and load coverage

5. [x] **[njs](src/modules/njs-nginx-module/README.md),
   [pgrest](src/modules/pgrest-nginx-module/README.md) and
   [Redis](src/modules/redis-nginx-module/README.md)**. (2026-12-18)
   `ca1e473` covers slow [mock SQL and Redis](tests/njs/combo-subrequest.test.js)
   with spilled bodies, one increment per request and cancellation.
   [Real PostgreSQL](tests/pgrest/pgrest.subrequest.container.test.js) committed each
   completed write once and rolled back the cancelled transaction.
   Keep the [pgrest plan](src/modules/pgrest-nginx-module/ROADMAP.md)
   for SQL parity. Defer Redis Cluster until routing and retry semantics
   preserve non-idempotent operations.
6. [x] **[Consul](src/modules/consul-nginx-module/README.md)**. (2026-12-18)
   `6a9ecce` adds opt-in verified TLS for membership. [Two-worker reload tests](tests/dynamic-upstreams/consul-tls.test.js)
   verify one refresh owner, retention on timeout, malformed replies and
   TLS failure, and removal on a valid empty catalog. Keep the [direct client](tests/consul)
   at one read per lookup. Defer TTL caching until callers specify an
   acceptable delay for ACL revocation and KV changes.
7. [x] **[nftset](src/modules/nftset-nginx-module/README.md) and
   [WAF](src/modules/waf-nginx-module/README.md)**. (2026-12-18)
   `ef04a8a` measures a 12 ms median single-worker wait with a
   [missing Netlink reply](tests/nftset/deadline.test.js) under both failure
   policies. [Native Docker coverage](tests/nftset/nftset.container.test.js)
   passed IPv6 and cache invalidation. The [WAF test](tests/waf/waf.test.js)
   mixed 576 lookups at 24 concurrency across two replacement workers and
   256 live bans. Observed p95 was 23 ms on a busy debug host.
   `4d572d4` fixes early shared-budget resets from a stale worker tick.
   The [unit regression](src/modules/nftset-nginx-module/ngx_http_nftset.zig)
   reproduced a fourth admission under a three-request budget.
   [Two-worker coverage](tests/nftset/nftset.test.js) checks continued denial.
8. [x] **[Worker events](src/modules/worker-events-nginx-module/README.md),
   [cache tags](src/modules/cache-tags-nginx-module/README.md) and
   [cache purge](src/modules/cache-purge-nginx-module/README.md)**. (2026-12-18)
   `ef04a8a` tests [two-worker churn](tests/cache-purge/cache-purge.test.js)
   across wrap, expiry and reload. 288 purge notifications gave 192 successes
   and 96 failed publications. With 12 membership updates the ring retained
   8 of 204 events and overwrote 196. Exact and prefix removals kept
   `physical_cache_invalidated=false`.
9. [x] **[JWT](src/modules/jwt-nginx-module/README.md) and
   [WeChat Pay](src/modules/wechatpay-nginx-module/README.md)**. (2026-12-18)
   `ef04a8a` covers [pending JWT lookups](tests/jwt/jwt-keyrequest.test.js)
   during key overlap and withdrawal, including algorithm mismatch.
   [Payment retries](tests/wechatpay/rollover.test.js) passed once in 24
   and stayed protected through key rotation. All 24 authenticated
   [message retries](tests/wechat-notify/notify.test.js) passed as intended.

### Priority 3 · Opt-in extensions and maintenance

10. [x] **[Circuit breaker](src/modules/circuit-breaker-nginx-module/README.md),
    [canary](src/modules/canary-nginx-module/README.md),
    [rate limiting](src/modules/ratelimit-nginx-module/README.md) and
    [Prometheus](src/modules/prometheus-nginx-module/README.md)**. (2026-12-18)
    `94a09ea` adds opt-in `prometheus_outcomes` with eleven fixed series.
    [Two-worker reconciliation](tests/prometheus/outcomes.test.js) exposed a
    null-pointer panic at circuit 65. Saturation now returns 503 and leaves
    the original 64 live. Tests cover 1,024 rate buckets, stable cohorts,
    [route limits](tests/prometheus/routes.test.js), reload and [one-second
    defaults](tests/ratelimit/ratelimit.test.js). Alternating six 10k-request
    runs per mode (debug, ab keep-alive, concurrency 1, all three policies)
    gave overlapping throughput ranges, medians 4,400/s off and 4,315/s on.
    `bd3a394` fixes an exporter callback private to each packaged object.
    The [image regression](tests/prometheus/packaged-policy.mjs) caught
    zero reported decisions for seven canary selections on `7f724c0`.
    Run it on each release image in addition to the monolithic tests.
11. [x] **[GraphQL](src/modules/graphql-nginx-module/README.md),
    [JSON Schema](src/modules/jsonschema-nginx-module/README.md) and
    [transform](src/modules/transform-nginx-module/README.md)**. (2026-12-18)
    `f3fdda9` exercises [mixed inspection](tests/graphql/bounds.test.js).
    768 requests took 0.27 worker CPU seconds with 16 KiB additional peak
    RSS after warmup. Configured limits select one operation while hard
    bounds apply to every definition. Keep uniform field cost until a
    resolver workload needs weights. Keep objects open by default and
    [unsupported keywords](tests/jsonschema/jsonschema.test.js) explicit
    until a required schema fails. Retain [single-path extraction](tests/transform/transform.test.js)
    and bounded buffering. Streaming needs a concrete large-document case
    and an error contract after headers have been sent.
12. [x] **[Hello](src/modules/hello-nginx-module/README.md),
    [echoz](src/modules/echoz-nginx-module/README.md) and
    [request ID](src/modules/requestid-nginx-module/README.md)**. (2026-12-18)
    `fff86c7` fixes [Hello](tests/hello/hello.test.js) type and length and
    [Echoz](tests/echoz/echoz.test.js) body-only filters advertising stale
    lengths. GET and HEAD tests check status, filters, empty HEAD bodies,
    [request ID](tests/requestid/requestid.test.js) boundaries and UUID4
    fallback. POST and SSI behavior remain covered.

### Priority 1–3 verification · 2026-12-18

All twelve entries above are closed. Entries 4, 5, 6 and 11 also identified
[seven possible extensions](#deferred-module-enhancements) for later review.

- `zig build test` passed 113 build steps and 348 tests. The final
  `WECHAT_NOTIFY_BENCHMARK=1 bun test --timeout 20000` run passed all
  1,690 tests across 73 files, including the native nftables fixture.
  `44e3eb4` checks TLS recovery and removal separately and waits for
  log-phase counters to reach exact deltas without repeating traffic.
- The productize local build used nginz `6faf323`, nginz-token `9862099`
  and nginz-productize `39bbdaf` with Zig 0.17.1. A temporary script
  copy used local Docker without sudo, served only the Git mirrors on
  loopback and deferred build arguments to share compiled layers.
  Changes after `6faf323` are tests and documentation only.
- All six local Debian and Alpine images passed `nginx -t`, 52 productize
  smoke tests each and the packaged policy, local alias and HEAD checks.
  The standard images omit nftset. Use the Linux source build for it.
- Website `aa59d9b` passed strict module validation, 38 tests, 54
  configuration examples and 2,070 internal links. Cloudflare Pages
  deployment `09d6bfc7` serves the updated static site.

### Deferred module enhancements

These proposals sit outside the completed reinforcement ledger. Each link
describes the current behavior, the decision still needed and the regression
tests a future implementation would have to pass. The entry numbers refer
to the README review above.

| Entry | Module and proposal | When to revisit |
|---|---|---|
| 4 | [ACME automatic renewal scheduling](src/modules/acme-nginx-module/README.md#automatic-renewal-scheduling) | An operator needs nginx to own renewal timing and can specify who verifies and activates the replacement certificate. |
| 5 | [Redis Cluster routing](src/modules/redis-nginx-module/README.md#redis-cluster-routing) | A deployment needs slot routing and has defined how to handle redirects, keys in different slots and writes with lost replies. |
| 5 | [pgrest SQL and PostgREST parity](src/modules/pgrest-nginx-module/README.md#postgrest-query-and-transaction-parity) | A reproducible request differs from PostgREST 16.4. Track individual cases in the [pgrest plan](src/modules/pgrest-nginx-module/ROADMAP.md). |
| 6 | [Consul TTL caching for direct reads](src/modules/consul-nginx-module/README.md#ttl-caching-for-direct-reads) | Callers can specify the maximum delay they can tolerate before a KV change or ACL revocation takes effect. |
| 11 | [GraphQL weighted field costs](src/modules/graphql-nginx-module/README.md#weighted-field-costs) | Measurements show that operations with similar field counts impose materially different resolver costs. |
| 11 | [Additional JSON Schema keywords](src/modules/jsonschema-nginx-module/README.md#additional-schema-keywords) | A required schema cannot be expressed with the current subset and its evaluation cost can be bounded. |
| 11 | [Streaming JSON projection](src/modules/transform-nginx-module/README.md#streaming-json-projection) | A real response exceeds the buffering budget and the caller can specify acceptable behavior for errors after headers are sent. |

### Earlier notes resolved during review

- Dynamic upstreams already have nonblocking Consul refresh, journal
  restore, drain and PATCH. The read client and refresh adapter have
  independent transports. Redis ACL AUTH, request-ID validation and
  transform projections already exist.
- The previous njs duplicate-effect report has a passing soak. Retain its
  regression coverage. The worker-events type filter also predates F12.
- The README for ACME listed two unimplemented settings. Use `acme_server`
  for staging and monitor expiry externally. `echoz_status` takes both a
  status and a reason. The WAF 8 KiB body bound is configurable.

## Original platform plan

The following plan records the original build order. Several items, including
njs integration and the upstream modules, have since shipped in the tree.
Use the [feature ledger](#existing-module-feature-ledger) for current priorities.

### Module base at planning time

The existing modules already cover a good foundation:

- security/auth: `jwt`, `oidc`, `waf`, `acme`, `jsonschema`
- traffic: `healthcheck`, `canary`, `ratelimit`, `requestid`, `circuit-breaker`
- data/upstream: `pgrest`, `redis`, `consul`
- processing/edge: `graphql`, `transform`, `cache-tags`, `prometheus`

That means the next modules should focus less on isolated point features and more on **platform-enabling gaps**.

## Original platform priorities

### 1. HTTP njs hook module

First priority in the original plan.

Goal:

- expose request/response lifecycle hooks to the existing njs+QuickJS runtime
- make scripting useful for access/content/header/body filter style policies
- provide a stable native bridge instead of pushing logic into ad hoc modules

Why first:

- biggest OpenResty-equivalent gap now
- multiplies the value of existing modules
- enables fast policy/prototype work without adding a second scripting ecosystem

### 2. Shared dict / key-value module

Goal:

- provide cheap worker/shared state for counters, flags, caches, sticky keys, sessions, feature gates

Why next:

- required for serious programmable edge behavior
- pairs naturally with njs hooks
- useful for WAF, ratelimit, canary, auth, and circuit breaker logic

### 3. Upstream balancer / policy module

Goal:

- dynamic backend selection
- retry/failover policy
- weighted routing
- sticky-ish policies and metadata-aware balancing

Why next:

- strong commercial-nginx value
- complements `consul`, `healthcheck`, `canary`, and `circuit-breaker`

### 4. Subrequest / internal fetch composition module

Goal:

- enable internal request composition for auth, enrichment, policy checks, and gateway chaining

Why:

- very high leverage for OpenResty-style app composition
- useful for authz, service discovery, and edge orchestration

### 5. Programmable cache / cache policy module

Goal:

- richer cache keys
- purge controls
- stale policy
- policy-driven cache behavior

Why:

- major gateway/commercial feature area
- more substantial than `cache-tags` alone

### 6. Geo / IP intelligence module

Goal:

- country / ASN / IP intelligence lookups
- tagging for routing, WAF, and access policy

Why:

- useful for both gateway and security stacks
- integrates naturally with WAF and traffic modules

### 7. Policy / authz engine module

Goal:

- centralized authorization and policy evaluation
- pair with JWT/OIDC and subrequests

Why:

- important for API gateway and zero-trust scenarios
- can be native, njs-backed, or hybrid

### 8. Stream/TCP policy modules

Goal:

- extend beyond HTTP into stream-level traffic control and observability

Why:

- necessary for real commercial-nginx parity ambitions
- should come after the HTTP programmable platform is stronger

## Suggested build order

If choosing the most pragmatic next three:

1. **HTTP njs hook module**
2. **shared dict / key-value module**
3. **upstream balancer / policy module**

This sequence gives the best compound payoff:

- programmable edge behavior
- shared state
- dynamic traffic policy

Together, those move Nginz much closer to both OpenResty-style flexibility and commercial-nginx-style gateway strength.

## Milestone 2

Milestone 2 turns the current roadmap analysis into a concrete scaffold-and-design pass for the next native platform modules.

### Sprint 1 - upstream foundation

1. **Upstream balancer + sticky scaffold**
   - native Zig module scaffolded in-tree
   - directive surface and README design documented
   - positioned as the peer-lifecycle foundation for later dynamic upstream work

2. **Dynamic upstreams scaffold**
   - separate module from balancer work
   - placeholder API surface and design documented
   - explicitly dependent on the upstream balancer foundation rather than treated as parallel first implementation work

### Sprint 2 - coordination and cache control

3. **Worker event bus scaffold**
   - native shared-memory/event primitive planned for cross-worker signaling
   - intended to support njs integration, cache invalidation fanout, and runtime coordination

4. **Selective cache-purge API scaffold**
   - operator-facing cache invalidation surface
   - positioned as complementary to `cache-tags`, not a replacement for it

### Existing module scope adjustment

5. **Healthcheck roadmap update**
   - active HTTP checks already exist and should be treated as implemented scope
   - the next milestone work is upstream-keyed health state, peer marking, and later slow-start/recovery behavior

### Milestone 2 exclusions

- **VTS** remains deferred for now because `prometheus` already covers most immediate observability needs.
- **REST runtime API** remains an **njs/productization** target, not a new Zig module in this milestone.

### Milestone 2 deliverable shape

The goal of this milestone is not full feature completion. The goal is to land:

- repo-consistent module directories under `src/modules/`
- detailed README designs and directive plans
- skeleton Zig modules wired into build/package/module registration paths
- a corrected healthcheck roadmap that reflects active checks already being present

## What to avoid

- do **not** start a parallel Lua ecosystem
- do **not** add modules that duplicate built-in nginx controls without clear product value
- do **not** prioritize isolated feature modules over platform-enabling modules now

## Near-term heuristic

For the next module choice, prefer modules that satisfy at least two of these:

- unlock other modules
- expose reusable platform primitives
- improve gateway programmability
- improve traffic control depth
- close a recognizable commercial nginx / OpenResty gap

## Detailed discussion

### njs / QuickJS platform work

This needs a clarification.

Nginz already builds in **njs** with a **QuickJS** engine path. That means the project does **not** need a second scripting ecosystem, and it should not spend roadmap energy inventing a Lua-equivalent runtime story from scratch.

The practical gap is not “how do we add scripting?” The practical gap is:

- how do we make the existing **njs + QuickJS** path a **first-class nginz feature**,
- how do we package and test it well,
- and how do we expose nginz-native capabilities to it cleanly.

#### What njs already gives us

The existing nginx njs surface is already substantial:

- HTTP request/response objects
- body and header filter hooks
- subrequests
- `ngx.fetch()`
- variables access
- timers
- filesystem helpers
- `ngx.shared`
- stream session APIs
- periodic handlers

So the roadmap should **assume these primitives exist** and avoid duplicating them in another module.

#### What nginz still needs around njs

The missing work is mostly platformization and integration:

1. **First-class packaging and documentation**
   - clear setup story
   - example configs and scripts
   - install/package flow
   - explicit support matrix for HTTP and stream usage

2. **Strong integration testing**
   - checked-in njs examples
   - Bun/integration coverage for request handlers, filters, subrequests, shared dict usage, and fetch flows
   - confidence that the built-in njs story is stable across nginz releases

3. **Native-to-JS bridge design**
   - expose nginz-native module capabilities to the scripting layer in a deliberate way
   - especially where raw nginx/njs primitives are too low-level or awkward

4. **Operational developer experience**
   - logging/debugging guidance
   - conventions for file layout and deployment
   - QuickJS/njs compatibility notes
   - performance and safety guidance for edge scripting

#### The pragmatic first target

So the revised “first target” is:

> **Make njs a first-class nginz platform feature.**

That means:

- no new scripting language runtime
- no Lua detour
- no duplicate programmable surface

Instead, it means making the existing njs path feel like a supported product capability rather than an embedded component hidden in the build.

#### What should follow after that

Once njs is productized properly, the next modules should focus on the places where native Zig modules and scripting can complement each other:

- upstream/balancer policy
- geo/IP intelligence
- policy/authz
- programmable cache behavior
- stream/TCP policy modules

Those are stronger roadmap targets than “build another scripting module,” because they produce platform primitives that njs can orchestrate rather than compete with.

### Candidate njs-first modules

If nginz wants an OpenResty-like programmable ecosystem around the existing njs+QuickJS runtime, the next step is not a new runtime. The next step is to implement a few **real modules or module packs in njs** and let that shape the platform boundary.

Good candidates:

#### 1. Response templating / lightweight rendering module

Use njs for:

- HTML / text / JSON templating
- edge-rendered fragments
- lightweight dynamic responses

Why this is a good fit:

- content logic is script-friendly
- low-risk compared with deep request-processing engines
- easy to demonstrate and package

#### 2. Policy / authorization module

Use njs for:

- path / method / header policy logic
- JWT / OIDC claim-to-policy decisions
- custom access decisions and response shaping

Why this is a good fit:

- heavy on branching and business logic
- complements native auth primitives rather than replacing them
- a natural “programmable gateway” use case

#### 3. Edge workflow / orchestration module

Use njs for:

- subrequest orchestration
- `ngx.fetch()`-driven enrichment
- combining internal and external results
- auth / enrichment / routing workflows

Why this is a good fit:

- this is exactly where scripting is strongest
- awkward to keep building as one-off native modules

#### 4. Feature flag / experimentation module

Use njs for:

- rollout decisions
- flag evaluation
- A/B assignment logic
- dynamic request bucketing

Why this is a good fit:

- logic-heavy, not parser-heavy
- pairs well with canary, request id, and shared state

#### 5. Custom response/body transform module

Use njs for:

- response shaping
- field masking
- conditional JSON mutation
- application-specific rewrites

Why this is a good fit:

- similar to common OpenResty scripting patterns
- complements the native `transform` module with custom policy logic

#### 6. Webhook / protocol glue module

Use njs for:

- request signing
- callback verification
- remote API glue
- lightweight protocol adaptation

Why this is a good fit:

- these integrations are often awkward, fast-changing, and script-friendly

### What should stay native

The njs layer should not become the default place for every feature.

Keep these native in Zig:

- WAF core detection and parser engine
- rate limit primitives
- shared-memory data structures
- upstream balancer internals
- deep stream / TCP processing
- performance-critical parsers, scanners, and scoring engines

Reason:

- performance
- memory control
- safety and determinism
- lower-level nginx integration

### Native vs njs boundary

The intended model should be:

- **native Zig modules** provide primitives, engines, and performance-sensitive integrations
- **njs modules** provide orchestration, policy logic, product customization, and glue code

That is the right analogue to the OpenResty ecosystem:

- not “replace the server with scripts”
- but “use scripts as the composition and customization layer on top of strong native primitives”

### Distribution story

An opm-like distribution layer may make sense later, but it should not be the first step.

Recommended order:

1. ship a few good njs-first modules
2. define file layout and packaging conventions
3. define import / dependency conventions
4. only then consider a lightweight registry / installer workflow

The platform value comes from having good reusable modules first, not from building a package manager before there is an ecosystem worth packaging.

## Whole-Module Engineering Audit — 2026-07-12

### Scope and confidence

This pass reviewed all 26 directories under `src/modules`, from the small synchronous modules through the shared-memory, asynchronous upstream, cryptographic, and database modules. The baseline revision was `ca4841d` (`zones`), whose fix establishes an important rule: an `ngx_shm_zone_t *` stored in a process global is a descriptor owned by one nginx configuration cycle, not permanent module-owned state. Every active cycle must register/rebind its zones, and removing a directive must clear or replace every cycle-owned global reference.

`zig build test` passes. The full `bun test` run reports 1,129 passing and four failing tests: the real Redis and PostgreSQL container suites cannot start because their named containers are absent, while two njs combo-subrequest cases fail even in an isolated rerun (duplicate INCR side effect and a connection reset). Passing happy-path tests do not discharge the findings below, which require capacity exhaustion, configuration removal on reload, oversized/malicious upstream data, TLS failure, client abort, or concurrent cross-worker mutation. Each module README contains the detailed verdict and required proof.

### Severity and scheduling decision

- **S0 — release blocker:** memory-safety/lifetime defects, authentication or PKI transport bypass, or deterministic cross-policy/cross-backend state aliasing. Fix and add a regression proof before feature releases.
- **S1 — high:** bounded-input, policy-isolation, capacity, failure-mode, or availability defects that can deny service or weaken a control under realistic stress. Fix immediately after S0, before performance work.
- **S2 — medium:** contention, avoidable allocation/copying, and observability gaps where correctness is preserved. Optimize only after S0/S1 invariants are proven.
- **S3 — low/feature:** protocol breadth, richer syntax, and product gaps. Schedule last.

This ordering is deliberate: **robustness first, performance second, feature gaps last**. A fast shared-memory primitive with an unclear owner, scope, capacity failure, or reload lifetime is not acceptable foundation work.

### Audit disposition by module (easy to hard)

| Module | Decision | Principal issue or proof |
|---|---|---|
| `hello` | pass / S3 cleanup | synchronous request-pool-only code; improve response metadata |
| `canary` | S1 fixed | checked entropy, strict percentage parsing, explicit zero override |
| `requestid` | S1 fixed | checked entropy and bounded visible-ASCII propagated IDs |
| `transform` | S1 buffering fixed | known-length 1 MiB default bound, consumed memory/file buffers, exact JSON media type; streaming remains deferred |
| `prometheus` | S2 contention fixed | reload-safe shared zone; mutex-free atomic log-path counters with documented snapshot semantics |
| `circuit-breaker` | S0/S1 core fixed | saturation fails closed without aliasing; single-probe recovery/reload proof; admission and store-pressure telemetry |
| `cache-tags` | S1 capacity/reload fixed | bounded rejection counters, full-table listing, and saturated-store graceful-reload proof |
| `ratelimit` | S1 capacity/reload fixed | live windows never evicted; saturation/reclaim counters and two-worker reload proof; collision handling completed in F07 |
| `graphql` | S1 heuristic fixed | bounded body/temp-file policy plus bounded fragment expansion and field budgets in F04 |
| `jsonschema` | S1 semantics fixed | unsupported vocabulary rejects config; bounded body/temp-file and exact JSON media policy added |
| `echoz` | S0 fixed | lifetime-ordered null checks plus worker-survival regression |
| `worker-events` | S0/S1 fixed | cycle registry, named native bindings, acknowledged append/overwrite/failure results, and two-worker full-ring reload proof |
| `cache-purge` | S1 fixed | hard cache-tags dependency, safe event lifetime, named binding, saturated-store reload proof, and publish acknowledgement |
| `consul` | S0/S1 core fixed | checked builders plus strict bounded Content-Length/chunked framing and split-read proof |
| `redis` | S0/S1 core fixed | bounded RESP/JSON handling; exact-limit frame fits configured upstream buffer |
| `wechatpay` | S0/S1 core fixed | verified TLS, fail-closed replay capacity, and fixed/chunked request/upstream body bounds |
| `oidc` | S0/S1 policy fixed | verified HTTPS and bounds; mandatory constant-time state/nonce validation and oversized-metadata proof; evented fetch is deferred |
| `jwt` | S0 fixed | exact key algorithm and strict multi-key `kid` selection enforced |
| `nftset` | S1 availability bounded | shared zones are cycle-safe; synchronous Netlink receives have a strict 10 ms budget |
| `healthcheck` | S0 fixed / S1 | cycle globals fully reset; verified, event-driven probe I/O remains |
| `upstream-balancer` | S0 fixed / proof | idempotent request cleanup and init-failure unpin added; stress proof remains |
| `dynamic-upstreams` | S0 fixed / proof | traversals pin snapshots and drain readers lock; stress/reload proof remains |
| `waf` | S1 capacity/reload fixed | policy-scoped reputation, explicit body limit, live-entry-preserving saturation counters, and two-worker reload proof |
| `acme` | S0/S1 core fixed | private-CA issuance plus negative TLS proof; no-eviction fixed stores and cross-worker saturation/reload |
| `njs` | S0 cleared / soak | composition passes 17/17 and 170/170 repeated after Redis/pgrest fixes |
| `pgrest` | S0/S1 core fixed | isolated per-worker pools with saturation/reload proof; oversized serialization fails as controlled 502 |

### S0 fix program

#### 1. Stop worker corruption and unsafe parsing

Fix `echoz`, `consul`, and `redis` first because they have direct worker-safety failure paths. Introduce checked builders/parsers with explicit maximums and controlled HTTP errors. Verification must include boundary-minus-one/boundary/boundary-plus-one, integer overflow, fragmented input, temp-file bodies where applicable, malformed peer data, and a follow-up request proving the worker survived.

#### 2. Restore authentication and PKI transport guarantees

Enable CA and hostname verification by default in `oidc`, `acme`, and `wechatpay`; insecure test trust must require explicit test-only configuration. Enforce WeChat Pay timestamp/replay policy. In `jwt`, require exact algorithm/key matching and a strict `kid` policy. Negative tests must cover untrusted CA, hostname mismatch, expired/not-yet-valid certificate, algorithm substitution, wrong curve/key type, missing/unknown `kid`, and replay.

#### 3. Make scope, capacity, and reload ownership explicit

- `circuit-breaker`: never return another key's entry on exhaustion; use a keyed store or fail conservatively with saturation telemetry.
- `worker-events`: remove the last-created default-zone dependency; consumers bind a named zone in current-cycle configuration.
- `healthcheck`: move service-probe/event settings into cycle configuration or reset/copy all globals in preconfiguration; no pointer into a retired pool may reach a worker timer.
- `pgrest`: create per-worker pools keyed by backend/configuration identity rather than a singleton.

Required reload matrix for every module owning cycle state: unchanged config, changed value, added directive, removed directive, failed reload followed by continued old-worker service, repeated successful reloads, and graceful old-worker exit.

#### 4. Close dynamic peer lifetime races

Treat `dynamic-upstreams` and `upstream-balancer` as one correctness unit. Every snapshot traversal must pin a generation; every pin must have an idempotent request-pool cleanup backstop; drain state must be immutable/versioned or read under synchronization. Stress proof must run simultaneous traffic, PUT/PATCH/drain/undrain, retries, client aborts, no-eligible-peer cases, reloads, and slab pressure while asserting that retired generations are reclaimed.

#### 5. Diagnose the njs composition crash and duplicate side effect

Run `tests/njs/combo-subrequest.test.js` with preserved nginx logs, worker exit status, and core/sanitizer evidence. Determine whether a subrequest is being executed twice, a Redis response is being replayed, or pgrest/njs request finalization is corrupting the parent lifecycle. The acceptance proof is deterministic single execution of non-idempotent subrequests, no connection reset, and repeated multi-worker runs under the same composition graph.

### Shared-memory proof obligations

No SHM module is considered complete until its README/tests answer all of these:

1. **Owner/tag:** which module tag owns the zone, and can another module safely retrieve it?
2. **Cycle binding:** where is the current cycle's descriptor registered and rebound? What happens when configuration removes it?
3. **Data lifetime:** which bytes live in slab memory, cycle pools, request pools, worker globals, or stack storage?
4. **Scope key:** are entries global, server-, location-, upstream-, policy-, or tenant-scoped? Is that scope encoded in the key rather than implied by call site?
5. **Synchronization:** which lock/atomic protocol protects every field and compound invariant? Release/acquire on a count does not legalize concurrent non-atomic mutation of the entries it counts.
6. **Capacity:** what happens at full capacity? Never alias an unrelated key, silently reset a security budget, or truncate identity.
7. **Failure mode:** does allocation/lookup/lock/dependency failure fail open, fail closed, reject configuration, or return an operational error? The choice must be explicit and observable.
8. **Reload proof:** do unchanged/changed/removed zones preserve only intended data, with no old descriptor or config-pool pointer retained?
9. **Cross-worker proof:** do at least two workers observe the same committed state without half-written entries or stale local caches?
10. **Observability:** expose saturation, eviction, truncation, dropped events, allocation failure, and last error without requiring debug logs.

### S1 robustness program

### Remaining S1 checklist (work in order)

- [x] Give `healthcheck` an explicit worker-events zone binding and remove its default-zone routing.
- [x] Surface named worker-events publish-result/drop acknowledgement for native publishers; cache-purge reports append/overwrite/failure counts.
- [x] Expose WAF shared-table saturation counters and prove a full two-worker table preserves active bans through graceful reload. (Body processing is bounded by `waf_body_max_size`.)
- [x] Prove cache-tags/cache-purge saturated shared metadata and rejection counters survive graceful reload. Physical cache eviction is explicitly out of scope, and responses declare metadata-only purge semantics.
- [x] Add ratelimit and worker-events capacity/reload/cross-worker stress matrices.
- [x] Add circuit-breaker recovery/reload, WeChat Pay replay-capacity, ACME fixed-store, and pgrest backend-registry boundary proofs.
- [x] Add ACME cross-worker saturation/reload integration proof.
- [x] Add pgrest cross-worker saturation/reload integration proof with clean per-worker registry lifecycle.
- [x] Add circuit-breaker admission/count/capacity telemetry without changing its shared-memory ABI.
- [x] Add OIDC oversized-metadata negative proof.
- [x] Add WeChat Pay request/upstream body bounds, including chunked framing and explicit 413/502 behavior.
- [x] Add applicable TLS negative matrices: live private-CA trust, untrusted CA, hostname mismatch, and malformed trust material. Certificate lifetime remains enforced by the verified OpenSSL path.
- [x] Finish bounded framing for Consul/Redis/pgrest and enforce a strict 10 ms per-receive nftset Netlink worker budget.
- [x] Run the final `bun test` suite after the focused checks. On 2026-12-18,
  1,649 tests passed across 63 files with no failures. The opt-in WeChat
  notification timing comparison was skipped (`WECHAT_NOTIFY_BENCHMARK`).

After S0 is green:

1. Bound body/filter/parser work in `transform`, `graphql`, `jsonschema`, and WAF; define temp-file and unsupported-syntax behavior.
2. Make WAF reputation scope explicit and test conflicting location policies.
3. Make cache-tags identities non-truncating and cache-purge dependencies/physical invalidation semantics honest.
4. Define conservative capacity policy for ratelimit and add saturation metrics.
5. Make canary/requestid entropy and configuration failures explicit.
6. Bound nftset's synchronous Netlink latency or move it off the request path.
7. Turn silent configured-resource omissions (healthcheck caps, optional native dependencies) into config errors or explicit degraded states.

### S2 performance program

Only after the robustness suite passes:

- replace Prometheus request-path mutex serialization with documented atomic/snapshot semantics;
- reduce WAF and nftset lock hold times without weakening compound invariants;
- make transform/Consul/Redis/pgrest response processing streaming or bounded-chunk where semantics allow;
- shard or index fixed shared tables only after scope/capacity behavior is correct;
- benchmark pgrest per-backend pools and serializers after pool isolation, not before;
- benchmark dynamic peer selection under generation churn and verify reclamation counters alongside latency.

Performance acceptance must include correctness counters (drops, evictions, active/retired generations, pool ownership), not throughput alone.

S2 progress:

- [x] Replace Prometheus request-path mutex serialization with atomic counters and exact multi-worker update proof.
- [x] Reduce WAF and nftset shared-lock hold times without weakening compound invariants; add hash-started collision-safe nftset probing.
- [x] Remove Redis's avoidable pre-render payload copies; pgrest already renders directly to its nginx output buffer, while transform/Consul representation changes remain semantic copies.
- [x] Benchmark pgrest's pool envelope and dynamic peer selection under churn with correctness gates; retain conservative defaults where higher concurrency only increases tail latency.

### S3 feature decisions

Defer new rule syntax, new GraphQL/JSON Schema vocabulary, additional Redis/Consul operations, broader JWT algorithms, richer ACME automation, and new native modules until S0 and S1 are closed. The existing njs platform remains the preferred place for fast-changing orchestration and glue. Feature work may proceed only when it does not expand an unaudited lifetime, parser, or shared-state surface.
