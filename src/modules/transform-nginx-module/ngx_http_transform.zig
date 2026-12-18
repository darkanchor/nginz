const std = @import("std");
const ngx = @import("ngx");
const projection = @import("projection.zig");

const buf = ngx.buf;
const core = ngx.core;
const conf = ngx.conf;
const http = ngx.http;
const cjson = ngx.cjson;

const NGX_OK = core.NGX_OK;
const NGX_ERROR = core.NGX_ERROR;

const ngx_str_t = core.ngx_str_t;
const ngx_int_t = core.ngx_int_t;
const ngx_uint_t = core.ngx_uint_t;
const ngx_flag_t = core.ngx_flag_t;
const ngx_conf_t = conf.ngx_conf_t;
const ngx_buf_t = buf.ngx_buf_t;
const ngx_chain_t = buf.ngx_chain_t;
const ngx_command_t = conf.ngx_command_t;
const ngx_module_t = ngx.module.ngx_module_t;
const ngx_http_module_t = http.ngx_http_module_t;
const ngx_http_request_t = http.ngx_http_request_t;

const ngx_string = ngx.string.ngx_string;
const CJSON = cjson.CJSON;

extern var ngx_http_core_module: ngx_module_t;

// Location configuration
const transform_loc_conf = extern struct {
    enabled: ngx_flag_t,
    response_path: ngx_str_t, // JSON path like "$.data.items"
    response_max_size: usize,
    fields: ?*projection.Field,
};

// Request context for buffering response
const transform_ctx = extern struct {
    buffer: [*c]u8,
    buffer_len: usize,
    buffer_cap: usize,
    done: ngx_flag_t,
    rejected: ngx_flag_t,
    saw_flush: ngx_flag_t,
};

const DEFAULT_RESPONSE_MAX_SIZE: usize = 1024 * 1024;

fn isJsonContentType(content_type: ngx_str_t) bool {
    if (content_type.len == 0 or content_type.data == null) return false;
    var media_type: []const u8 = core.slicify(u8, content_type.data, content_type.len);
    if (std.mem.indexOfScalar(u8, media_type, ';')) |semi| media_type = media_type[0..semi];
    media_type = std.mem.trim(u8, media_type, " \t");
    return std.ascii.eqlIgnoreCase(media_type, "application/json");
}

fn encodeJsonString(value: ngx_str_t, pool: [*c]core.ngx_pool_t) ?ngx_str_t {
    const slice = core.slicify(u8, value.data, value.len);

    var escaped_len: usize = 2; // opening + closing quote
    for (slice) |c| {
        escaped_len += switch (c) {
            '"', '\\', '\n', '\r', '\t' => 2,
            else => if (c < 0x20) return null else 1,
        };
    }

    const out = core.castPtr(u8, core.ngx_pnalloc(pool, escaped_len)) orelse return null;
    var pos: usize = 0;
    out[pos] = '"';
    pos += 1;

    for (slice) |c| {
        switch (c) {
            '"', '\\' => {
                out[pos] = '\\';
                out[pos + 1] = c;
                pos += 2;
            },
            '\n' => {
                out[pos] = '\\';
                out[pos + 1] = 'n';
                pos += 2;
            },
            '\r' => {
                out[pos] = '\\';
                out[pos + 1] = 'r';
                pos += 2;
            },
            '\t' => {
                out[pos] = '\\';
                out[pos + 1] = 't';
                pos += 2;
            },
            else => {
                out[pos] = c;
                pos += 1;
            },
        }
    }

    out[pos] = '"';
    return ngx_str_t{ .data = out, .len = escaped_len };
}

// Extract JSON at path and serialize result
fn extractJsonPath(json_str: ngx_str_t, path: []const u8, pool: [*c]core.ngx_pool_t) ?ngx_str_t {
    var cj = CJSON.init(pool);

    // Parse JSON
    const json = cj.decode(json_str) catch return null;
    defer cj.free(json);

    // Query the path (CJSON.query handles $. prefix and dot notation)
    const result = CJSON.query(json, path) orelse return null;

    if (CJSON.stringValue(result)) |string_value| {
        return encodeJsonString(string_value, pool);
    }

    // Encode result back to string
    return cj.encode(result) catch return null;
}

