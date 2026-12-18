const std = @import("std");
const ngx = @import("ngx");

const buf = ngx.buf;
const core = ngx.core;
const conf = ngx.conf;
const log = ngx.log;
const http = ngx.http;
const cjson = ngx.cjson;
const CJSON = cjson.CJSON;

const NGX_OK = core.NGX_OK;
const NGX_DONE = core.NGX_DONE;
const NGX_AGAIN = core.NGX_AGAIN;
const NGX_ERROR = core.NGX_ERROR;
const NGX_DECLINED = core.NGX_DECLINED;

const ngx_str_t = core.ngx_str_t;
const ngx_int_t = core.ngx_int_t;
const ngx_uint_t = core.ngx_uint_t;
const ngx_flag_t = core.ngx_flag_t;
const ngx_pool_t = core.ngx_pool_t;
const ngx_conf_t = conf.ngx_conf_t;
const ngx_buf_t = buf.ngx_buf_t;
const ngx_chain_t = buf.ngx_chain_t;
const ngx_command_t = conf.ngx_command_t;
const ngx_module_t = ngx.module.ngx_module_t;
const ngx_http_module_t = http.ngx_http_module_t;
const ngx_http_request_t = http.ngx_http_request_t;

const ngx_string = ngx.string.ngx_string;
const NArray = ngx.array.NArray;

extern var ngx_http_core_module: ngx_module_t;

const jsonschema_loc_conf = extern struct {
    enabled: ngx_flag_t,
    schema: ngx_str_t, // inline schema JSON string
    schema_json: [*c]cjson.cJSON,
    body_max_size: usize,
};

const DEFAULT_BODY_MAX_SIZE: usize = 1024 * 1024;
const NGX_HTTP_REQUEST_ENTITY_TOO_LARGE: ngx_int_t = 413;

fn isJsonContentType(content_type: ngx_str_t) bool {
    if (content_type.len == 0 or content_type.data == null) return false;
    var media_type: []const u8 = core.slicify(u8, content_type.data, content_type.len);
    if (std.mem.indexOfScalar(u8, media_type, ';')) |semi| media_type = media_type[0..semi];
    media_type = std.mem.trim(u8, media_type, " \t");
    return std.ascii.eqlIgnoreCase(media_type, "application/json");
}

// Request context for tracking validation state
const jsonschema_ctx = extern struct {
    done: ngx_flag_t,
    waiting_body: ngx_flag_t,
    lccf: [*c]jsonschema_loc_conf,
};

// Validation result
const ValidationResult = struct {
    valid: bool,
    error_path: []const u8,
    error_message: []const u8,
};

// Maximum recursion depth to prevent stack overflow
const MAX_VALIDATION_DEPTH = 100;

const MAX_VALIDATION_VISITS = 10_000;

const ValidationState = struct {
    remaining: usize = MAX_VALIDATION_VISITS,
    path_buf: [1024]u8 = undefined,

    fn visit(self: *ValidationState) bool {
        if (self.remaining == 0) return false;
        self.remaining -= 1;
        return true;
    }

    // Count comparisons too. Repeated linear lookups on wide objects can
    // otherwise cost far more than the number of values in the document.
    fn lookup(self: *ValidationState, obj: [*c]cjson.cJSON, key: []const u8) ![*c]cjson.cJSON {
        if (!self.visit()) return error.VisitLimit;
        var entry = obj.*.child;
        while (entry != null) : (entry = entry.*.next) {
            if (!self.visit()) return error.VisitLimit;
            if (std.mem.eql(u8, std.mem.span(entry.*.string), key)) return entry;
        }
        return null;
    }

    // Siblings reuse the suffix. The first failure stops traversal, so the
    // reported path remains valid until the caller writes the error response.
    fn childPath(self: *ValidationState, path: []const u8, comptime fmt: []const u8, args: anytype) []const u8 {
        if (path.len == 1) self.path_buf[0] = '$';
        const suffix = std.fmt.bufPrint(self.path_buf[path.len..], fmt, args) catch return path;
        return self.path_buf[0 .. path.len + suffix.len];
    }
};

fn invalid(path: []const u8, message: []const u8) ValidationResult {
    return .{ .valid = false, .error_path = path, .error_message = message };
}

fn visitLimit(path: []const u8) ValidationResult {
    return invalid(path, "validation visit limit exceeded");
}

fn schemaCount(node: [*c]cjson.cJSON) ?usize {
    const n = CJSON.floatValue(node) orelse return null;
    if (!std.math.isFinite(n) or n < 0 or n > std.math.maxInt(u32) or @trunc(n) != n) return null;
    return @intFromFloat(n);
}

