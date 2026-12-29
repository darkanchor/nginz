## Redis Module

Simple Redis client using RESP protocol with non-blocking upstream I/O.

### Status

**Implemented** - GET, SET, DEL, INCR, DECR, EXPIRE, MGET, EXISTS, TTL, PING, STRLEN, HGET, HSET, HDEL and CACHE commands

### Features

- **15 Commands**: GET, SET, DEL, INCR, DECR, EXPIRE, MGET, EXISTS, TTL, PING, STRLEN, HGET, HSET, HDEL, CACHE
- **Non-blocking I/O**: Uses nginx upstream module for async operations
- **URI-based Keys**: Use request URI path as Redis key
- **Static Keys**: Configure fixed key via directive
- **JSON Responses**: Returns values as JSON objects
- **ACL authentication**: sends the data command only after AUTH succeeds.

### Directives

#### redis_pass

*syntax:* `redis_pass <host>:<port>;`
*context:* `location`

Enable Redis passthrough and specify the Redis server address.

```nginx
redis_pass 127.0.0.1:6379;
redis_pass redis.local:6380;
```

#### `redis_username` and `redis_password`

Set both in the same location or inherit them together. The module sends
`AUTH username password` and waits for `+OK` before sending the command.
A missing partner fails configuration. Both default to unset.

#### `redis_key_variable`

- **Contexts:** `location`
- **Default:** unset

`redis_key_variable $arg_key;` selects one nginx variable. A missing or empty
key or one longer than 512 bytes returns 400 before connecting. PING ignores
the key. MGET uses this one key even if `?keys=` is present. A child can
override the inherited key source. Setting both key directives together
in the same location fails configuration. Use an internal location or a
trusted map to restrict which keys a caller can reach.

#### `redis_connect_timeout`

- **Contexts:** `location`
- **Default:** `5s`

Sets a positive nginx timeout for establishing the TCP connection.

#### `redis_send_timeout`

- **Contexts:** `location`
- **Default:** `5s`

Sets a positive nginx timeout for writing the initial request.

#### `redis_read_timeout`

- **Contexts:** `location`
- **Default:** `5s`

Sets a positive nginx timeout for successive reads, including the AUTH reply.

#### redis_key

*syntax:* `redis_key <key>;`
*context:* `location`

Set a static Redis key instead of deriving from URI.

```nginx
redis_key mykey;
```

#### redis_command

*syntax:* `redis_command <get|set|del|incr|decr|expire|mget|exists|ttl|ping|strlen|hget|hset|hdel>;`
*context:* `location`
*default:* `get`

Set the Redis command to execute. Default is `get`.

```nginx
redis_command set;
redis_command incr;
redis_command hget;
```

### Usage

```nginx
http {
    server {
        listen 8080;

        # GET - Fetch value using URI path as key
        # GET /cache/mykey -> Redis GET "cache/mykey"
        location /cache/ {
            redis_pass 127.0.0.1:6379;
        }

        # GET - Using static key
        # GET /config -> Redis GET "app-config"
        location /config {
            redis_pass 127.0.0.1:6379;
            redis_key app-config;
        }

        # SET - Store value (POST body becomes value)
        # POST /set/mykey with body "myvalue" -> Redis SET "set/mykey" "myvalue"
        location /set/ {
            redis_pass 127.0.0.1:6379;
            redis_command set;
        }

        # DEL - Delete key
        # POST /del/mykey -> Redis DEL "del/mykey"
        location /del/ {
            redis_pass 127.0.0.1:6379;
            redis_command del;
        }

        # INCR - Increment counter
        # POST /incr/counter -> Redis INCR "incr/counter"
        location /incr/ {
            redis_pass 127.0.0.1:6379;
            redis_command incr;
        }

        # EXPIRE - Set TTL (POST body is seconds, defaults to 60)
        # POST /expire/mykey with body "3600" -> Redis EXPIRE "expire/mykey" 3600
        location /expire/ {
            redis_pass 127.0.0.1:6379;
            redis_command expire;
        }

        # MGET - Get multiple values
        # GET /mget?keys=key1,key2,key3 -> Redis MGET key1 key2 key3
        location /mget {
            redis_pass 127.0.0.1:6379;
            redis_command mget;
        }

        # DECR - Decrement counter
        # POST /decr/counter -> Redis DECR "decr/counter"
        location /decr/ {
            redis_pass 127.0.0.1:6379;
            redis_command decr;
        }

        # EXISTS - Check if key exists
        # GET /exists/mykey -> Redis EXISTS "exists/mykey"
        location /exists/ {
            redis_pass 127.0.0.1:6379;
            redis_command exists;
        }

        # TTL - Get time-to-live
        # GET /ttl/mykey -> Redis TTL "ttl/mykey"
        location /ttl/ {
            redis_pass 127.0.0.1:6379;
            redis_command ttl;
        }

        # PING - Health check
        # GET /ping -> Redis PING
        location /ping {
            redis_pass 127.0.0.1:6379;
            redis_command ping;
        }

        # STRLEN - String length
        # GET /strlen/mykey -> Redis STRLEN "strlen/mykey"
        location /strlen/ {
            redis_pass 127.0.0.1:6379;
            redis_command strlen;
        }

        # HGET - Get hash field
        # GET /hget/myhash?field=name -> Redis HGET "hget/myhash" name
        location /hget/ {
            redis_pass 127.0.0.1:6379;
            redis_command hget;
        }

        # HSET - Set hash field
        # POST /hset/myhash?field=name with body "Alice" -> Redis HSET "hset/myhash" name Alice
        location /hset/ {
            redis_pass 127.0.0.1:6379;
            redis_command hset;
        }

        # HDEL - Delete hash field
        # POST /hdel/myhash?field=name -> Redis HDEL "hdel/myhash" name
        location /hdel/ {
            redis_pass 127.0.0.1:6379;
            redis_command hdel;
        }
    }
}
```

