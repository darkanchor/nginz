//! Single-request HTTP client for background jobs and access-phase metadata.
//! Every callback runs from the nginx event loop. The owner cancels before
//! destroying its pool. A callback may destroy the pool synchronously.
const std = @import("std");
const core = @import("ngx_core.zig");
const event = @import("ngx_event.zig");
const ssl = @import("ngx_ssl.zig");
const str = @import("ngx_string.zig");
const ngx = @import("ngx.zig");
const Pool = [*c]core.ngx_pool_t;
const Conn = [*c]core.ngx_connection_t;
const Event = [*c]core.ngx_event_t;
const Resolver = [*c]core.ngx_resolver_t;
const Resolve = [*c]core.ngx_resolver_ctx_t;
const Msec = core.ngx_msec_t;
const Int = core.ngx_int_t;
const Peer = core.ngx_peer_connection_t;
const header_limit = 16384;

extern fn ngx_parse_addr(Pool, [*c]ngx.ngx_addr_t, [*c]u8, usize) Int;
extern fn ngx_inet_set_port([*c]ngx.struct_sockaddr, u16) void;
extern fn ngx_event_connect_peer([*c]Peer) Int;
extern fn ngx_event_get_peer([*c]Peer, ?*anyopaque) callconv(.c) Int;
extern fn ngx_close_connection(Conn) void;
extern fn ngx_resolver_create([*c]ngx.ngx_conf_t, [*c]core.ngx_str_t, core.ngx_uint_t) Resolver;
extern fn ngx_resolve_start(Resolver, Resolve) Resolve;
extern fn ngx_resolve_name(Resolve) Int;
extern fn ngx_resolve_name_done(Resolve) void;
extern fn ngx_ssl_create_connection([*c]ssl.ngx_ssl_t, Conn, core.ngx_uint_t) Int;
extern fn ngx_ssl_handshake(Conn) Int;
extern fn ngx_ssl_shutdown(Conn) Int;
extern fn SSL_ctrl(?*ngx.SSL, c_int, c_long, ?*anyopaque) c_long;
extern fn SSL_set1_host(?*ngx.SSL, [*:0]const u8) c_int;
extern fn SSL_get0_param(?*ngx.SSL) ?*anyopaque;
extern fn X509_VERIFY_PARAM_set1_ip_asc(?*anyopaque, [*:0]const u8) c_int;
extern fn SSL_get_verify_result(?*ngx.SSL) c_long;
extern fn getsockopt(c_int, c_int, c_int, *c_int, *u32) c_int;
extern fn inet_pton(c_int, [*:0]const u8, *anyopaque) c_int;
extern fn fread(*anyopaque, usize, usize, *std.c.FILE) usize;

extern fn fgets([*]u8, c_int, *std.c.FILE) ?[*]u8;