// Append data to context buffer
fn appendToBuffer(ctx: [*c]transform_ctx, data: []const u8, max_size: usize, pool: [*c]core.ngx_pool_t) bool {
    const new_len = std.math.add(usize, ctx.*.buffer_len, data.len) catch return false;
    if (new_len > max_size) return false;

    // Grow buffer if needed
    if (new_len > ctx.*.buffer_cap) {
        const doubled = std.math.mul(usize, ctx.*.buffer_cap, 2) catch max_size;
        const new_cap = if (ctx.*.buffer_cap == 0) @min(4096, max_size) else @min(doubled, max_size);
        const final_cap = @max(new_cap, new_len);

        const new_buf = core.castPtr(u8, core.ngx_pnalloc(pool, final_cap)) orelse return false;

        if (ctx.*.buffer_len > 0 and ctx.*.buffer != null) {
            @memcpy(core.slicify(u8, new_buf, ctx.*.buffer_len), core.slicify(u8, ctx.*.buffer, ctx.*.buffer_len));
        }

        ctx.*.buffer = new_buf;
        ctx.*.buffer_cap = final_cap;
    }

    // Copy data
    @memcpy(core.slicify(u8, ctx.*.buffer + ctx.*.buffer_len, data.len), data);
    ctx.*.buffer_len = new_len;
    return true;
}

fn consumeBuffer(b: [*c]ngx_buf_t) void {
    if (buf.ngx_buf_in_memory(b)) b.*.pos = b.*.last;
    if (b.*.flags.in_file) b.*.file_pos = b.*.file_last;
}

fn appendInputBuffer(ctx: [*c]transform_ctx, b: [*c]ngx_buf_t, max_size: usize, pool: [*c]core.ngx_pool_t) bool {
    const chunk_len_off = buf.ngx_buf_size(b);
    if (chunk_len_off < 0) return false;
    const chunk_len: usize = @intCast(chunk_len_off);
    if (chunk_len == 0) return true;

    if (buf.ngx_buf_in_memory(b)) {
        return appendToBuffer(ctx, core.slicify(u8, b.*.pos, chunk_len), max_size, pool);
    }

    if (b.*.flags.in_file and b.*.file != null) {
        const new_len = std.math.add(usize, ctx.*.buffer_len, chunk_len) catch return false;
        if (new_len > max_size) return false;
        const scratch = core.castPtr(u8, core.ngx_pnalloc(pool, chunk_len)) orelse return false;
        const read_len = ngx.file.ngx_read_file(b.*.file, scratch, chunk_len, b.*.file_pos);
        if (read_len == NGX_ERROR or @as(usize, @intCast(read_len)) != chunk_len) return false;
        return appendToBuffer(ctx, core.slicify(u8, scratch, chunk_len), max_size, pool);
    }

    return false;
}

fn sendEmptyLastBuffer(r: [*c]ngx_http_request_t) ngx_int_t {
    const out_buf = core.castPtr(ngx_buf_t, core.ngx_pcalloc(r.*.pool, @sizeOf(ngx_buf_t))) orelse return NGX_ERROR;
    out_buf.*.flags.last_buf = (r == r.*.main);
    out_buf.*.flags.sync = (r != r.*.main);
    out_buf.*.flags.last_in_chain = true;
    var out_chain = ngx_chain_t{ .buf = out_buf, .next = null };
    if (ngx_http_transform_next_body_filter) |next| return next(r, &out_chain);
    return NGX_OK;
}

// Body filter - buffers and transforms response
var ngx_http_transform_next_body_filter: http.ngx_http_output_body_filter_pt = null;