### HTTP Methods

| Command | HTTP Methods | Request Body | Query Params |
|---------|-------------|--------------|-------------|
| GET     | GET         | -            | - |
| SET     | POST        | Value to set | - |
| DEL     | POST, DELETE| -            | - |
| INCR    | POST        | -            | - |
| DECR    | POST        | -            | - |
| EXPIRE  | POST        | TTL seconds (optional, default 60) | - |
| MGET    | GET         | -            | keys=key1,key2,... |
| EXISTS  | GET         | -            | - |
| TTL     | GET         | -            | - |
| PING    | GET         | -            | - |
| STRLEN  | GET         | -            | - |
| HGET    | GET         | -            | field=<field> |
| HSET    | POST        | Value to set | field=<field> |
| HDEL    | POST, DELETE| -            | field=<field> |

### Response Format

**GET (value exists):**
```json
{"value":"the-value-from-redis"}
```

**GET (key not found):**
```json
{"value":null}
```

**SET (success):**
```json
{"ok":true}
```

**DEL (returns count of deleted keys):**
```json
{"value":1}
```

**INCR (returns new value):**
```json
{"value":42}
```

**DECR (returns new value):**
```json
{"value":9}
```

**EXPIRE (returns 1 if key exists, 0 if not):**
```json
{"value":1}
```

**MGET (returns array of values):**
```json
{"values":["value1","value2",null]}
```

**EXISTS (returns 1 if key exists, 0 if not):**
```json
{"value":1}
```

**TTL (returns TTL in seconds, -1 if no expiry, -2 if key not found):**
```json
{"value":300}
```

**PING (health check):**
```json
{"ok":true}
```

**STRLEN (returns string length, 0 if key not found):**
```json
{"value":5}
```

**HGET (returns hash field value):**
```json
{"value":"Alice"}
```

**HSET (returns 1 if field is new, 0 if updated):**
```json
{"value":1}
```

**HDEL (returns 1 if field was deleted, 0 if not found):**
```json
{"value":1}
```

**Error response:**
```json
{"error":"connection_failed"}
```

### Key Derivation

When neither `redis_key` nor `redis_key_variable` is configured, the key is derived from the request URI:
- URI `/cache/mykey` → Redis key `cache/mykey`
- URI `/data` → Redis key `data`

The leading slash is stripped from the URI to form the key.

### Nginx Variables

These variables expose per-request Redis state to `nginz-njs` scripted modules without a subrequest round-trip.

| Variable | Values | Scripted consumers |
|---|---|---|
| `$redis_last_value` | string / not found | `feature_flags`, `session` — cheap read-through cache adapter |
| `$redis_last_exists` | `1` / `0` | `feature_flags`, `workflow` — branch on key presence without JSON parsing |
| `$redis_last_error` | `redis_error` / `connection_failed` / not found | `workflow`, `circuit_breaker_policy` — retry/fallback policy |
| `$redis_connection_state` | `connected` / `degraded` / `error` | `health_gateway`, `workflow` — health-aware routing |

