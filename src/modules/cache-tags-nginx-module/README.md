## Cache Tags Module

Tag-based cache invalidation for nginx responses.

### Status

**Implemented** - Basic functionality complete with shared-memory tag storage

### Features

- **Tag Collection**: Captures `Cache-Tag` header from upstream responses
- **Shared Tag Storage**: Stores URL-to-tags mappings in nginx shared memory across workers
- **Purge Endpoint**: REST API for invalidating cache entries by tag
- **Pattern Matching**: Purge by exact tag

### Directives

#### cache_tags

 *syntax:* `cache_tags;`
*context:* `location`

Enable cache tag collection for responses in this location. The module captures the `Cache-Tag` header from upstream responses.

#### cache_tags_ttl

Set `cache_tags_ttl 10m;` alongside `cache_tags;` to expire a tag and all
its URI mappings ten minutes after the last successful capture. A repeated
capture refreshes the deadline for the entire tag, even for the same URI.
Zero disables expiry. Nested locations inherit the setting. Locations sharing
a tag should use the same TTL because the latest capture sets its lifetime.

Capture, listing and purge reclaim expired metadata under the shared lock.
Each operation checks at most 256 slots. Expired targets count as missing.
The TTL leaves physical response bytes in the proxy cache.

#### cache_tags_purge

*syntax:* `cache_tags_purge;`
*context:* `location`

Enable the purge endpoint at this location. Accepts GET or DELETE requests with an optional `tag` query parameter.

### Usage

```nginx
http {
    server {
        listen 8080;

        # Application with cache tags
        location /api {
            proxy_pass http://backend;
            cache_tags;
        }

        # Purge endpoint
        location /cache/purge {
            cache_tags_purge;

            # Restrict access
            allow 127.0.0.1;
            deny all;
        }
    }
}
```

### Upstream Response

Your backend should include the `Cache-Tag` header:

```http
HTTP/1.1 200 OK
Content-Type: application/json
Cache-Tag: user-123, product-456, category-electronics
```

### Purge API

```bash
# Purge by exact tag
curl -X DELETE "http://localhost:8080/cache/purge?tag=user-123"

# Response
{"tag":"user-123","purged":5,"physical_cache_invalidated":false}
```

Listing `GET /cache/purge` returns a `capture_rejections` object with cumulative
`invalid`, `tag_capacity`, and `uri_capacity` counts. These counters make
bounded-store pressure visible; they do not make a metadata purge proof of
physical nginx cache-file eviction.

### Nginx Variables

These variables expose the most recent purge outcome for the current purge request only.

| Variable | Values | Scripted consumers |
|---|---|---|
| `$cache_tags_last_purged` | decimal / not found | `metrics`, `workflow` — observability and purge follow-up behavior |
| `$cache_tags_last_tag` | string / not found | `metrics` — structured logging and audit trails |
| `$cache_tags_last_error` | `method_not_allowed` / not found | `workflow` — request-shape recovery policy |

- `$cache_tags_last_purged` is set only on tagged purge requests and reflects the number of URIs removed for that tag.
- `$cache_tags_last_tag` is set only on tagged purge requests and reflects the requested tag, even when the purge count is `0`.
- `$cache_tags_last_error` is currently set to `method_not_allowed` when the purge endpoint is called with an unsupported method such as `POST`.
- Plain cache-tag capture requests and tag-listing purge requests leave these variables unset.

### Performance Notes

The tag store is a fixed-size flat array in an nginx shared-memory zone. The header filter holds the zone's slab mutex briefly on every response that carries a `Cache-Tag` header. To keep the capture path fast:

- Enable `cache_tags` only on locations where upstream responses actually carry `Cache-Tag` headers. Enabling it broadly causes every response to attempt a header lookup and a potential store update under the mutex.
- Keep tag names and URI paths reasonably short. The store rejects tag names over 64 bytes and URIs over 256 bytes before they consume shared slots, and increments `capture_rejections.invalid`.
- The store never evicts live mappings to make room. Tag names beyond `MAX_TAGS` (256) increment `capture_rejections.tag_capacity`; URIs beyond `MAX_URIS_PER_TAG` (64) per tag increment `capture_rejections.uri_capacity`. Purge stale metadata regularly or provision a larger implementation for high-cardinality workloads.

The `cache-purge` module is the preferred operator-facing purge surface. The `cache_tags_purge` directive (GET/DELETE endpoint on this module) is a simpler alternative but does not support the richer matching, authorization, or worker-events fanout provided by `cache-purge`.

### Limitations

Current implementation has these limitations:

- **Memory Only**: Tags are stored in nginx shared memory, survive a graceful reload, and are lost on a full nginx restart
- **No Wildcards Yet**: Pattern matching limited to exact tags
- **Fixed Capacity**: The current shared-memory store uses fixed tag and URI limits (`MAX_TAGS=256`, `MAX_URIS_PER_TAG=64`, `MAX_URI_LEN=256`); rejected captures are counted by the listing endpoint

### Future Enhancements

- **Wildcard Purge**: Support patterns like `user-*` or `product-*`
- **Bulk Purge**: Purge multiple tags in one request
- **Persistence**: Optional disk-backed storage
- **Richer purge error surface**: expose storage/validation failures beyond the current `method_not_allowed` signal

### References

- [Fastly Surrogate Keys](https://docs.fastly.com/en/guides/purging-api-cache-with-surrogate-keys)
- [Varnish Cache Tags](https://varnish-cache.org/docs/trunk/users-guide/purging.html)

### Documentation Audit Checklist

- [x] Audit date: 2026-04-10
- [x] Bun integration coverage exists at `tests/cache-tags/`.
- [x] README now matches the current command surface: `cache_tags;` enables collection and the purge endpoint accepts GET or DELETE.
- [x] Tags are now stored in an nginx shared-memory zone so capture and purge work across multiple workers.
- [x] Bun integration coverage now runs with `worker_processes 2` and verifies cross-worker capture plus purge behavior.
- [x] Variable integration coverage now verifies `$cache_tags_last_purged`, `$cache_tags_last_tag`, and `$cache_tags_last_error` on purge success/miss/error paths.
- [x] No additional documentation gaps were identified in this audit pass.

### Engineering Audit Verdict (2026-07-12)

**Verdict: S1 CAPACITY/RELOAD FIXED.** Oversized tags/URIs and full tag/URI tables are rejected without overwriting live mappings, with cumulative rejection counters exposed by the listing API. The listing response is bounded for a full table and JSON-escapes stored tag text. The focused 19-case shared-worker suite proves saturated metadata and counters survive graceful reload. Purge responses explicitly state `physical_cache_invalidated:false`: this module removes tag metadata only and does not claim to evict nginx cache files.

## Expiration during a purge

With `cache_tags_ttl 1s;`, a purge after expiry may remove zero entries
even when the original response carried a tag. No removal notification
is due for an expired entry reclaimed during lookup. With live tags
`product-7` and `product-7-child`, an exact purge of `product-7` leaves
the child for a subsequent prefix purge.