// Preserve local aliases from the former getaddrinfo path. Load only at
// configuration time and keep names and numeric addresses in that pool.
// Never change the HTTP host, TLS SNI or certificate name to the address.
pub const NameService = struct {
    upstream: Resolver,
    buckets: [256]?*Alias = @splat(null),

    const Alias = struct {
        name: []const u8,
        address: []const u8,
        next: ?*Alias = null,
    };

    fn bucket(name: []const u8) u8 {
        var hash: u8 = 0;
        for (name) |byte| hash = hash *% 31 +% std.ascii.toLower(byte);
        return hash;
    }

    fn addLine(self: *NameService, pool: Pool, line: []const u8) !void {
        var parts = std.mem.tokenizeAny(u8, line[0 .. std.mem.indexOfScalar(u8, line, '#') orelse line.len], " \t\r\n");
        const address = parts.next() orelse return;
        if (address.len > 45) return;
        var ip: [16]u8 = undefined;
        var buffer: [46]u8 = undefined;
        @memcpy(buffer[0..address.len], address);
        buffer[address.len] = 0;
        const z = buffer[0..address.len :0];
        if (inet_pton(std.c.AF.INET, z.ptr, &ip) != 1 and inet_pton(std.c.AF.INET6, z.ptr, &ip) != 1) return;
        const allocator = core.poolAllocator(pool);
        const saved = try allocator.dupe(u8, address);
        while (parts.next()) |name| {
            if (name.len > 255) continue;
            const entry = try allocator.create(Alias);
            entry.* = .{ .name = try allocator.dupe(u8, name), .address = saved };
            var tail = &self.buckets[bucket(name)];
            while (tail.*) |item| tail = &item.next;
            tail.* = entry;
        }
    }

    fn loadHosts(self: *NameService, pool: Pool) !void {
        const file = std.c.fopen("/etc/hosts", "r") orelse return;
        defer _ = std.c.fclose(file);
        var buf: [8192]u8 = undefined;
        var continuation = false;
        while (fgets(&buf, buf.len, file) != null) {
            const line = std.mem.sliceTo(&buf, 0);
            const skip = continuation;
            continuation = line.len == buf.len - 1 and line[line.len - 1] != '\n';
            if (!skip and !continuation) try self.addLine(pool, line);
        }
    }

    fn lookup(self: *const NameService, host: []const u8, out: *[16][]const u8) usize {
        const name = std.mem.trimEnd(u8, host, ".");
        var it = self.buckets[bucket(name)];
        var count: usize = 0;
        while (it) |entry| : (it = entry.next) {
            if (!std.ascii.eqlIgnoreCase(name, entry.name)) continue;
            out[count] = entry.address;
            count += 1;
            if (count == out.len) break;
        }
        return count;
    }
};

pub fn resolver(cf: [*c]ngx.ngx_conf_t, configured: Resolver) ?*NameService {
    const service = core.ngz_pcalloc(NameService, cf.*.pool) orelse return null;
    service.* = .{ .upstream = dnsResolver(cf, configured) };
    service.loadHosts(cf.*.pool) catch return null;
    return service;
}

// Use the configured resolver. Otherwise read nameserver addresses once at
// configuration time so existing hostname targets keep working without a
// new directive. No getaddrinfo or filesystem I/O on worker requests.
fn dnsResolver(cf: [*c]ngx.ngx_conf_t, configured: Resolver) Resolver {
    if (configured != null and configured.*.connections.nelts > 0) return configured;
    const fp = std.c.fopen("/etc/resolv.conf", "r") orelse return null;
    defer _ = std.c.fclose(fp);
    var contents: [8192]u8 = undefined;
    const n = fread(&contents, 1, contents.len, fp);
    var lines = std.mem.tokenizeScalar(u8, contents[0..n], '\n');
    var servers: [3]core.ngx_str_t = undefined;
    var count: usize = 0;
    while (lines.next()) |line| {
        var parts = std.mem.tokenizeAny(u8, line, " \t\r");
        if (!std.mem.eql(u8, parts.next() orelse continue, "nameserver")) continue;
        const address = parts.next() orelse continue;
        const mem = core.castPtr(u8, core.ngx_pnalloc(cf.*.pool, address.len + 3)) orelse return null;
        const fmt = if (std.mem.indexOfScalar(u8, address, ':') != null)
            std.fmt.bufPrint(mem[0 .. address.len + 3], "[{s}]", .{address}) catch continue
        else
            std.fmt.bufPrint(mem[0 .. address.len + 3], "{s}", .{address}) catch continue;
        servers[count] = str.ngx_string(fmt);
        count += 1;
        if (count == servers.len) break;
    }
    if (count == 0) return null;
    return ngx_resolver_create(cf, &servers, count);
}

pub const Response = struct { status: usize, body: []const u8 };
pub const Failure = error{ Timeout, ResolveFailed, ConnectFailed, TLS, IO, Framing, TooLarge, NoMemory };
pub const Options = struct {
    host: []const u8,
    port: u16,
    wire: []const u8,
    tls: [*c]ssl.ngx_ssl_t = null,
    tls_name: ?[]const u8 = null,
    dns: ?*const NameService = null,
    timeout: Msec,
    max_body: usize,
    // Probes inspect a bounded prefix. Metadata must arrive in full.
    prefix_only: bool = false,
    data: *anyopaque,
    done: *const fn (*anyopaque, Failure!Response) void,
};