- `$redis_last_value` is set only when the key exists and has a non-empty string value. Not set for nil responses, SET/PING, or MGET.
- `$redis_last_exists` is `1` for any non-nil Redis response, `0` for nil (`$-1`).
- `$redis_last_error` is `redis_error` when Redis returned a `-ERR` response, `connection_failed` when the upstream connection failed, and not found otherwise.
- `$redis_connection_state` is `connected` (normal), `degraded` (Redis error response), or `error` (connection failure).

### Limitations

- Each connection sends at most one data command after optional ACL authentication.
- **MGET Max Keys**: Limited to 16 keys per request

### Testing

**Unit tests** (`redis.test.js`) use a mock Redis server (`tests/mocks/redis.js`) to test all module operations without external dependencies. Run with:

```bash
bun test tests/redis/redis.test.js
```

**Container tests** (`redis.container.test.js`) create an isolated Redis server
from a local image, discover its published loopback port, and remove the
test container after the run. When the default tag is missing, the suite
looks up the image ID of an existing `redis-nginz-test` container. It never
connects to that server or mounts its data. Set `REDIS_TEST_IMAGE` to select
a specific local image. Missing Docker access or an unavailable image
produces a visible skip.

```bash
docker pull redis:8.6.2-trixie
bun test tests/redis/redis.container.test.js
```

### Future Enhancements

#### Redis Cluster routing

**Deferred in [review entry 5](../../../ROADMAP.md#deferred-module-enhancements).**
Today `redis_pass` selects one server. The module sends one data command
after any required AUTH. Applications that need cluster routing must
provide it outside the module.

An opt-in client would compute the slot from the exact key bytes sent to
Redis, including [Redis hash tags](https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/).
For example, `{cart:42}:items` and `{cart:42}:total` share a slot. A first
version could accept `MGET` only when all keys share a slot and reject a
mixed request before sending any command. Preserve the 16-key limit, input
order, duplicate keys and missing values.

| Event | Proposed handling |
|---|---|
| `MOVED` | Refresh the slot owner and route the rejected command to that owner. |
| `ASK` | Send `ASKING` and the command on the same target connection for this request only. Keep the existing slot owner. |
| Timeout or disconnect after sending a write | Surface an uncertain outcome. Replaying `INCR` could increment a counter twice. |

Bound redirects and total elapsed time across all attempts. Restrict
targets to trusted cluster nodes. When ACL credentials are configured,
wait for AUTH to succeed on each new connection before sending data
commands. Test redirect loops and lost replies in the
[mock suite](../../../tests/redis/redis.test.js). Add a multi-node fixture
for slot migration and failover. Inspect the stored counter after a lost
reply and verify a single increment. Keep the [standalone tests](../../../tests/redis/redis.container.test.js)
and [njs subrequest checks](../../../tests/njs/redis-subrequest.test.js)
passing with cluster mode disabled.

### References

- [Redis Protocol (RESP)](https://redis.io/docs/reference/protocol-spec/)
- [ngx_http_redis Module](https://www.nginx.com/resources/wiki/modules/redis/)

### Documentation Audit Checklist

- [x] Audit date: 2026-04-10
- [x] Bun integration coverage exists at `tests/redis/`.
- [x] Gap recorded: this audit pass added Bun guardrails for JSON string escaping, invalid `INCR`/`EXPIRE` protocol errors, MGET query parsing with extra parameters, and the 16-key MGET limit.
- [x] Variable integration coverage now verifies `$redis_last_exists`, `$redis_last_error`, and `$redis_connection_state`, plus safe `$redis_last_value` hit semantics, across hit/miss/error/failure paths.
- [x] No additional documentation gaps were identified in this audit pass.

### Engineering Audit Verdict (2026-07-12)

**Verdict: S0/S1 CORE FIXED; S2 COPY REDUCED (2026-07-12).** RESP parsing is strictly bounded and the upstream buffer matches the enforced aggregate frame limit. JSON rendering now references bulk, integer, and MGET payload slices directly in the request-owned upstream frame instead of first duplicating each payload into request-pool storage; only the final escaped JSON representation is allocated. The exact-limit and full 67-case focused suite remains green. Larger streaming is a feature/performance extension.

## Counters in request chains

For a counter followed by a database read, await the `INCR` result before
starting that read. A later disconnect or database rollback leaves the
completed increment in Redis. Retrying the whole chain can count the
same action twice. Use a separate application deduplication key if the
caller needs to retry.