fn validateSchemaDefinition(schema: [*c]cjson.cJSON, depth: usize) bool {
    if (schema == core.nullptr(cjson.cJSON) or cjson.cJSON_IsObject(schema) != 1 or depth > MAX_VALIDATION_DEPTH) return false;

    var min_items: usize = 0;
    var max_items: usize = std.math.maxInt(usize);
    var it = CJSON.Iterator.init(schema);
    while (it.next()) |keyword| {
        if (keyword.*.string == core.nullptr(u8)) return false;
        const name = std.mem.span(keyword.*.string);

        if (std.mem.eql(u8, name, "type")) {
            const value = CJSON.stringValue(keyword) orelse return false;
            const type_name = core.slicify(u8, value.data, value.len);
            if (!std.mem.eql(u8, type_name, "string") and
                !std.mem.eql(u8, type_name, "number") and
                !std.mem.eql(u8, type_name, "integer") and
                !std.mem.eql(u8, type_name, "boolean") and
                !std.mem.eql(u8, type_name, "object") and
                !std.mem.eql(u8, type_name, "array") and
                !std.mem.eql(u8, type_name, "null")) return false;
            continue;
        }

        if (std.mem.eql(u8, name, "required")) {
            if (cjson.cJSON_IsArray(keyword) != 1) return false;
            var required_it = CJSON.Iterator.init(keyword);
            while (required_it.next()) |entry| _ = CJSON.stringValue(entry) orelse return false;
            continue;
        }

        if (std.mem.eql(u8, name, "properties")) {
            if (cjson.cJSON_IsObject(keyword) != 1) return false;
            var properties_it = CJSON.Iterator.init(keyword);
            while (properties_it.next()) |property_schema| {
                if (!validateSchemaDefinition(property_schema, depth + 1)) return false;
            }
            continue;
        }

        if (std.mem.eql(u8, name, "items")) {
            if (!validateSchemaDefinition(keyword, depth + 1)) return false;
            continue;
        }
        if (std.mem.eql(u8, name, "additionalProperties")) {
            _ = CJSON.boolValue(keyword) orelse return false;
            continue;
        }
        if (std.mem.eql(u8, name, "minItems")) {
            min_items = schemaCount(keyword) orelse return false;
            continue;
        }
        if (std.mem.eql(u8, name, "maxItems")) {
            max_items = schemaCount(keyword) orelse return false;
            continue;
        }
        if (std.mem.eql(u8, name, "minLength") or std.mem.eql(u8, name, "maxLength")) {
            _ = schemaCount(keyword) orelse return false;
            continue;
        }

        if (std.mem.eql(u8, name, "minimum") or std.mem.eql(u8, name, "maximum")) {
            _ = CJSON.floatValue(keyword) orelse return false;
            continue;
        }

        return false;
    }

    return min_items <= max_items;
}