pub const Client = struct {
    pool: Pool,
    opts: Options,
    peer: Peer = .{},
    name: core.ngx_str_t,
    resolve: Resolve = null,
    deadline: core.ngx_event_t = .{},
    start_event: core.ngx_event_t = .{},
    connecting: bool = true,
    sent: usize = 0,
    wire: []u8 = &.{},
    len: usize = 0,
    frame: Frame = .{},
    addresses: [16]ngx.ngx_addr_t = undefined,
    addr_index: usize = 0,
    addr_count: usize = 0,

    pub fn start(pool: Pool, opts: Options) ?*Client {
        if (opts.host.len == 0 or opts.host.len > 255 or opts.timeout == 0 or opts.port == 0 or opts.wire.len == 0) return null;
        const self = core.ngz_pcalloc(Client, pool) orelse return null;
        self.* = .{ .pool = pool, .opts = opts, .name = str.ngx_string(opts.host) };
        self.start_event = .{ .data = self, .handler = begin, .log = pool.*.log };
        self.deadline = .{ .data = self, .handler = timeout, .log = pool.*.log };
        event.ngx_event_add_timer(&self.deadline, opts.timeout);
        event.ngz_post_event(&self.start_event);
        return self;
    }

    fn close(self: *Client) void {
        const c = self.peer.connection;
        if (c == null) return;
        self.peer.connection = null;
        if (c.*.ssl != null) {
            c.*.ssl.*.flags.no_wait_shutdown = true;
            c.*.ssl.*.flags.no_send_shutdown = true;
            _ = ngx_ssl_shutdown(c);
        }
        ngx_close_connection(c);
    }

    pub fn cancel(self: *Client) void {
        event.ngz_delete_posted_event(&self.start_event);
        if (self.deadline.flags.timer_set) event.ngx_event_del_timer(&self.deadline);
        if (self.resolve != null) {
            ngx_resolve_name_done(self.resolve);
            self.resolve = null;
        }
        self.close();
    }

    fn finish(self: *Client, result: Failure!Response) void {
        self.cancel();
        self.opts.done(self.opts.data, result);
    }

    fn timeout(ev: Event) callconv(.c) void {
        const self: *Client = @ptrCast(@alignCast(ev.*.data.?));
        self.finish(error.Timeout);
    }

    fn begin(ev: Event) callconv(.c) void {
        const self: *Client = @ptrCast(@alignCast(ev.*.data.?));
        const host = if (std.ascii.eqlIgnoreCase(self.opts.host, "localhost")) "127.0.0.1" else self.opts.host;
        if (ngx_parse_addr(self.pool, &self.addresses[0], @constCast(host.ptr), host.len) == core.NGX_OK) {
            self.addr_count = 1;
            return self.connectNext();
        }
        const service = self.opts.dns orelse return self.finish(error.ResolveFailed);
        var local: [16][]const u8 = undefined;
        for (local[0..service.lookup(host, &local)]) |address| {
            if (ngx_parse_addr(self.pool, &self.addresses[self.addr_count], @constCast(address.ptr), address.len) == core.NGX_OK)
                self.addr_count += 1;
        }
        if (self.addr_count > 0) return self.connectNext();
        if (service.upstream == null) return self.finish(error.ResolveFailed);
        const ctx = ngx_resolve_start(service.upstream, null);
        if (ctx == null or @intFromPtr(ctx) == std.math.maxInt(usize)) return self.finish(error.ResolveFailed);
        // nginx lowercases DNS names in place.
        const mem = core.castPtr(u8, core.ngx_pnalloc(self.pool, host.len)) orelse {
            ngx_resolve_name_done(ctx);
            return self.finish(error.NoMemory);
        };
        @memcpy(mem[0..host.len], host);
        ctx.*.name = .{ .data = mem, .len = host.len };
        ctx.*.data = self;
        ctx.*.handler = resolved;
        ctx.*.timeout = self.opts.timeout;
        self.resolve = ctx;
        // On NGX_ERROR the resolver has already freed ctx. A cache hit can
        // call resolved synchronously and destroy self before return.
        if (ngx_resolve_name(ctx) != core.NGX_OK) {
            self.resolve = null;
            self.finish(error.ResolveFailed);
        }
    }

    fn resolved(ctx: Resolve) callconv(.c) void {
        const self: *Client = @ptrCast(@alignCast(ctx.*.data.?));
        self.resolve = null;
        if (ctx.*.state == 0) {
            for (0..@min(ctx.*.naddrs, self.addresses.len)) |i| {
                const a = ctx.*.addrs[i];
                const addr = core.ngx_palloc(self.pool, a.socklen) orelse break;
                @memcpy(@as([*]u8, @ptrCast(addr))[0..a.socklen], @as([*]const u8, @ptrCast(a.sockaddr))[0..a.socklen]);
                self.addresses[i] = .{ .sockaddr = @ptrCast(@alignCast(addr)), .socklen = a.socklen };
                self.addr_count += 1;
            }
        }
        ngx_resolve_name_done(ctx);
        self.connectNext();
    }

    fn connectNext(self: *Client) void {
        while (self.addr_index < self.addr_count) {
            const addr = self.addresses[self.addr_index];
            self.addr_index += 1;
            ngx_inet_set_port(addr.sockaddr, self.opts.port);
            self.peer = .{ .sockaddr = addr.sockaddr, .socklen = addr.socklen, .name = &self.name, .get = ngx_event_get_peer, .log = self.pool.*.log, .tries = 1 };
            const rc = ngx_event_connect_peer(&self.peer);
            if (rc != core.NGX_OK and rc != core.NGX_AGAIN) {
                self.close();
                continue;
            }
            const c = self.peer.connection;
            c.*.pool = self.pool;
            c.*.data = self;
            c.*.read.*.handler = drive;
            c.*.write.*.handler = drive;
            if (rc == core.NGX_OK) drive(c.*.write);
            return;
        }
        self.finish(if (self.addr_count == 0) error.ResolveFailed else error.ConnectFailed);
    }

    fn enableTLS(self: *Client, c: Conn) bool {
        if (ngx_ssl_create_connection(self.opts.tls, c, 2) != core.NGX_OK) return false;
        const session = c.*.ssl.*.connection;
        const name = self.opts.tls_name orelse self.opts.host;
        if (name.len == 0 or name.len > 255 or std.mem.indexOfScalar(u8, name, 0) != null) return false;
        var text: [256]u8 = undefined;
        @memcpy(text[0..name.len], name);
        text[name.len] = 0;
        const z = text[0..name.len :0];
        var ip: [16]u8 = undefined;
        if (inet_pton(std.c.AF.INET, z.ptr, &ip) == 1 or inet_pton(std.c.AF.INET6, z.ptr, &ip) == 1)
            return X509_VERIFY_PARAM_set1_ip_asc(SSL_get0_param(session), z.ptr) == 1;
        return SSL_set1_host(session, z.ptr) == 1 and SSL_ctrl(session, 55, 0, @ptrCast(&text)) == 1;
    }

    fn handshake(c: Conn) callconv(.c) void {
        const self: *Client = @ptrCast(@alignCast(c.*.data.?));
        if (!c.*.ssl.*.flags.handshaked or SSL_get_verify_result(c.*.ssl.*.connection) != 0) return self.finish(error.TLS);
        c.*.read.*.handler = drive;
        c.*.write.*.handler = drive;
        drive(c.*.write);
    }

    fn drive(ev: Event) callconv(.c) void {
        const c: Conn = @ptrCast(@alignCast(ev.*.data.?));
        const self: *Client = @ptrCast(@alignCast(c.*.data.?));
        if (self.connecting) {
            var err: c_int = 0;
            var len: u32 = @sizeOf(c_int);
            if (getsockopt(c.*.fd, std.c.SOL.SOCKET, std.c.SO.ERROR, &err, &len) != 0 or err != 0) {
                self.close();
                return self.connectNext();
            }
            self.connecting = false;
            if (self.opts.tls != null) {
                if (!self.enableTLS(c)) return self.finish(error.TLS);
                c.*.ssl.*.handler = handshake;
                const rc = ngx_ssl_handshake(c);
                if (rc == core.NGX_AGAIN) return;
                if (rc != core.NGX_OK) return self.finish(error.TLS);
                return handshake(c);
            }
        }
        while (self.sent < self.opts.wire.len) {
            const pending = self.opts.wire[self.sent..];
            const n = c.*.send.?(c, @constCast(pending.ptr), pending.len);
            if (n == core.NGX_AGAIN) {
                if (ngx.ngx_handle_write_event(c.*.write, 0) != core.NGX_OK) self.finish(error.IO);
                return;
            }
            if (n <= 0) return self.finish(error.IO);
            self.sent += @intCast(n);
        }
        while (true) {
            if (self.len == self.wire.len) {
                const capacity = @min(@max(8192, self.len * 2), self.opts.max_body + 2 * header_limit);
                if (capacity <= self.len) return self.finish(error.TooLarge);
                const mem = core.castPtr(u8, core.ngx_pnalloc(self.pool, capacity)) orelse return self.finish(error.NoMemory);
                @memcpy(mem[0..self.len], self.wire);
                self.wire = mem[0..capacity];
            }
            const n = c.*.recv.?(c, self.wire.ptr + self.len, self.wire.len - self.len);
            if (n == core.NGX_AGAIN) {
                if (ngx.ngx_handle_read_event(c.*.read, 0) != core.NGX_OK) self.finish(error.IO);
                return;
            }
            if (n < 0) return self.finish(error.IO);
            self.len += @intCast(n);
            const response = self.frame.feed(self.wire[0..self.len], n == 0, self.opts.max_body, self.opts.prefix_only) catch |e| return self.finish(e);
            if (response) |res| return self.finish(res);
            if (n == 0) return self.finish(error.Framing);
        }
    }
};