export fn ngx_http_transform_body_filter(r: [*c]ngx_http_request_t, in: [*c]ngx_chain_t) callconv(.c) ngx_int_t {
    const lccf = core.castPtr(
        transform_loc_conf,
        conf.ngx_http_get_module_loc_conf(r, &ngx_http_transform_filter_module),
    ) orelse {
        if (ngx_http_transform_next_body_filter) |next| return next(r, in);
        return NGX_OK;
    };

    if (in == null or !applies(r, lccf)) {
        if (ngx_http_transform_next_body_filter) |next| return next(r, in);
        return NGX_OK;
    }

    const ctx = http.ngz_http_get_module_ctx(transform_ctx, r, &ngx_http_transform_filter_module) catch return NGX_ERROR;
    if (ctx.*.done == 1) {
        if (lccf.*.fields != null) return NGX_ERROR;
        if (ngx_http_transform_next_body_filter) |next| return next(r, in);
        return NGX_OK;
    }

    if (ctx.*.rejected == 1) {
        var rejected_chain = in;
        var rejected_last = false;
        while (rejected_chain != null) : (rejected_chain = rejected_chain.*.next) {
            if (rejected_chain.*.buf == null) continue;
            const b = rejected_chain.*.buf;
            if (b.*.flags.last_buf or (r != r.*.main and b.*.flags.last_in_chain)) rejected_last = true;
            consumeBuffer(b);
        }
        if (!rejected_last) return NGX_OK;
        ctx.*.done = 1;
        return sendEmptyLastBuffer(r);
    }

    // Buffer incoming data
    var cl = in;
    var is_last = false;
    while (cl != null) : (cl = cl.*.next) {
        const b = cl.*.buf;
        if (b == null) continue;

        if (buf.ngx_buf_size(b) > 0) {
            if (!appendInputBuffer(ctx, b, lccf.*.response_max_size, r.*.pool)) {
                return NGX_ERROR;
            }
        }

        if (b.*.flags.flush) ctx.*.saw_flush = 1;
        if (b.*.flags.last_buf or (r != r.*.main and b.*.flags.last_in_chain)) {
            is_last = true;
        }
        consumeBuffer(b);
    }

    // If not done buffering, return OK (don't pass to next filter yet)
    if (!is_last) {
        return NGX_OK;
    }

    ctx.*.done = 1;

    const buffered = ngx_str_t{ .data = ctx.*.buffer, .len = ctx.*.buffer_len };
    // Headers are already committed. A failed projection returns an empty
    // object, never a partial projection or the original upstream document.
    const output = if (lccf.*.fields != null)
        projection.project(r.*.pool, buffered, lccf.*.fields, lccf.*.response_max_size) orelse ngx_string("{}")
    else
        extractJsonPath(buffered, ngx.string.make_slice(lccf.*.response_path), r.*.pool) orelse buffered;

    // Create new buffer with content
    const out_buf = core.castPtr(ngx_buf_t, core.ngx_pcalloc(r.*.pool, @sizeOf(ngx_buf_t))) orelse return NGX_ERROR;

    out_buf.*.pos = output.data;
    out_buf.*.last = output.data + output.len;
    out_buf.*.flags.memory = true;
    out_buf.*.flags.last_buf = (r == r.*.main);
    out_buf.*.flags.last_in_chain = true;
    out_buf.*.flags.flush = ctx.*.saw_flush == 1;

    var out_chain: ngx_chain_t = undefined;
    out_chain.buf = out_buf;
    out_chain.next = null;

    if (ngx_http_transform_next_body_filter) |next| {
        return next(r, &out_chain);
    }
    return NGX_OK;
}

// Header filter - clear content length since we'll change it
var ngx_http_transform_next_header_filter: http.ngx_http_output_header_filter_pt = null;

fn applies(r: [*c]ngx_http_request_t, loc: [*c]transform_loc_conf) bool {
    if (loc.*.fields != null) return true;
    return r == r.*.main and loc.*.response_path.len > 0 and isJsonContentType(r.*.headers_out.content_type);
}

