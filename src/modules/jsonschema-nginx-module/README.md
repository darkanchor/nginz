## JSON Schema Validation Module

Validates JSON request bodies against inline JSON Schema in the access phase.

### Directives

#### jsonschema

*syntax:* `jsonschema '<json_schema>';`
*context:* `location`

Enable JSON Schema validation with an inline schema. Only validates POST, PUT, and PATCH requests with `Content-Type: application/json`.

### Supported Schema Keywords

- **type**: `string`, `number`, `integer`, `boolean`, `object`, `array`, `null`
- **required**: Array of required field names for objects
- `properties` defines optional, case-sensitive property schemas. Use `required` to demand their presence.
- `additionalProperties` accepts a boolean. The default is `true`. With `false`, only keys declared in `properties` are allowed. With no declarations, only an empty object passes.
- `items` takes one schema object for every array element. Tuple schemas and boolean schemas are unsupported.
- `minItems` and `maxItems` are inclusive whole-number bounds from 0 through 4294967295. Reversed bounds fail configuration checks.
- **minLength** / **maxLength**: String length constraints
- **minimum** / **maximum**: Number value constraints

### Usage

```nginx
http {
    server {
        listen 8888;

        location /api/users {
            jsonschema '{"type":"object","required":["name","email"],"properties":{"name":{"type":"string","minLength":1},"email":{"type":"string"},"age":{"type":"number","minimum":0}}}';
            proxy_pass http://backend;
        }

        location /api/batch {
            jsonschema '{"type":"array","minItems":1,"maxItems":100,"items":{"type":"object","required":["id"],"properties":{"id":{"type":"integer"}},"additionalProperties":false}}';
            jsonschema_body_max_size 64k;
            proxy_pass http://backend;
        }

        location /api/simple {
            jsonschema '{"type":"object"}';
            echozn '{"status":"ok"}';
        }
    }
}
```

### Error Response

The batch `[{"id":1},{"id":"2"}]` fails with HTTP 400. The `path` field
uses zero-based indices and a bounded 1024-byte buffer. A missing or
unexpected property reports its containing object.

```json
{
  "error": "validation_failed",
  "message": "must be an integer",
  "path": "$[1].id"
}
```

Possible error messages:
- `invalid JSON` - Request body is not valid JSON
- `must be a string` / `must be a number` / `must be an object` / etc. - Type mismatch
- `missing required field` - Required field not present
- `string too short` / `string too long` - String length violation
- `number below minimum` / `number above maximum` - Number range violation
- `too few items` / `too many items` - Array size outside its inclusive bounds
- `additional property not allowed` - Undeclared field in a closed object
- `validation visit limit exceeded` - Validation exhausted the request budget

### Behavior

The module checks both configuration and request bodies as complete UTF-8
JSON documents, rejecting duplicate keys and trailing data. Child locations
inherit the parsed schema. The schema depth limit is 100. The validation
budget is 10,000 visits per request. Each validated value, array entry
checked only for length, object lookup and member comparison consumes one
visit. A flat array of integers with an `items` rule can contain up to 9,999
entries before hitting this bound. A validation budget error returns 400,
independent of the 413 byte and file-buffer limits.

- GET requests and other methods without body pass through without validation
- Requests without `Content-Type: application/json` header pass through without validation
- Empty request bodies pass through without validation
- Validation runs in the access phase before content handlers
- Unsupported or malformed schema keywords reject nginx configuration; they are never silently ignored
- `jsonschema_body_max_size <size>;` is a location directive with a `1m` default; larger and file-backed bodies are rejected

### Future enhancements

#### Additional schema keywords

**Deferred in [review entry 11](../../../ROADMAP.md#deferred-module-enhancements).**
Use the [supported subset](#supported-schema-keywords) when configuring
nginx. Keep other constraints in the application. Unknown keywords fail
configuration even inside a nested `properties` or `items` schema.

Start with a required schema and two payloads the current rules cannot
distinguish. For example, `{"type":"string"}` accepts both `"draft"` and
`"deleted"`. A caller might need `{"type":"string","enum":["draft","published"]}`
to reject the latter. That schema is unsupported today. Before adding
`enum`, define which JSON values can appear in the list, how equality
works without coercion and how to bound comparisons for large lists.
Treat `pattern` separately. It needs a defined matching syntax and a work
limit even for a long string that almost matches.

For each proposed keyword, extend the [schema tests](../../../tests/jsonschema/jsonschema.test.js)
at three levels.

1. Verify that `nginx -t` rejects malformed rules at the root and inside
   arrays and objects. Keep rejecting every unsupported keyword.
2. Test success, failure and the precise error path, such as `$[1].state`.
   Check inheritance and keep undeclared properties valid by default.
3. Account for the new work within the 10,000-visit budget or define a
   separate bounded limit for operations such as matching. Measure CPU
   and memory at the boundary. Preserve the distinction between validation
   failure (400) and exceeding the request body limit (413).

### Documentation Audit Checklist

- [x] Audit date: 2026-04-10
- [x] Bun integration coverage exists at `tests/jsonschema/`.
- [x] Bun integration coverage now verifies PUT/PATCH validation, JSON content types with parameters, missing content-type passthrough, empty JSON body passthrough, and integer-specific schemas.
- [x] Gap fixed in this audit pass: `type: "integer"` now rejects fractional numeric values instead of being treated the same as `number`.
- [x] Schema configuration now recursively rejects unsupported vocabulary and malformed supported keyword shapes; config tests cover both cases.
- [x] No additional documentation gaps were identified in this audit pass.

### Engineering Audit Verdict (2026-07-12)

**Verdict: S1 POLICY SEMANTICS FIXED.** Validation remains a deliberately small schema subset, and configuration now recursively rejects every unsupported keyword, unknown type, and malformed supported keyword shape instead of silently weakening policy. `jsonschema_body_max_size` (1 MiB default) bounds copied bodies, temp-file bodies are rejected explicitly, and JSON media types are exact and case-insensitive. Broader JSON Schema vocabulary remains intentionally unsupported.

## Adding validation without closing an object

For example, `jsonschema '{"type":"object","properties":{"id":{"type":"integer"}}}';`
rejects a fractional `id` but allows unrelated fields. Use
`"additionalProperties":false` only for a closed contract. Unsupported
keywords such as `pattern` cause a configuration error. Validate those
constraints in the application before relying on them.