// Incremental decoder. The caller retains the growing byte buffer. Completed
// chunk payloads are compacted into the space behind the parsing cursor.
pub const Frame = struct {
    status: usize = 0,
    offset: usize = 0,
    scanned: usize = 0,
    length: ?usize = null,
    chunked: bool = false,
    cursor: usize = 0,
    written: usize = 0,
    trailers: bool = false,

    fn number(bytes: []const u8, comptime base: u8) Failure!usize {
        if (bytes.len == 0) return error.Framing;
        for (bytes) |b| if (!std.ascii.isDigit(b) and (base == 10 or !std.ascii.isHex(b))) return error.Framing;
        return std.fmt.parseInt(usize, bytes, base) catch error.Framing;
    }

    fn parseHeader(self: *Frame, header: []const u8) Failure!void {
        var lines = std.mem.splitSequence(u8, header, "\r\n");
        const first = lines.first();
        if (first.len < 12 or (!std.mem.startsWith(u8, first, "HTTP/1.1 ") and !std.mem.startsWith(u8, first, "HTTP/1.0 ")) or (first.len > 12 and first[12] != ' ')) return error.Framing;
        self.status = try number(first[9..12], 10);
        if (self.status < 200) return error.Framing;
        while (lines.next()) |line| {
            const colon = std.mem.indexOfScalar(u8, line, ':') orelse return error.Framing;
            const name = line[0..colon];
            const value = std.mem.trim(u8, line[colon + 1 ..], " \t");
            if (std.ascii.eqlIgnoreCase(name, "Content-Length")) {
                if (self.length != null or self.chunked) return error.Framing;
                self.length = try number(value, 10);
            } else if (std.ascii.eqlIgnoreCase(name, "Transfer-Encoding")) {
                if (self.length != null or self.chunked or !std.ascii.eqlIgnoreCase(value, "chunked")) return error.Framing;
                self.chunked = true;
            }
        }
        if (self.status == 204 or self.status == 304) {
            self.length = 0;
            self.chunked = false;
        }
    }

    pub fn feed(self: *Frame, wire: []u8, eof: bool, limit: usize, prefix: bool) Failure!?Response {
        if (self.offset == 0) {
            const end = std.mem.indexOfPos(u8, wire, self.scanned, "\r\n\r\n") orelse {
                self.scanned = wire.len -| 3;
                if (wire.len > header_limit) return error.TooLarge;
                if (eof) return error.Framing;
                return null;
            };
            if (end > header_limit) return error.TooLarge;
            try self.parseHeader(wire[0..end]);
            self.offset = end + 4;
            self.cursor = self.offset;
            self.scanned = self.cursor;
        }
        const body = wire[self.offset..];
        if (!self.chunked) {
            if (!prefix and (self.length orelse body.len) > limit) return error.TooLarge;
            const size = @min(limit, self.length orelse limit);
            if ((self.length != null or prefix) and body.len >= size)
                return .{ .status = self.status, .body = body[0..size] };
            if (!eof) return null;
            if (self.length != null) return error.Framing;
            return .{ .status = self.status, .body = body };
        }
        while (true) {
            const end = std.mem.indexOfPos(u8, wire, self.scanned, "\r\n") orelse {
                self.scanned = @max(self.cursor, wire.len -| 1);
                if (eof) return error.Framing;
                return null;
            };
            const line = wire[self.cursor..end];
            if (self.trailers) {
                if (line.len == 0) return .{ .status = self.status, .body = body[0..self.written] };
                if (std.mem.indexOfScalar(u8, line, ':') == null) return error.Framing;
                self.cursor = end + 2;
                self.scanned = self.cursor;
                continue;
            }
            const size = try number(line[0 .. std.mem.indexOfScalar(u8, line, ';') orelse line.len], 16);
            const start = end + 2;
            if (size == 0) {
                self.trailers = true;
                self.cursor = start;
                self.scanned = start;
                continue;
            }
            if (!prefix and size > limit - self.written) return error.TooLarge;
            const take = @min(limit - self.written, size);
            const full = prefix and self.written + take == limit;
            if (wire.len - start < take + @as(usize, if (full) 0 else 2)) {
                if (eof) return error.Framing;
                self.scanned = end;
                return null;
            }
            if (!full and !std.mem.eql(u8, wire[start + take ..][0..2], "\r\n")) return error.Framing;
            std.mem.copyForwards(u8, body[self.written..][0..take], wire[start..][0..take]);
            self.written += take;
            if (full) return .{ .status = self.status, .body = body[0..self.written] };
            self.cursor = start + take + 2;
            self.scanned = self.cursor;
        }
    }
};

