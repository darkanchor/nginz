## GraphQL Gateway Module

GraphQL-aware access handler with query validation, depth limiting, and introspection control.

### Status

**Implemented**

### Features

- [x] **Query Depth Limiting** - Prevent deeply nested query attacks (DoS protection)
- [x] **Introspection Control** - Block `__schema` and `__type` queries in production
- [x] **Lightweight Query Parsing** - Tokenizer-based parsing without full AST
- [x] **JSON Error Responses** - GraphQL-compliant error format
- [x] **Comment Handling** - Properly skips `#` comments
- [x] **String Handling** - Correctly handles quoted strings

### Directives

| Directive | Syntax | Default | Context | Description |
|-----------|--------|---------|---------|-------------|
| `graphql` | `on\|off` | `off` | location | Enable GraphQL validation |
| `graphql_max_depth` | `<number>` | `10` | location | Max query nesting depth |
| `graphql_max_fields` | `<number>` | `0` | location | Expanded field limit, zero disables the location limit |
| `graphql_introspection` | `on\|off` | `on` | location | Allow introspection queries |

### Usage

```nginx
location /graphql {
    graphql on;
    graphql_max_depth 5;
    graphql_max_fields 200;
    graphql_introspection off;

    proxy_pass http://127.0.0.1:4000;
}
```

### How It Works

The handler inspects JSON POST bodies. GET and other methods pass through.
For documents with multiple operations, supply `operationName`. Depth and
field limits apply to the selected operation. Named and inline fragments
expand at the spread site. Each use counts, including fields behind
conditional directives. Argument objects, strings and comments add no depth.

The inspector rejects unknown spreads, cycles, ambiguous operations and
unsupported selection syntax. It accepts up to 64 definitions and bounds
nesting at 128 levels and expansion at 100,000 fields per operation or
fragment. The backend still validates schema types and argument values.

### Error Responses

Depth exceeded:
```json
{"errors":[{"message":"Query depth 12 exceeds maximum allowed 5"}]}
```

Introspection blocked:
```json
{"errors":[{"message":"Introspection queries are disabled"}]}
```

Invalid JSON:
```json
{"errors":[{"message":"Invalid JSON body"}]}
```

### Architecture

```
Client Request (POST /graphql)
    ↓
[ACCESS PHASE] graphql_handler
    ↓
Read request body (JSON)
    ↓
Extract "query" field (cJSON)
    ↓
Parse GraphQL query (tokenizer)
    ↓
Check depth limit
    ↓
Check introspection blocked
    ↓
NGX_OK (pass to proxy_pass) or 400 Bad Request
```

### Test Coverage

- Valid query under depth limit → passes through
- Query exceeds depth limit → 400 + error JSON
- Introspection query when disabled → 400 + error JSON
- Introspection query when enabled → passes through
- Invalid JSON body → 400
- GET request → passes through (no validation)
- Deeply nested queries → depth counted correctly
- Query with comments → comments ignored
- Multiple selection sets → depth tracked correctly
- Exact field tokens allow `__typename` and check aliases
- `graphql_body_max_size` overflow → 413; temp-file request bodies → explicit rejection

### Body limit

`graphql_body_max_size <size>;` is a location directive with a `1m` default.
The module rejects declared or accumulated larger bodies with 413 and rejects
file-backed bodies rather than copying them into request-pool memory.

### Phase 2: Future Enhancements

#### Weighted field costs

**Deferred in [review entry 11](../../../ROADMAP.md#deferred-module-enhancements).**
Today `graphql_max_fields` counts every expanded field once. Consider
weights if backend traces show that two operations with the same depth
and field count consistently require very different amounts of work.

For example, `query { id first: riskScore second: riskScore }` costs
three fields today. If `id` had weight 1 and `riskScore` had weight 8,
the proposed score would be 17. A budget of 16 would reject this query
even though a three-field limit allows it. These numbers illustrate a
possible policy. There is no weight directive in this release.

An opt-in budget should use the underlying field name regardless of alias.
Decide how to distinguish the same name under different parent paths and
how to charge unlisted fields. The inspector does not resolve schema types
or know the number of rows a resolver returns. Keep argument-dependent
costs and list sizes under application control.

Charge repeated spreads and conditional selections at each occurrence
in the selected operation. Preserve hard parser limits on every definition
and stop before a cost calculation can overflow. Extend the
[selection tests](../../../tests/graphql/graphql.test.js) with exact and
one-over budgets, aliases, repeated fragments, unselected operations and
the disabled default. Compare worker CPU and peak memory in the
[mixed workload](../../../tests/graphql/bounds.test.js) with scoring on
and off.

#### Other proposals

- [ ] Persisted queries (query hash lookup)
- [ ] Response caching
- [ ] Field-level authorization
- [ ] Rate limiting per operation

### References

- [GraphQL Specification](https://spec.graphql.org/)
- [GraphQL Query Syntax](https://graphql.org/learn/queries/)
- [Why Disable Introspection](https://www.apollographql.com/blog/graphql/security/why-you-should-disable-graphql-introspection-in-production/)

### Documentation Audit Checklist

- [x] Audit date: 2026-04-10
- [x] Bun integration coverage exists at `tests/graphql/`.
- [x] Bun integration coverage now verifies introspection keywords inside quoted strings are ignored, malformed non-string `query` fields are rejected, and unmatched closing braces are rejected.
- [x] Gap fixed in this audit pass: the lightweight parser now rejects unmatched closing braces instead of silently accepting malformed queries whose final depth returns to zero.
- [x] Block strings and regular-string escape parity are tokenized without counting embedded braces or introspection text.
- [x] Named and inline fragments have bounded traversal and repeated spreads count separately.
- [x] No additional documentation gaps were identified in this audit pass.

### Engineering Audit Verdict (2026-07-12)

**Historical verdict before F04.** This remains a bounded depth/introspection heuristic rather than a complete GraphQL parser. It handles block strings and escape parity, rejects fragment syntax it cannot safely expand, enforces `graphql_body_max_size` (1 MiB default), and rejects temp-file request bodies explicitly. A real GraphQL parser and semantic complexity model remain feature work rather than a hidden security guarantee.

## Selecting a cost limit

With `graphql_max_fields 4;`, selecting `Small` in
`query Small { a b } query Large { a b c d e }` passes the location
limit. Selecting `Large` fails it. Every definition must still pass the
inspector's hard bounds. The field count gives the same cost to a cheap
scalar and an expensive resolver. Enforce resolver-specific budgets in
the application where the schema, argument sizes and actual costs are known.
