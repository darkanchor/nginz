## Nginz

nginz is a `nginx` module writer. It allows one to write nginx modules in `zig`. so far it 
is based on official nginx release 1.30.7 and requires Zig 0.17.x. nginz is tested with linux only.

A companion project [nginz-njs](https://github.com/kaiwu/nginz-njs) provides the scripted
Gleam/njs composition layer on top of the native primitives exposed here. It currently ships
reusable modules such as `http_client`, `authz`, `workflow`, `feature_flags`, `session`,
`mlcache`, `response_transform`, `webhook`, `metrics`, and `request_tracing`, keeping policy,
orchestration, response shaping, experimentation, and observability in the scripted layer while
leaving hot-path primitives and deep nginx integration native.

The typical nginz workflow is following: 

```
$ git submodule init
$ git submodule update
$ rm -rf .zig-cache zig-out submodules/nginx/objs # might needed for a fresh build
$ zig build
$ zig build test
$ bun test
```

If the default `zig` is outside the 0.17.x series, select a compatible test toolchain with
`ZIG=/path/to/zig-x86_64-linux-0.17.0/zig bun test`.

### Build strategy

Use Debug for development and ReleaseSafe for optimized builds with Zig 0.17.x:

| Command | Use case | Notes |
|---------|----------|-------|
| `zig build` | Development | Debug mode, fastest compile, safety checks on |
| `zig build -Doptimize=ReleaseSafe` | Release | Recommended optimized build with safety checks on |

The build preserves the selected optimization mode for all Zig modules and C
libraries. The Zig 0.16 workaround that downgraded ReleaseSafe to ReleaseSmall
has been removed.

QuickJS uses typed allocator callbacks through its generic DynBuf interface.
Its C build disables only the function-signature sanitizer for those casts;
njs disables the same callback check for nginx pool callbacks and the C
float-to-integer conversion check for its key-index
fast path, which casts nonnumeric keys before checking their range. ReleaseSafe
and the remaining C/Zig safety checks stay enabled. The QuickJS startup, HTTP,
standard-library, and subrequest paths are covered by `tests/njs/`.

Nginx development requires some system library dependencies, which shall be addressed first.
A Dockerfile is provided as reference so that one can build their own dev image.

### Integration test isolation

Bun assigns loopback ports to the test server and its mocks. The port numbers
in checked-in nginx configurations identify fixtures. The harness writes a
private copy next to the source configuration so relative imports still work.
It stores logs and test data under `tests/<module>/runtime-*` and removes them
during teardown. Set `KEEP_LOGS=1` to keep the files for debugging.

The harness stops only the server process group it starts. Tests that need
a refused connection reserve a TCP port without listening. The pgrest timeout
case accepts the connection locally and leaves startup unanswered.

### Container tests

The suites use local Docker access, with `sudo -n docker` as a fallback.
Missing optional services or local fixture images produce visible skips.
A failure after setup begins fails the test.

**Redis** uses a fresh container on a Docker-assigned loopback port. If the
local `redis:8.6.2-trixie` tag is missing, the suite can use the image ID of
an existing `redis-nginz-test` container, including images from mirrors.
That container and its data stay untouched. Set `REDIS_TEST_IMAGE` to
select a specific local image and bypass automatic discovery.

**ACME** runs Pebble and its challenge service in a shared container network
namespace on a local Docker bridge. HTTP-01 validation reaches the test server
through an IPv4 bridge gateway on the host. Set `ACME_TEST_NETWORK` to select
a local bridge other than the default `bridge`. Use `ACME_TEST_PEBBLE_IMAGE` and
`ACME_TEST_CHALLENGE_IMAGE` to select local image versions or mirrors.

To prepare the default Redis and ACME images, run

```bash
docker pull redis:8.6.2-trixie
docker pull ghcr.io/letsencrypt/pebble:latest
docker pull ghcr.io/letsencrypt/pebble-challtestsrv:latest
```

**pgrest** discovers a disposable PostgreSQL fixture and creates its own
databases and roles. See [pgrest prerequisites](tests/pgrest/README.md)
for endpoint overrides and optional PostgREST coverage. For a local fixture,
Docker can choose a free loopback port.

```bash
docker run -d --name pgrest-nginz-test -p 127.0.0.1::5432 -e POSTGRES_HOST_AUTH_METHOD=trust postgres:18.1-trixie
```

**nftset** builds a test image on first use, which requires network access
for build dependencies. It selects Zig for the container architecture and
runs with `NET_ADMIN` and `NET_RAW` inside an isolated network namespace.
The host nftables rules remain unchanged.

> [!NOTE]
> The SSL zig bindings are generated with `OpenSSL 3`.

> [!CAUTION]
> Many nginx structs have variable sizes depending on compile-time features. The Zig bindings in
> `ngx.zig` must match the exact configure flags used above. After upgrading the nginx submodule,
> run `zig build check-layout` to verify C and Zig struct layouts match. Mismatches are typically
> caused by `spare` array sizes in `ngx.zig` not being adjusted when nginx adds new conditional
> fields that consume `NGX_COMPAT_BEGIN` slots.

To ease the development. A `nginz` binary is built as an artifact along with the module objects.
It is a nginx wrapper, built with

```
./auto/configure \
    --with-compat \
    --with-file-aio \
    --with-threads \
    --with-http_ssl_module \
    --with-http_xslt_module \
    --with-http_v2_module \
    --with-http_v3_module \
    --with-stream \
    --with-stream_realip_module \
    --with-stream_ssl_module \
    --with-stream_ssl_preread_module \
    --with-debug
```

nginz also has built-in `ngx_http_js_module` with quickjs engine.

For the higher-level product and module direction, see [ROADMAP.md](ROADMAP.md) and notes under `docs/`.

A module `echoz` is provided as an example, it is a tribute to @[agentzh][2] and his [echo][1] module. `echoz`
so far is a simplified version of `echo` and it misses some of the directives.

By all means, deploy the module objects with your own binary building toolchains.

## Integrating Modules with Stock Nginx at runtime

nginz also supports building each module as a standalone `.so` file that nginx can load at runtime via `load_module`. Dynamic modules avoid recompiling nginx — they are linked into a running instance by adding a `load_module` directive to `nginx.conf`.

### Building Dynamic Modules

```bash
# Build .so files signed for nginz (default signature)
zig build dynmod

# Build .so files signed for a separately-built stock nginx
zig build dynmod -Dnginx-src=/path/to/nginx-source
```

Output is written to `zig-out/dynmod/`:

```
zig-out/dynmod/
  echoz/
    ngx_http_echoz_module.so
  jwt/
    ngx_http_jwt_module.so
  ...
```

### Using with Nginx

```nginx
# nginx.conf
load_module /path/to/nginz/zig-out/dynmod/echoz/ngx_http_echoz_module.so;
load_module /path/to/nginz/zig-out/dynmod/jwt/ngx_http_jwt_module.so;
```

### Module Load Order

`load_module` directives are processed top-to-bottom before nginx initialises any module. Several nginz modules depend on other nginz modules being present at nginx init/config time, so the dependent module must appear **after** the one it relies on.

For a local `zig build dynmod`, the files live under `zig-out/dynmod/<module>/...`. Product images such as `darkanchor/nginx:*` flatten the same `.so` files into `/usr/lib/nginx/modules/nginz/`.

The `upstream-balancer` / `dynamic-upstreams` pair remains two separate `.so` files. Their old circular load-time dependency was removed by moving drain checks behind the runtime `PeerSourceVTable` handoff registered through `upstream_balancer_register_peer_source()`. In other words, the remaining ordering rules below are nginx module initialisation rules, not ELF link-order workarounds, and no merged `.so` is required.

Required ordering constraints:

| Module | Must be loaded after |
|--------|----------------------|
| `healthcheck` | `worker-events` |
| `cache-purge` | `cache-tags`, `worker-events` |
| `upstream-balancer` | `healthcheck` |
| `dynamic-upstreams` | `worker-events`, `healthcheck`, `upstream-balancer`, `consul` |

Filter modules (`echoz`, `wechatpay`, `oidc`, `requestid`, `cache-tags`, `transform`) are ordered relative to nginx's built-in header/body filters by the sequence of `load_module` lines. Place them after all non-filter modules.

A safe full ordering for `nginx.conf`:

```nginx
load_module /usr/lib/nginx/modules/nginz/ngx_http_worker_events_module.so;
load_module /usr/lib/nginx/modules/nginz/ngx_http_healthcheck_module.so;
load_module /usr/lib/nginx/modules/nginz/ngx_http_cache_tags_module.so;      # filter
load_module /usr/lib/nginx/modules/nginz/ngx_http_cache_purge_module.so;
load_module /usr/lib/nginx/modules/nginz/ngx_http_consul_module.so;
load_module /usr/lib/nginx/modules/nginz/ngx_http_upstream_balancer_module.so;
load_module /usr/lib/nginx/modules/nginz/ngx_http_dynamic_upstreams_module.so;
# ... remaining standalone modules in any order
```

If you are loading directly from `zig-out/dynmod/`, keep the same relative order and substitute the local file paths.

### Signature Compatibility

nginx enforces a strict `NGX_MODULE_SIGNATURE` check when loading dynamic modules. The signature encodes the nginx version, compile-time feature flags, and struct layout. A `.so` built with the wrong signature will be rejected at startup.

- **Default** (`zig build dynmod`): uses nginz's own signature — works with the bundled `nginz` binary.
- **`-Dnginx-src`** (`zig build dynmod -Dnginx-src=/path/to/nginx`): compiles a small C probe against the target nginx's `objs/` directory to extract the correct signature automatically. The target nginx must have been previously configured with `./auto/configure`.

The target nginx must also have been built with `--with-compat` to ensure struct layout compatibility.

## Integrating Modules with Stock Nginx at compile time

nginz provides a `package` build step that creates nginx-compatible module packages. Each package
contains the compiled object file and a `config` script for nginx's `./configure --add-module`.

### Building Module Packages

```bash
zig build package
```

This creates `zig-out/modules/` with a directory for each module:

```
zig-out/modules/
  echoz/
    config                      # nginx configure script
    ngx_http_echoz_module.o     # compiled module object
  jwt/
    config
    libcjson.a                  # bundled dependency
    ngx_http_jwt_module.o
  ...
```

### Using with Nginx

```bash
cd /path/to/nginx-source
./configure \
  --with-http_ssl_module \
  --add-module=/path/to/nginz/zig-out/modules/echoz \
  --add-module=/path/to/nginz/zig-out/modules/jwt
make
make install
```

### Important Notes

- **nginx version**: Modules are built against nginx 1.30.7. Using with other versions may cause
  compatibility issues.
- **Filter modules**: Modules containing filters (echoz, wechatpay, oidc, requestid, cache-tags,
  transform) have ordering dependencies. Their position relative to nginx's built-in filters is
  determined by `--add-module` order.
- **Dependencies**: Some modules require system libraries (e.g., pgrest needs `-lpq`). The config
  script handles this automatically.

## Module Status

26 modules total, including 2 reference/demo modules. All non-reference modules have integration tests and individual README documentation.

### Feature Ready (23)

| Module | Description |
|--------|-------------|
| **echoz** | Echo/response module with variable interpolation and filters |
| **jwt** | JWT validation (HS256), claims extraction |
| **jsonschema** | Validate JSON requests, array items and allowed object properties |
| **graphql** | Operation selection, fragment-aware depth and field limits, and exact introspection checks |
| **transform** | Extract a single JSON response path or project named fields with bounded input and output |
| **waf** | SQL injection and XSS pattern detection |
| **canary** | Stable rollouts by nginx variable, per-request sampling and a header override |
| **consul** | Service discovery and KV reads over HTTP or verified HTTPS |
| **redis** | RESP commands with ACL authentication, variable keys and per-location timeouts |
| **requestid** | UUID4 generation and X-Request-ID propagation |
| **ratelimit** | Configurable fixed windows, variable keys and costs, shared budgets and Retry-After |
| **circuit-breaker** | Failure status ranges and single-probe half-open recovery |
| **prometheus** | Shared status totals and duration histograms with optional route labels |
| **cache-tags** | Shared tag index with optional expiry and slot reclamation |
| **cache-purge** | Operator-facing exact/prefix tag invalidation API backed by `cache-tags`, with IP/CIDR allowlist auth, multi-worker mutation, and optional worker-events fanout |
| **acme** | Single-domain HTTP-01 issuance with shared trigger progress and retry timing |
| **nftset** | nftables-backed IP allow/block checks via raw Netlink lookup |
| **oidc** | OpenID Connect SSO with PKCE and RS256 ID token verification |
| **pgrest** | PostgreSQL REST API with JWT auth, content negotiation (JSON/CSV/XML) |
| **healthcheck** | Health/readiness endpoints with shared-memory state, active probes, slow-start tracking, worker-events transition fanout, and balancer-facing peer eligibility |
| **dynamic-upstreams** | Live upstream snapshot replacement with GET/PUT control API, static-file polling, worker-events activation fanout, health-aware activation, and Consul-backed reconciliation with last-good preservation on refresh failure |
| **upstream-balancer** | Sticky upstream peer selection with cookie/header affinity, fallback control, cookie issuance, health-aware eligibility, and runtime peer-source handoff for dynamic snapshots |
| **wechatpay** | WeChat Pay signature signing and verification |
| **worker-events** | Cross-worker shared-memory event ring with publish/inspect API, type filters, history gaps, publish auth, and real native consumers in healthcheck, cache-purge, and dynamic-upstreams |

### Implemented with Limitations (0)

None currently.

### Planning (0)

None currently.

### Reference (2)

| Module | Description |
|--------|-------------|
| **hello** | Minimal module example |
| **njs** | QuickJS scripting engine (built-in); integration demos for njs+Redis+PGrest orchestration |

## License

Apache-2.0

[1]: https://github.com/openresty/echo-nginx-module "echo"
[2]: https://github.com/agentzh "agentzh"