// Validate JSON value against schema
fn validateValue(
    value: [*c]cjson.cJSON,
    schema: [*c]cjson.cJSON,
    path: []const u8,
    depth: usize,
    state: *ValidationState,
) ValidationResult {
    if (!state.visit()) return visitLimit(path);
    // Prevent infinite recursion
    if (depth > MAX_VALIDATION_DEPTH) {
        return ValidationResult{ .valid = false, .error_path = path, .error_message = "schema too deep" };
    }
    if (value == core.nullptr(cjson.cJSON) or schema == core.nullptr(cjson.cJSON)) {
        return ValidationResult{ .valid = true, .error_path = "", .error_message = "" };
    }

    // Check type constraint
    const type_node = cjson.cJSON_GetObjectItem(schema, "type");
    if (type_node != core.nullptr(cjson.cJSON)) {
        if (CJSON.stringValue(type_node)) |type_str| {
            const type_slice = core.slicify(u8, type_str.data, type_str.len);

            if (std.mem.eql(u8, type_slice, "string")) {
                if (cjson.cJSON_IsString(value) != 1) {
                    return ValidationResult{ .valid = false, .error_path = path, .error_message = "must be a string" };
                }
            } else if (std.mem.eql(u8, type_slice, "number")) {
                if (cjson.cJSON_IsNumber(value) != 1) {
                    return ValidationResult{ .valid = false, .error_path = path, .error_message = "must be a number" };
                }
            } else if (std.mem.eql(u8, type_slice, "integer")) {
                if (cjson.cJSON_IsNumber(value) != 1) {
                    return ValidationResult{ .valid = false, .error_path = path, .error_message = "must be an integer" };
                }
                if (CJSON.floatValue(value)) |float_val| {
                    const truncated = @trunc(float_val);
                    if (float_val != truncated) {
                        return ValidationResult{ .valid = false, .error_path = path, .error_message = "must be an integer" };
                    }
                }
            } else if (std.mem.eql(u8, type_slice, "boolean")) {
                if (cjson.cJSON_IsBool(value) != 1) {
                    return ValidationResult{ .valid = false, .error_path = path, .error_message = "must be a boolean" };
                }
            } else if (std.mem.eql(u8, type_slice, "object")) {
                if (cjson.cJSON_IsObject(value) != 1) {
                    return ValidationResult{ .valid = false, .error_path = path, .error_message = "must be an object" };
                }
            } else if (std.mem.eql(u8, type_slice, "array")) {
                if (cjson.cJSON_IsArray(value) != 1) {
                    return ValidationResult{ .valid = false, .error_path = path, .error_message = "must be an array" };
                }
            } else if (std.mem.eql(u8, type_slice, "null")) {
                if (cjson.cJSON_IsNull(value) != 1) {
                    return ValidationResult{ .valid = false, .error_path = path, .error_message = "must be null" };
                }
            }
        }
    }

    if (cjson.cJSON_IsArray(value) == 1) {
        const items = cjson.cJSON_GetObjectItemCaseSensitive(schema, "items");
        const min = schemaCount(cjson.cJSON_GetObjectItemCaseSensitive(schema, "minItems")) orelse 0;
        const max = schemaCount(cjson.cJSON_GetObjectItemCaseSensitive(schema, "maxItems")) orelse std.math.maxInt(usize);
        if (items != null or min != 0 or max != std.math.maxInt(usize)) {
            var count: usize = 0;
            var it = CJSON.Iterator.init(value);
            while (it.next()) |item| : (count += 1) {
                if (count >= max) return invalid(path, "too many items");
                if (items != null) {
                    const child = state.childPath(path, "[{d}]", .{count});
                    const result = validateValue(item, items, child, depth + 1, state);
                    if (!result.valid) return result;
                } else if (!state.visit()) return visitLimit(path);
            }
            if (count < min) return invalid(path, "too few items");
        }
    }

    if (cjson.cJSON_IsObject(value) == 1) {
        const required = cjson.cJSON_GetObjectItemCaseSensitive(schema, "required");
        if (required != null) {
            var it = CJSON.Iterator.init(required);
            while (it.next()) |req| {
                const key = std.mem.span(req.*.valuestring);
                const field = state.lookup(value, key) catch return visitLimit(path);
                if (field == null) return invalid(path, "missing required field");
            }
        }

        const props = cjson.cJSON_GetObjectItemCaseSensitive(schema, "properties");
        const allow_extra = CJSON.boolValue(cjson.cJSON_GetObjectItemCaseSensitive(schema, "additionalProperties")) orelse true;
        if (props != null or !allow_extra) {
            var it = CJSON.Iterator.init(value);
            while (it.next()) |field| {
                const key = std.mem.span(field.*.string);
                const rule = if (props != null) state.lookup(props, key) catch return visitLimit(path) else null;
                if (rule == null) {
                    if (!allow_extra) return invalid(path, "additional property not allowed");
                    continue;
                }
                const child = state.childPath(path, ".{s}", .{key});
                const result = validateValue(field, rule, child, depth + 1, state);
                if (!result.valid) return result;
            }
        }
    }

    // Check minLength for strings
    if (cjson.cJSON_IsString(value) == 1) {
        const min_len_node = cjson.cJSON_GetObjectItem(schema, "minLength");
        if (min_len_node != core.nullptr(cjson.cJSON)) {
            if (CJSON.intValue(min_len_node)) |min_len| {
                if (CJSON.stringValue(value)) |str_val| {
                    if (str_val.len < @as(usize, @intCast(min_len))) {
                        return ValidationResult{ .valid = false, .error_path = path, .error_message = "string too short" };
                    }
                }
            }
        }

        const max_len_node = cjson.cJSON_GetObjectItem(schema, "maxLength");
        if (max_len_node != core.nullptr(cjson.cJSON)) {
            if (CJSON.intValue(max_len_node)) |max_len| {
                if (CJSON.stringValue(value)) |str_val| {
                    if (str_val.len > @as(usize, @intCast(max_len))) {
                        return ValidationResult{ .valid = false, .error_path = path, .error_message = "string too long" };
                    }
                }
            }
        }
    }

    // Check minimum/maximum for numbers
    if (cjson.cJSON_IsNumber(value) == 1) {
        const min_node = cjson.cJSON_GetObjectItem(schema, "minimum");
        if (min_node != core.nullptr(cjson.cJSON)) {
            if (CJSON.floatValue(min_node)) |min_val| {
                if (CJSON.floatValue(value)) |val| {
                    if (val < min_val) {
                        return ValidationResult{ .valid = false, .error_path = path, .error_message = "number below minimum" };
                    }
                }
            }
        }

        const max_node = cjson.cJSON_GetObjectItem(schema, "maximum");
        if (max_node != core.nullptr(cjson.cJSON)) {
            if (CJSON.floatValue(max_node)) |max_val| {
                if (CJSON.floatValue(value)) |val| {
                    if (val > max_val) {
                        return ValidationResult{ .valid = false, .error_path = path, .error_message = "number above maximum" };
                    }
                }
            }
        }
    }

    return ValidationResult{ .valid = true, .error_path = "", .error_message = "" };
}