export fn ngx_http_transform_header_filter(r: [*c]ngx_http_request_t) callconv(.c) ngx_int_t {
    const lccf = core.castPtr(
        transform_loc_conf,
        conf.ngx_http_get_module_loc_conf(r, &ngx_http_transform_filter_module),
    ) orelse {
        if (ngx_http_transform_next_header_filter) |next| return next(r);
        return NGX_OK;
    };

    if (applies(r, lccf)) {
        const ctx = http.ngz_http_get_module_ctx(transform_ctx, r, &ngx_http_transform_filter_module) catch return NGX_ERROR;
        const length = r.*.headers_out.content_length_n;
        const projecting = lccf.*.fields != null;
        const encoded = r.*.headers_out.content_encoding;
        const invalid = projecting and (!isJsonContentType(r.*.headers_out.content_type) or
            (encoded != null and encoded.*.hash != 0) or lccf.*.response_max_size < 2);
        http.ngx_http_clear_content_length(r);
        if (projecting) {
            http.ngx_http_clear_accept_ranges(r);
            http.ngx_http_clear_etag(r);
            http.ngx_http_clear_last_modified(r);
        }
        if (invalid or length < 0 or @as(usize, @intCast(length)) > lccf.*.response_max_size) {
            ctx.*.rejected = 1;
            // The nginx special response handler generates HTML for local
            // policy failures. Drop that body without masking e.g. a 429
            // and its Retry-After. Keep the legacy extraction contract.
            if (!projecting or r.*.err_status < 400) {
                r.*.headers_out.status = http.NGX_HTTP_BAD_GATEWAY;
                r.*.headers_out.status_line = ngx_str_t{ .len = 0, .data = null };
            }
            r.*.headers_out.content_length_n = 0;
            if (projecting and encoded != null) {
                encoded.*.hash = 0;
                r.*.headers_out.content_encoding = null;
            }
        }
    }

    if (ngx_http_transform_next_header_filter) |next| return next(r);
    return NGX_OK;
}

fn create_loc_conf(cf: [*c]ngx_conf_t) callconv(.c) ?*anyopaque {
    if (core.ngz_pcalloc_c(transform_loc_conf, cf.*.pool)) |p| {
        p.*.enabled = 0;
        p.*.response_path = ngx_str_t{ .len = 0, .data = null };
        p.*.response_max_size = conf.NGX_CONF_UNSET_SIZE;
        return p;
    }
    return null;
}

fn merge_loc_conf(
    cf: [*c]ngx_conf_t,
    parent: ?*anyopaque,
    child: ?*anyopaque,
) callconv(.c) [*c]u8 {
    _ = cf;
    const prev = core.castPtr(transform_loc_conf, parent) orelse return conf.NGX_CONF_OK;
    const c = core.castPtr(transform_loc_conf, child) orelse return conf.NGX_CONF_OK;

    if (c.*.enabled == 0) {
        c.*.enabled = prev.*.enabled;
        c.*.response_path = prev.*.response_path;
        c.*.fields = prev.*.fields;
    }
    if (c.*.response_max_size == conf.NGX_CONF_UNSET_SIZE) {
        c.*.response_max_size = if (prev.*.response_max_size == conf.NGX_CONF_UNSET_SIZE)
            DEFAULT_RESPONSE_MAX_SIZE
        else
            prev.*.response_max_size;
    }

    return conf.NGX_CONF_OK;
}

fn ngx_conf_set_transform(
    cf: [*c]ngx_conf_t,
    cmd: [*c]ngx_command_t,
    loc: ?*anyopaque,
) callconv(.c) [*c]u8 {
    _ = cmd;
    if (core.castPtr(transform_loc_conf, loc)) |lccf| {
        if (lccf.*.fields != null) return @constCast("cannot mix transform_response and transform_field");
        lccf.*.enabled = 1;
        // Get the path argument
        var i: ngx_uint_t = 1;
        if (ngx.array.ngx_array_next(ngx_str_t, cf.*.args, &i)) |arg| {
            lccf.*.response_path = arg.*;
        }
    }
    return conf.NGX_CONF_OK;
}

