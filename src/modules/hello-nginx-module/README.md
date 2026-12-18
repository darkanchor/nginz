## Hello

A minimal nginx module written in Zig that returns a literal "hello" response when the `hello` directive is specified.

### Directive

#### hello

*syntax:* `hello;`  
*context:* `location`

Enables the hello module handler for the current location. GET and POST return the five-byte body `hello`. HEAD returns the same `200 OK`, `Content-Type: text/plain` and `Content-Length: 5` headers without a body.

### Usage

```nginx
location /hello {
    hello;
}
```

Visiting `/hello` will return a response with status code 200 and body containing "hello".

### Documentation Audit Checklist

- [x] Audit date: 2026-04-10
- [x] Bun integration coverage exists at `tests/hello/`.
- [x] Bun integration coverage now verifies exact-match locations, nested locations, HEAD requests, POST requests, and neighboring non-hello locations remaining unaffected.
- [x] No additional documentation gaps were identified in this audit pass.

### Engineering Audit Verdict (2026-07-12)

The original handler omitted the content type and size. The 2026-12-18
update sets both before sending headers. Tests compare GET and HEAD,
retain POST behavior and check that SSI subrequests still terminate.