// Send error response
fn sendErrorResponseStatus(r: [*c]ngx_http_request_t, message: []const u8, status: ngx_uint_t, path: []const u8) ngx_int_t {
    // Set content type
    const content_type = ngx_string("application/json");
    r.*.headers_out.content_type = content_type;
    r.*.headers_out.content_type_len = content_type.len;
    r.*.headers_out.status = @intCast(status);

    // Build error response
    const error_template = "{\"error\":\"validation_failed\",\"message\":\"";
    const error_suffix = "\"}";
    const path_prefix = "\",\"path\":\"";
    const path_len = if (path.len == 0) 0 else path_prefix.len + path.len + ngx.string.ngx_escape_json(null, path.ptr, path.len);
    const response_len = error_template.len + message.len + path_len + error_suffix.len;

    const buf_mem = core.ngx_pnalloc(r.*.pool, response_len) orelse return NGX_ERROR;
    const buf_ptr = core.castPtr(u8, buf_mem) orelse return NGX_ERROR;
    const response_buf = core.slicify(u8, buf_ptr, response_len);

    @memcpy(response_buf[0..error_template.len], error_template);
    @memcpy(response_buf[error_template.len..][0..message.len], message);
    const pos = error_template.len + message.len;
    if (path.len != 0) {
        @memcpy(response_buf[pos..][0..path_prefix.len], path_prefix);
        _ = ngx.string.ngx_escape_json(buf_ptr + pos + path_prefix.len, path.ptr, path.len);
    }
    @memcpy(response_buf[pos + path_len ..], error_suffix);

    r.*.headers_out.content_length_n = @intCast(response_len);

    const header_rc = http.ngx_http_send_header(r);
    if (header_rc == NGX_ERROR or header_rc > NGX_OK) {
        return header_rc;
    }
    if (r.*.method == http.NGX_HTTP_HEAD or r.*.flags1.header_only) {
        return NGX_OK;
    }

    // Create output buffer
    const b = core.castPtr(ngx_buf_t, core.ngx_pcalloc(r.*.pool, @sizeOf(ngx_buf_t))) orelse return NGX_ERROR;

    b.*.pos = buf_ptr;
    b.*.last = buf_ptr + response_len;
    b.*.flags.memory = true;
    b.*.flags.last_buf = (r == r.*.main);
    b.*.flags.last_in_chain = true;

    var out: ngx_chain_t = undefined;
    out.buf = b;
    out.next = null;

    return http.ngx_http_output_filter(r, &out);
}

fn sendErrorResponse(r: [*c]ngx_http_request_t, message: []const u8) ngx_int_t {
    return sendErrorResponseStatus(r, message, 400, "");
}

// Read request body and validate
export fn ngx_http_jsonschema_body_handler(r: [*c]ngx_http_request_t) callconv(.c) void {
    const rctx = core.castPtr(jsonschema_ctx, r.*.ctx[ngx_http_jsonschema_module.ctx_index]) orelse {
        http.ngx_http_finalize_request(r, NGX_ERROR);
        return;
    };
    rctx.*.waiting_body = 0;

    if (r.*.request_body != null and r.*.request_body.*.temp_file != null) {
        _ = sendErrorResponseStatus(r, "request body requires file buffering", NGX_HTTP_REQUEST_ENTITY_TOO_LARGE, "");
        http.ngx_http_finalize_request(r, NGX_DONE);
        return;
    }

    // Check if request body exists
    if (r.*.request_body == null or r.*.request_body.*.bufs == null) {
        rctx.*.done = 1;
        r.*.write_event_handler = http.ngx_http_core_run_phases;
        http.ngx_http_core_run_phases(r);
        return;
    }

    // Collect request body into a single buffer
    var body_len: usize = 0;
    var chain = r.*.request_body.*.bufs;
    while (chain != null) : (chain = chain.*.next) {
        if (chain.*.buf != null) {
            const chunk_len_off = buf.ngx_buf_size(chain.*.buf);
            if (chunk_len_off < 0) {
                http.ngx_http_finalize_request(r, NGX_ERROR);
                return;
            }
            body_len = std.math.add(usize, body_len, @as(usize, @intCast(chunk_len_off))) catch {
                http.ngx_http_finalize_request(r, NGX_ERROR);
                return;
            };
            if (body_len > rctx.*.lccf.*.body_max_size) {
                _ = sendErrorResponseStatus(r, "request body exceeds jsonschema_body_max_size", NGX_HTTP_REQUEST_ENTITY_TOO_LARGE, "");
                http.ngx_http_finalize_request(r, NGX_DONE);
                return;
            }
        }
    }

    if (body_len == 0) {
        rctx.*.done = 1;
        r.*.write_event_handler = http.ngx_http_core_run_phases;
        http.ngx_http_core_run_phases(r);
        return;
    }

    // Allocate body buffer
    const body_buf = core.ngx_pnalloc(r.*.pool, body_len) orelse {
        http.ngx_http_finalize_request(r, NGX_ERROR);
        return;
    };
    const body_ptr = core.castPtr(u8, body_buf) orelse {
        http.ngx_http_finalize_request(r, NGX_ERROR);
        return;
    };

    // Copy body data
    var offset: usize = 0;
    chain = r.*.request_body.*.bufs;
    while (chain != null) : (chain = chain.*.next) {
        if (chain.*.buf != null) {
            const b = chain.*.buf;
            const chunk_len = @intFromPtr(b.*.last) - @intFromPtr(b.*.pos);
            if (chunk_len > 0) {
                @memcpy(body_ptr[offset..][0..chunk_len], core.slicify(u8, b.*.pos, chunk_len));
                offset += chunk_len;
            }
        }
    }

    const body = ngx_str_t{ .len = body_len, .data = body_ptr };

    // Parse request body as JSON
    var cj = CJSON.init(r.*.pool);
    const json_value = cj.decodeStrict(body) catch {
        _ = sendErrorResponse(r, "invalid JSON");
        http.ngx_http_finalize_request(r, NGX_DONE);
        return;
    };

    // Validate
    var state = ValidationState{};
    const result = validateValue(json_value, rctx.*.lccf.*.schema_json, "$", 0, &state);
    if (!result.valid) {
        _ = sendErrorResponseStatus(r, result.error_message, 400, result.error_path);
        http.ngx_http_finalize_request(r, NGX_DONE);
        return;
    }

    // Validation passed - continue to content phase
    rctx.*.done = 1;
    //    http.ngx_http_finalize_request(r, NGX_DECLINED);
    r.*.write_event_handler = http.ngx_http_core_run_phases;
    http.ngx_http_core_run_phases(r);
}

