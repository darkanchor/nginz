## Transform Module

JSON response transformation using single-path extraction or named field projection.

### Status

**Implemented**

### Features

- **JSON Path Extraction**: Extract nested values from JSON responses
- **Path Syntax**: Supports `$.data.items`, `$.items.0` notation
- Single-path extraction retains the original fallback. Field projection returns only the requested fields.

### Directives

#### transform_field

`transform_field name $.path;` in a `location` adds a required output field.
Choose up to 32 unique names and up to 32 segments per path. Names and
segments are 1–255 ASCII letters, digits, underscores or hyphens. Digits-only
segments are zero-based array indices up to 2147483647. Object names match
case-sensitively. Paths compile at configuration time. A nested location
inherits its parent's transform unless it specifies its own. Mixing both
modes at the same level fails configuration.

```nginx
location /summary {
    proxy_pass http://backend/users;
    proxy_set_header Accept-Encoding "";
    transform_field firstName $.data.users.0.name;
    transform_field count $.data.total;
    transform_response_max_size 1m;
}
```

This maps the example below to `{"firstName":"Alice","count":2}`.
Selected subtrees include all descendants. Projection accepts only plain
`application/json` with a known length. Other media types, content encoding,
unknown or excessive length, or a limit below two bytes return an empty 502.
For local nginx error pages such as an access denial or rate-limit rejection,
projection drops the HTML body and preserves the status and `Retry-After`.
The filter consumes memory and file buffers, including subrequest chains.
It removes source validators and checks the encoded size before allocation.
Strict parsing rejects duplicate keys and trailing data. JSON types, escapes,
and exact numeric tokens survive projection. A missing path, parse failure
or output above the same size limit yields `{}` with the already-sent
status. No original or partial document is forwarded on failure.

#### transform_response

*syntax:* `transform_response <json_path>;`
*context:* `location`

Extract and return only the specified JSON path from upstream responses.

#### transform_response_max_size

*syntax:* `transform_response_max_size <size>;`
*default:* `1m`
*context:* `location`

Sets the hard upper bound for a response transformed in memory. JSON responses
with an indeterminate length or a declared length above the limit are rejected
with `502 Bad Gateway`; they are never buffered without a provable bound.

### Usage

```nginx
http {
    server {
        listen 8080;

        # Extract nested data
        location /api/users {
            proxy_pass http://backend/users;
            transform_response $.data;
        }

        # Extract specific field
        location /api/count {
            proxy_pass http://backend/stats;
            transform_response $.data.total;
        }

        # Extract array element
        location /api/first {
            proxy_pass http://backend/items;
            transform_response $.items.0;
        }
    }
}
```

### Examples

**Original Response:**
```json
{
  "status": "ok",
  "data": {
    "users": [
      {"id": 1, "name": "Alice"},
      {"id": 2, "name": "Bob"}
    ],
    "total": 2
  }
}
```

**With `transform_response $.data`:**
```json
{
  "users": [
    {"id": 1, "name": "Alice"},
    {"id": 2, "name": "Bob"}
  ],
  "total": 2
}
```

**With `transform_response $.data.users`:**
```json
[
  {"id": 1, "name": "Alice"},
  {"id": 2, "name": "Bob"}
]
```

**With `transform_response $.data.total`:**
```
2
```

### Path Syntax

| Pattern | Description |
|---------|-------------|
| `$.foo` | Root-level field |
| `$.foo.bar` | Nested field |
| `$.items.0` | Array index (0-based) |
| `$.data.items.0.name` | Deeply nested with array |

### Single-path behavior

- **Non-JSON**: Responses without `application/json` content-type pass through unchanged
- **Invalid Path**: If path doesn't exist, original response is returned
- **Parse Error**: If JSON parsing fails, original response is returned
- **Media Type**: Only an exact, case-insensitive `application/json` media type is transformed; parameters such as `charset` are allowed
- **Buffer Bound**: Responses require a known length no greater than `transform_response_max_size`