test "incremental response framing enforces decoded length and detects truncation" {
    var chunked = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2;foo=bar\r\nhe\r\n3\r\nllo\r\n0\r\nx: y\r\n\r\n".*;
    var frame: Frame = .{};
    for (1..chunked.len) |n| try std.testing.expect(try frame.feed(chunked[0..n], false, 5, false) == null);
    try std.testing.expectEqualStrings("hello", (try frame.feed(&chunked, false, 5, false)).?.body);
    var invalid = "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhi".*;
    frame = .{};
    try std.testing.expectError(error.Framing, frame.feed(&invalid, true, 5, false));
    frame = .{};
    try std.testing.expectError(error.TooLarge, frame.feed(&invalid, false, 4, false));
    frame = .{};
    try std.testing.expectEqualStrings("hi", (try frame.feed(&invalid, false, 2, true)).?.body);
    var mixed = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nTransfer-Encoding: chunked\r\n\r\n".*;
    frame = .{};
    try std.testing.expectError(error.Framing, frame.feed(&mixed, true, 5, false));
}

test "configuration pool retains hosts aliases in order without DNS or worker I/O" {
    const logger = core.ngx_log_init(@constCast(""), @constCast(""));
    const pool = core.ngx_create_pool(4096, logger) orelse return error.OutOfMemory;
    defer core.ngx_destroy_pool(pool);
    var service = NameService{ .upstream = null };
    var line = "127.0.0.2  node.example\tAuth # private".*;
    try service.addLine(pool, &line);
    @memset(&line, 0);
    try service.addLine(pool, "bad-ip auth");
    try service.addLine(pool, "::1 auth");
    var values: [16][]const u8 = undefined;
    try std.testing.expectEqual(2, service.lookup("AUTH.", &values));
    try std.testing.expectEqualStrings("127.0.0.2", values[0]);
    try std.testing.expectEqualStrings("::1", values[1]);
    try std.testing.expectEqual(1, service.lookup("Node.example", &values));
    try std.testing.expectEqual(0, service.lookup("private", &values));
    try std.testing.expectEqual(0, service.lookup("other", &values));
}