// Access phase handler
export fn ngx_http_jsonschema_access_handler(r: [*c]ngx_http_request_t) callconv(.c) ngx_int_t {
    const lccf = core.castPtr(
        jsonschema_loc_conf,
        conf.ngx_http_get_module_loc_conf(r, &ngx_http_jsonschema_module),
    ) orelse return NGX_DECLINED;

    if (lccf.*.enabled != 1) {
        return NGX_DECLINED;
    }

    // Only validate POST/PUT/PATCH requests with body
    if (r.*.method != http.NGX_HTTP_POST and
        r.*.method != http.NGX_HTTP_PUT and
        r.*.method != http.NGX_HTTP_PATCH)
    {
        return NGX_DECLINED;
    }

    // Check content-type is JSON
    if (r.*.headers_in.content_type != null) {
        if (!isJsonContentType(r.*.headers_in.content_type.*.value)) {
            return NGX_DECLINED;
        }
    } else {
        return NGX_DECLINED;
    }

    const rctx = http.ngz_http_get_module_ctx(
        jsonschema_ctx,
        r,
        &ngx_http_jsonschema_module,
    ) catch return http.NGX_HTTP_FORBIDDEN;
    if (rctx.*.done == 1) {
        return NGX_DECLINED;
    }
    if (r.*.headers_in.content_length_n > @as(core.off_t, @intCast(lccf.*.body_max_size))) {
        return NGX_HTTP_REQUEST_ENTITY_TOO_LARGE;
    }
    rctx.*.waiting_body = 1;
    rctx.*.lccf = lccf;
    r.*.flags1.discard_body = false;
    const rc = http.ngx_http_read_client_request_body(r, ngx_http_jsonschema_body_handler);
    if (rc >= http.NGX_HTTP_SPECIAL_RESPONSE) return rc;
    http.ngx_http_finalize_request(r, NGX_DONE);
    return NGX_DONE;
}