### Limitations

Current implementation has these limitations:

- **Simple Paths Only**: No array filters or complex JSONPath expressions
- **Bounded Memory Buffering**: The full response is buffered up to `transform_response_max_size`
- **No Request Transform**: Only transforms responses, not requests

### Future Enhancements

#### Streaming JSON projection

**Deferred in [review entry 11](../../../ROADMAP.md#deferred-module-enhancements).**
Both modes currently buffer a known-length JSON response up to
`transform_response_max_size`. A candidate workload is a large export
where a client needs only a small ID and a total. Capture representative
documents, the selected output sizes and worker memory under concurrency
before changing the filter.

The main decision is when to release bytes. Suppose the requested ID
appears in the first buffer and a duplicate key or truncated array appears
in the last. Once the client has seen the ID, the filter cannot replace
the response with `{}`. After headers are sent it also cannot change the
status to 502.

One opt-in design would parse input incrementally, discard unselected
values and hold the selected output until the entire document validates.
Bound total input, nesting, token size, duplicate-key tracking and buffered
output separately. Preserve exact numbers and escaped strings across
buffer boundaries. Sending output earlier would require a separate
agreement with clients about how to recognize an incomplete response.

Keep [single-path fallback](#single-path-behavior) on the buffered path.
Returning the original response after discarding its prefix is impossible.
The existing `transform_field` behavior must continue to withhold partial
data on failure.

Extend the [filter tests](../../../tests/transform/transform.test.js) with
split UTF-8 and escape sequences, file buffers, unknown lengths, a malformed
last chunk, slow readers, client aborts and SSI subrequests. Check exact
output bytes and headers, bounded memory under backpressure and unchanged
error handling when streaming is disabled.

#### Other proposals

- **Request Transform**: Transform request bodies before proxying
- **JSONPath Filters**: Support `$.items[?(@.active)]` syntax
- **XML Support**: XML-to-JSON transformation
- **Template Transform**: Jinja-style response templates

### References

- [JSONPath Specification](https://goessner.net/articles/JsonPath/)
- [jq Manual](https://stedolan.github.io/jq/manual/)

### Documentation Audit Checklist

- [x] Audit date: 2026-04-10
- [x] Bun integration coverage exists at `tests/transform/`.
- [x] Bun integration coverage now verifies `application/json` content types with charset parameters, scalar string extraction, invalid JSON passthrough, missing-path passthrough, and non-JSON passthrough.
- [x] Gap fixed in this audit pass: string-scalar extraction now returns the full JSON string value instead of truncating to a single quote character.
- [x] Response buffering is capped by `transform_response_max_size` (default 1 MiB), with exact-limit and one-byte-over regressions.
- [x] Buffered input chains are consumed, file-backed buffers are supported, flush intent is retained, and JSON media-type matching is exact and case-insensitive.
- [x] No additional documentation gaps were identified in this audit pass.

### Engineering Audit Verdict (2026-07-12)

**Verdict: S1 BUFFERING FIXED; STREAMING FEATURE DEFERRED.** Full-response transformation remains explicitly opt-in and memory-backed, but it now requires a known response length within a configurable 1 MiB default bound. Oversized or indeterminate JSON responses fail with 502 before their bodies are buffered. The filter consumes memory/file input buffers, preserves flush intent on its final output, and matches `application/json` exactly and case-insensitively. Streaming JSONPath evaluation remains a feature gap rather than a robustness prerequisite.

## Choosing a response size

For `transform_response $.data.value;`, budget for the entire JSON
document, including fields that will be discarded. For example, a known
3,072-byte response fits `transform_response_max_size 3k;` and a 3,073-byte
response exceeds it. A selected string remains a quoted JSON string.
Unknown-length responses cannot be validated against the same bound
before sending headers. Use a separate route for streaming responses.