fn setTransformField(cf: [*c]ngx_conf_t, cmd: [*c]ngx_command_t, loc: ?*anyopaque) callconv(.c) [*c]u8 {
    _ = cmd;
    const c = core.castPtr(transform_loc_conf, loc) orelse return conf.NGX_CONF_ERROR;
    if (c.*.enabled == 1 and c.*.fields == null) return @constCast("cannot mix transform_response and transform_field");
    c.*.enabled = 1;
    return projection.add(cf, &c.*.fields);
}

fn postconfiguration(cf: [*c]ngx_conf_t) callconv(.c) ngx_int_t {
    _ = cf;
    // Install header filter
    ngx_http_transform_next_header_filter = http.ngx_http_top_header_filter;
    http.ngx_http_top_header_filter = ngx_http_transform_header_filter;

    // Install body filter
    ngx_http_transform_next_body_filter = http.ngx_http_top_body_filter;
    http.ngx_http_top_body_filter = ngx_http_transform_body_filter;

    return NGX_OK;
}

export const ngx_http_transform_filter_module_ctx = ngx_http_module_t{
    .preconfiguration = null,
    .postconfiguration = postconfiguration,
    .create_main_conf = null,
    .init_main_conf = null,
    .create_srv_conf = null,
    .merge_srv_conf = null,
    .create_loc_conf = create_loc_conf,
    .merge_loc_conf = merge_loc_conf,
};

export const ngx_http_transform_commands = [_]ngx_command_t{
    ngx_command_t{
        .name = ngx_string("transform_response"),
        .type = conf.NGX_HTTP_LOC_CONF | conf.NGX_CONF_TAKE1,
        .set = ngx_conf_set_transform,
        .conf = conf.NGX_HTTP_LOC_CONF_OFFSET,
        .offset = 0,
        .post = null,
    },
    ngx_command_t{
        .name = ngx_string("transform_field"),
        .type = conf.NGX_HTTP_LOC_CONF | conf.NGX_CONF_TAKE2,
        .set = setTransformField,
        .conf = conf.NGX_HTTP_LOC_CONF_OFFSET,
        .offset = 0,
        .post = null,
    },
    ngx_command_t{
        .name = ngx_string("transform_response_max_size"),
        .type = conf.NGX_HTTP_LOC_CONF | conf.NGX_CONF_TAKE1,
        .set = conf.ngx_conf_set_size_slot,
        .conf = conf.NGX_HTTP_LOC_CONF_OFFSET,
        .offset = @offsetOf(transform_loc_conf, "response_max_size"),
        .post = null,
    },
    conf.ngx_null_command,
};

export var ngx_http_transform_filter_module = ngx.module.make_module(
    @constCast(&ngx_http_transform_commands),
    @constCast(&ngx_http_transform_filter_module_ctx),
);

test "projection preserves numeric tokens and checks the final encoded length" {
    const log = core.ngx_log_init(core.c_str(""), core.c_str(""));
    const pool = core.ngx_create_pool(4096, log);
    defer core.ngx_destroy_pool(pool);

    var segment = projection.Segment{ .key = @constCast("data") };
    var field = projection.Field{
        .name = ngx_string("item"),
        .path = &segment,
        .next = null,
    };
    const source = ngx_string(
        \\{"private":1,"data":[9007199254740993,1.000e-2,{"key":"a\nb"}]}
    );
    const expected =
        \\{"item":[9007199254740993,1.000e-2,{"key":"a\nb"}]}
    ;
    const result = projection.project(pool, source, &field, expected.len) orelse return error.MissingProjection;
    try std.testing.expectEqualStrings(expected, ngx.string.make_slice(result));
    try std.testing.expect(projection.project(pool, source, &field, expected.len - 1) == null);
}