fn create_loc_conf(cf: [*c]ngx_conf_t) callconv(.c) ?*anyopaque {
    if (core.ngz_pcalloc_c(jsonschema_loc_conf, cf.*.pool)) |p| {
        p.*.enabled = conf.NGX_CONF_UNSET;
        p.*.schema = ngx_str_t{ .len = 0, .data = core.nullptr(u8) };
        p.*.body_max_size = conf.NGX_CONF_UNSET_SIZE;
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
    const prev = core.castPtr(jsonschema_loc_conf, parent) orelse return conf.NGX_CONF_OK;
    const c = core.castPtr(jsonschema_loc_conf, child) orelse return conf.NGX_CONF_OK;

    if (c.*.enabled == conf.NGX_CONF_UNSET) {
        c.*.enabled = if (prev.*.enabled == conf.NGX_CONF_UNSET) 0 else prev.*.enabled;
    }

    if (c.*.schema.len == 0 and prev.*.schema.len > 0) {
        c.*.schema = prev.*.schema;
        c.*.schema_json = prev.*.schema_json;
    }
    if (c.*.body_max_size == conf.NGX_CONF_UNSET_SIZE) {
        c.*.body_max_size = if (prev.*.body_max_size == conf.NGX_CONF_UNSET_SIZE) DEFAULT_BODY_MAX_SIZE else prev.*.body_max_size;
    }

    return conf.NGX_CONF_OK;
}

fn ngx_conf_set_schema(
    cf: [*c]ngx_conf_t,
    cmd: [*c]ngx_command_t,
    loc: ?*anyopaque,
) callconv(.c) [*c]u8 {
    _ = cmd;
    if (core.castPtr(jsonschema_loc_conf, loc)) |lccf| {
        lccf.*.enabled = 1;
        var i: ngx_uint_t = 1;
        if (ngx.array.ngx_array_next(ngx_str_t, cf.*.args, &i)) |arg| {
            lccf.*.schema = arg.*;
            var cj = CJSON.init(cf.*.pool);
            lccf.*.schema_json = cj.decodeStrict(lccf.*.schema) catch {
                return conf.NGX_CONF_ERROR;
            };
            if (!validateSchemaDefinition(lccf.*.schema_json, 0)) {
                log.ngz_log_error(log.NGX_LOG_EMERG, cf.*.log, 0, "jsonschema contains unsupported or malformed vocabulary", .{});
                return conf.NGX_CONF_ERROR;
            }
        }
    }
    return conf.NGX_CONF_OK;
}

fn postconfiguration(cf: [*c]ngx_conf_t) callconv(.c) ngx_int_t {
    // Register access phase handler
    const cmcf = core.castPtr(
        http.ngx_http_core_main_conf_t,
        conf.ngx_http_conf_get_module_main_conf(cf, &ngx_http_core_module),
    ) orelse return NGX_ERROR;

    var handlers = NArray(http.ngx_http_handler_pt).init0(
        &cmcf[0].phases[http.NGX_HTTP_ACCESS_PHASE].handlers,
    );
    const h = handlers.append() catch return NGX_ERROR;
    h.* = ngx_http_jsonschema_access_handler;

    return NGX_OK;
}

export const ngx_http_jsonschema_module_ctx = ngx_http_module_t{
    .preconfiguration = null,
    .postconfiguration = postconfiguration,
    .create_main_conf = null,
    .init_main_conf = null,
    .create_srv_conf = null,
    .merge_srv_conf = null,
    .create_loc_conf = create_loc_conf,
    .merge_loc_conf = merge_loc_conf,
};

export const ngx_http_jsonschema_commands = [_]ngx_command_t{
    ngx_command_t{
        .name = ngx_string("jsonschema"),
        .type = conf.NGX_HTTP_LOC_CONF | conf.NGX_CONF_TAKE1,
        .set = ngx_conf_set_schema,
        .conf = conf.NGX_HTTP_LOC_CONF_OFFSET,
        .offset = 0,
        .post = null,
    },
    ngx_command_t{
        .name = ngx_string("jsonschema_body_max_size"),
        .type = conf.NGX_HTTP_LOC_CONF | conf.NGX_CONF_TAKE1,
        .set = conf.ngx_conf_set_size_slot,
        .conf = conf.NGX_HTTP_LOC_CONF_OFFSET,
        .offset = @offsetOf(jsonschema_loc_conf, "body_max_size"),
        .post = null,
    },
    conf.ngx_null_command,
};

export var ngx_http_jsonschema_module = ngx.module.make_module(
    @constCast(&ngx_http_jsonschema_commands),
    @constCast(&ngx_http_jsonschema_module_ctx),
);

// Tests
const expectEqual = std.testing.expectEqual;
const expect = std.testing.expect;

// Re-export test helper functions from ngx (like ngx_cjson does)
const ngx_log_init = ngx.core.ngx_log_init;
const ngx_create_pool = ngx.core.ngx_create_pool;
const ngx_destroy_pool = ngx.core.ngx_destroy_pool;

test "jsonschema module" {}

// Helper to create a test pool for JSON operations
fn createTestPool() [*c]core.ngx_pool_t {
    const leg = ngx_log_init(core.c_str(""), core.c_str(""));
    return ngx_create_pool(4096, leg);
}

// Test basic JSON schema validation with CJSON
test "validateValue - string type validation" {
    var state = ValidationState{};
    const pool = createTestPool();
    defer ngx_destroy_pool(pool);

    var cj = CJSON.init(pool);

    // Create a schema for string type
    const schema_json_str = "{\"type\": \"string\"}";
    const schema = try cj.decode(ngx_string(schema_json_str));

    // Create a valid string value
    const valid_json_str = "\"Hello World\"";
    const valid_value = try cj.decode(ngx_string(valid_json_str));

    const result = validateValue(valid_value, schema, "$", 0, &state);
    try expect(result.valid == true);
}

// Test CJSON query and iteration
test "cjson usage - basic parse and query" {
    const pool = createTestPool();
    defer ngx_destroy_pool(pool);

    var cj = CJSON.init(pool);

    const json_str = "{\"name\": \"John\", \"age\": 30, \"active\": true}";
    const parsed = try cj.decode(ngx_string(json_str));

    // Query string field
    if (CJSON.query(parsed, "$.name")) |name_node| {
        if (CJSON.stringValue(name_node)) |name_str| {
            try expect(name_str.len == 4);
            try expect(std.mem.eql(u8, core.slicify(u8, name_str.data, name_str.len), "John"));
        }
    }

    // Query number field
    if (CJSON.query(parsed, "$.age")) |age_node| {
        if (CJSON.intValue(age_node)) |age_val| {
            try expect(age_val == 30);
        }
    }

    // Query boolean field
    if (CJSON.query(parsed, "$.active")) |active_node| {
        if (CJSON.boolValue(active_node)) |active_val| {
            try expect(active_val == true);
        }
    }
}

// Test CJSON array iteration
test "cjson usage - array iteration" {
    const pool = createTestPool();
    defer ngx_destroy_pool(pool);

    var cj = CJSON.init(pool);

    const json_str = "[1, 2, 3, 4, 5]";
    const parsed = try cj.decode(ngx_string(json_str));

    var it = CJSON.Iterator.init(parsed);
    var sum: i64 = 0;
    while (it.next()) |item| {
        if (CJSON.intValue(item)) |val| {
            sum += val;
        }
    }
    try expect(sum == 15);
}

// Test CJSON object iteration
test "cjson usage - object iteration" {
    const pool = createTestPool();
    defer ngx_destroy_pool(pool);

    var cj = CJSON.init(pool);

    const json_str = "{\"a\": 1, \"b\": 2, \"c\": 3}";
    const parsed = try cj.decode(ngx_string(json_str));

    var it = CJSON.Iterator.init(parsed);
    var count: usize = 0;
    while (it.next()) |_| {
        count += 1;
    }
    try expect(count == 3);
}

// Test CJSON recursive iteration
test "cjson usage - recursive iteration" {
    const pool = createTestPool();
    defer ngx_destroy_pool(pool);

    var cj = CJSON.init(pool);

    const json_str = "{\"a\": {\"x\": 100}, \"b\": [1, 2, 3], \"c\": {\"x\": 1, \"y\": 42}}";
    const parsed = try cj.decode(ngx_string(json_str));

    var rt = CJSON.RecursiveIterator.init(parsed);
    var node_count: i32 = 0;
    while (rt.next()) |_| {
        node_count += 1;
    }
    try expect(node_count == 10);
}

// Test CJSON encode and decode
test "cjson usage - encode and decode" {
    const pool = createTestPool();
    defer ngx_destroy_pool(pool);

    var cj = CJSON.init(pool);

    // Create JSON object
    const obj = cjson.cJSON_CreateObject(&cj.alloc);
    _ = cjson.cJSON_AddStringToObject(obj, "name", "John", &cj.alloc);
    _ = cjson.cJSON_AddNumberToObject(obj, "age", 30, &cj.alloc);

    // Encode
    const encoded = try cj.encode(obj);
    try expect(encoded.len > 0);

    // Decode back
    const decoded = try cj.decode(encoded);
    const name = CJSON.query(decoded, "$.name").?;
    if (CJSON.stringValue(name)) |name_str| {
        try expect(std.mem.eql(u8, core.slicify(u8, name_str.data, name_str.len), "John"));
    }

    const age = CJSON.query(decoded, "$.age").?;
    if (CJSON.intValue(age)) |age_val| {
        try expect(age_val == 30);
    }
}

// Test nested object validation
test "validateValue - nested object validation" {
    var state = ValidationState{};
    const pool = createTestPool();
    defer ngx_destroy_pool(pool);

    var cj = CJSON.init(pool);

    const schema_json_str = "{\"type\": \"object\", \"properties\": {\"user\": {\"type\": \"object\", \"properties\": {\"name\": {\"type\": \"string\"}, \"age\": {\"type\": \"number\"}}}}}";
    const schema = try cj.decode(ngx_string(schema_json_str));

    // Valid nested object
    const valid_json_str = "{\"user\": {\"name\": \"John\", \"age\": 30}}";
    const valid_value = try cj.decode(ngx_string(valid_json_str));
    const valid_result = validateValue(valid_value, schema, "$", 0, &state);
    try expect(valid_result.valid == true);

    // Invalid: wrong type in nested field
    const invalid_json_str = "{\"user\": {\"name\": \"John\", \"age\": \"thirty\"}}";
    const invalid_value = try cj.decode(ngx_string(invalid_json_str));
    const invalid_result = validateValue(invalid_value, schema, "$", 0, &state);
    try expect(invalid_result.valid == false);
    try expect(std.mem.eql(u8, invalid_result.error_message, "must be a number"));
}

// Test required fields validation
test "validateValue - required fields validation" {
    var state = ValidationState{};
    const pool = createTestPool();
    defer ngx_destroy_pool(pool);

    var cj = CJSON.init(pool);

    const schema_json_str = "{\"type\": \"object\", \"required\": [\"name\", \"email\"]}";
    const schema = try cj.decode(ngx_string(schema_json_str));

    // Valid: all required fields present
    const valid_json_str = "{\"name\": \"John\", \"email\": \"john@example.com\"}";
    const valid_value = try cj.decode(ngx_string(valid_json_str));
    const valid_result = validateValue(valid_value, schema, "$", 0, &state);
    try expect(valid_result.valid == true);

    // Invalid: missing required field
    const invalid_json_str = "{\"name\": \"John\"}";
    const invalid_value = try cj.decode(ngx_string(invalid_json_str));
    const invalid_result = validateValue(invalid_value, schema, "$", 0, &state);
    try expect(invalid_result.valid == false);
    try expect(std.mem.eql(u8, invalid_result.error_message, "missing required field"));
}

// Test minLength validation
test "validateValue - minLength validation" {
    var state = ValidationState{};
    const pool = createTestPool();
    defer ngx_destroy_pool(pool);

    var cj = CJSON.init(pool);

    const schema_json_str = "{\"type\": \"string\", \"minLength\": 5}";
    const schema = try cj.decode(ngx_string(schema_json_str));

    // Valid: string >= 5 chars
    const valid_json_str = "\"Hello\"";
    const valid_value = try cj.decode(ngx_string(valid_json_str));
    const valid_result = validateValue(valid_value, schema, "$", 0, &state);
    try expect(valid_result.valid == true);

    // Invalid: string < 5 chars
    const invalid_json_str = "\"Hi\"";
    const invalid_value = try cj.decode(ngx_string(invalid_json_str));
    const invalid_result = validateValue(invalid_value, schema, "$", 0, &state);
    try expect(invalid_result.valid == false);
    try expect(std.mem.eql(u8, invalid_result.error_message, "string too short"));
}

// Test maxLength validation
test "validateValue - maxLength validation" {
    var state = ValidationState{};
    const pool = createTestPool();
    defer ngx_destroy_pool(pool);

    var cj = CJSON.init(pool);

    const schema_json_str = "{\"type\": \"string\", \"maxLength\": 10}";
    const schema = try cj.decode(ngx_string(schema_json_str));

    // Valid: string <= 10 chars
    const valid_json_str = "\"Hello\"";
    const valid_value = try cj.decode(ngx_string(valid_json_str));
    const valid_result = validateValue(valid_value, schema, "$", 0, &state);
    try expect(valid_result.valid == true);

    // Invalid: string > 10 chars
    const invalid_json_str = "\"This is too long\"";
    const invalid_value = try cj.decode(ngx_string(invalid_json_str));
    const invalid_result = validateValue(invalid_value, schema, "$", 0, &state);
    try expect(invalid_result.valid == false);
    try expect(std.mem.eql(u8, invalid_result.error_message, "string too long"));
}

// Test minimum validation
test "validateValue - minimum validation" {
    var state = ValidationState{};
    const pool = createTestPool();
    defer ngx_destroy_pool(pool);

    var cj = CJSON.init(pool);

    const schema_json_str = "{\"type\": \"number\", \"minimum\": 18}";
    const schema = try cj.decode(ngx_string(schema_json_str));

    // Valid: number >= 18
    const valid_json_str = "25";
    const valid_value = try cj.decode(ngx_string(valid_json_str));
    const valid_result = validateValue(valid_value, schema, "$", 0, &state);
    try expect(valid_result.valid == true);

    // Invalid: number < 18
    const invalid_json_str = "15";
    const invalid_value = try cj.decode(ngx_string(invalid_json_str));
    const invalid_result = validateValue(invalid_value, schema, "$", 0, &state);
    try expect(invalid_result.valid == false);
    try expect(std.mem.eql(u8, invalid_result.error_message, "number below minimum"));
}

// Test maximum validation
test "validateValue - maximum validation" {
    var state = ValidationState{};
    const pool = createTestPool();
    defer ngx_destroy_pool(pool);

    var cj = CJSON.init(pool);

    const schema_json_str = "{\"type\": \"number\", \"maximum\": 100}";
    const schema = try cj.decode(ngx_string(schema_json_str));

    // Valid: number <= 100
    const valid_json_str = "50";
    const valid_value = try cj.decode(ngx_string(valid_json_str));
    const valid_result = validateValue(valid_value, schema, "$", 0, &state);
    try expect(valid_result.valid == true);

    // Invalid: number > 100
    const invalid_json_str = "150";
    const invalid_value = try cj.decode(ngx_string(invalid_json_str));
    const invalid_result = validateValue(invalid_value, schema, "$", 0, &state);
    try expect(invalid_result.valid == false);
    try expect(std.mem.eql(u8, invalid_result.error_message, "number above maximum"));
}

// Test null pointer safety
test "validateValue - null pointer safety" {
    var state = ValidationState{};
    const pool = createTestPool();
    defer ngx_destroy_pool(pool);

    var cj = CJSON.init(pool);

    const schema_json_str = "{\"type\": \"string\"}";
    const schema = try cj.decode(ngx_string(schema_json_str));

    // Test with null value (should pass gracefully)
    const result = validateValue(core.nullptr(cjson.cJSON), schema, "$", 0, &state);
    try expect(result.valid == true);

    // Test with null schema (should pass gracefully)
    const valid_json_str = "\"test\"";
    const valid_value = try cj.decode(ngx_string(valid_json_str));
    const result2 = validateValue(valid_value, core.nullptr(cjson.cJSON), "$", 0, &state);
    try expect(result2.valid == true);
}

test "a wide object consumes the validation budget even if its fields have no matching rule" {
    const pool = createTestPool();
    defer ngx_destroy_pool(pool);
    var cj = CJSON.init(pool);
    const schema = try cj.decodeStrict(ngx_string(
        \\{"properties":{"one":{},"two":{},"three":{}}}
    ));
    const body = try cj.decodeStrict(ngx_string(
        \\{"extra":1}
    ));
    var state = ValidationState{ .remaining = 4 };
    const result = validateValue(body, schema, "$", 0, &state);
    try expect(!result.valid);
    try std.testing.expectEqualStrings("validation visit limit exceeded", result.error_message);
    state = .{ .remaining = 5 };
    try expect(validateValue(body, schema, "$", 0, &state).valid);
}

test "schema count constraints reject non-finite and excessive values" {
    const pool = createTestPool();
    defer ngx_destroy_pool(pool);
    var cj = CJSON.init(pool);
    for ([_][]const u8{ "1e500", "4294967296", "-1", "1.1", "true" }) |token| {
        const node = try cj.decodeStrict(ngx_string(token));
        try expect(schemaCount(node) == null);
    }
}
