const std = @import("std");
const ngx = @import("ngx");
const core = ngx.core;
const conf = ngx.conf;
const cjson = ngx.cjson;
const CJSON = cjson.CJSON;
const ngx_str_t = core.ngx_str_t;

const MAX_FIELDS = 32;
const MAX_SEGMENTS = 32;

pub const Segment = struct {
    key: [*c]u8 = null,
    index: c_int = 0,
    next: ?*Segment = null,
};

pub const Field = struct {
    name: ngx_str_t,
    path: ?*Segment,
    next: ?*Field,

    fn select(self: *const Field, root: [*c]cjson.cJSON) ?[*c]cjson.cJSON {
        var node = root;
        var part = self.path;
        while (part) |seg| : (part = seg.next) {
            if (seg.key != null) {
                if (cjson.cJSON_IsObject(node) != 1) return null;
                node = cjson.cJSON_GetObjectItemCaseSensitive(node, seg.key);
            } else {
                // cJSON_GetArrayItem also walks objects. Never expose an
                // unselected property by treating an object as an array.
                if (cjson.cJSON_IsArray(node) != 1) return null;
                node = cjson.cJSON_GetArrayItem(node, seg.index);
            }
            if (node == null) return null;
        }
        return node;
    }
};

fn validName(name: []const u8) bool {
    if (name.len == 0 or name.len > 255) return false;
    for (name) |ch| {
        if (!std.ascii.isAlphanumeric(ch) and ch != '_' and ch != '-') return false;
    }
    return true;
}

pub fn add(cf: [*c]conf.ngx_conf_t, fields: *?*Field) [*c]u8 {
    var i: core.ngx_uint_t = 1;
    const name = ngx.array.ngx_array_next(ngx_str_t, cf.*.args, &i) orelse return conf.NGX_CONF_ERROR;
    const arg = ngx.array.ngx_array_next(ngx_str_t, cf.*.args, &i) orelse return conf.NGX_CONF_ERROR;
    if (!validName(ngx.string.make_slice(name.*))) return @constCast("invalid output name");

    var tail = fields;
    var count: usize = 0;
    while (tail.*) |field| : (tail = &field.next) {
        if (ngx.string.eql(field.name, name.*)) return @constCast("duplicate output name");
        count += 1;
    }
    if (count >= MAX_FIELDS) return @constCast("too many fields (maximum 32)");

    const path = ngx.string.make_slice(arg.*);
    if (!std.mem.startsWith(u8, path, "$.")) return @constCast("expected a path starting with $.");
    const field = core.ngz_pcalloc(Field, cf.*.pool) orelse return conf.NGX_CONF_ERROR;
    field.name = name.*;
    var next = &field.path;
    var segments = std.mem.splitScalar(u8, path[2..], '.');
    var depth: usize = 0;
    while (segments.next()) |part| {
        depth += 1;
        if (depth > MAX_SEGMENTS or !validName(part)) return @constCast("invalid path segment or depth");
        const seg = core.ngz_pcalloc(Segment, cf.*.pool) orelse return conf.NGX_CONF_ERROR;
        for (part) |ch| {
            if (!std.ascii.isDigit(ch)) {
                seg.key = core.castPtr(u8, core.ngx_pnalloc(cf.*.pool, part.len + 1)) orelse return conf.NGX_CONF_ERROR;
                @memcpy(seg.key[0..part.len], part);
                seg.key[part.len] = 0;
                break;
            }
        } else {
            seg.index = std.fmt.parseInt(c_int, part, 10) catch return @constCast("array index too large");
        }
        next.* = seg;
        next = &seg.next;
    }
    tail.* = field;
    return conf.NGX_CONF_OK;
}

// Measure before allocating. Selecting overlapping subtrees can make the
// projected document much larger than its source. Retain exact number tokens
// from decodeStrict so integer identifiers never round through a double.
const Writer = struct {
    limit: usize,
    data: [*c]u8 = null,
    len: usize = 0,

    fn append(self: *Writer, bytes: []const u8) bool {
        if (bytes.len > self.limit - self.len) return false;
        if (self.data != null) @memcpy(self.data[self.len..][0..bytes.len], bytes);
        self.len += bytes.len;
        return true;
    }

    fn quoted(self: *Writer, bytes: []const u8) bool {
        if (!self.append("\"")) return false;
        const size = bytes.len + ngx.string.ngx_escape_json(null, bytes.ptr, bytes.len);
        if (size > self.limit - self.len) return false;
        if (self.data != null) _ = ngx.string.ngx_escape_json(self.data + self.len, bytes.ptr, bytes.len);
        self.len += size;
        return self.append("\"");
    }

    fn value(self: *Writer, node: [*c]cjson.cJSON) bool {
        if (CJSON.stringValue(node)) |str| return self.quoted(ngx.string.make_slice(str));
        if (CJSON.numberLiteral(node)) |number| return self.append(number);
        if (CJSON.boolValue(node)) |b| return self.append(if (b) "true" else "false");
        if (cjson.cJSON_IsNull(node) == 1) return self.append("null");

        const object = cjson.cJSON_IsObject(node) == 1;
        if (!self.append(if (object) "{" else "[")) return false;
        var it = CJSON.Iterator.init(node);
        while (it.next()) |child| {
            if (object and (!self.quoted(std.mem.span(child.*.string)) or !self.append(":"))) return false;
            if (!self.value(child)) return false;
            if (child.*.next != null and !self.append(",")) return false;
        }
        return self.append(if (object) "}" else "]");
    }

    fn objectFields(self: *Writer, fields: ?*Field, nodes: []const [*c]cjson.cJSON) bool {
        if (!self.append("{")) return false;
        var current = fields;
        for (nodes) |node| {
            const field = current.?;
            if (!self.quoted(ngx.string.make_slice(field.name)) or !self.append(":") or !self.value(node)) return false;
            current = field.next;
            if (current != null and !self.append(",")) return false;
        }
        return self.append("}");
    }
};

pub fn project(pool: [*c]core.ngx_pool_t, input: ngx_str_t, fields: ?*Field, limit: usize) ?ngx_str_t {
    var cj = CJSON.init(pool);
    const root = cj.decodeStrict(input) catch return null;
    defer cj.free(root);
    var nodes: [MAX_FIELDS][*c]cjson.cJSON = undefined;
    var n: usize = 0;
    var current = fields;
    while (current) |field| : (current = field.next) {
        nodes[n] = field.select(root) orelse return null;
        n += 1;
    }
    var measure = Writer{ .limit = limit };
    if (!measure.objectFields(fields, nodes[0..n])) return null;
    const data = core.castPtr(u8, core.ngx_pnalloc(pool, measure.len)) orelse return null;
    var output = Writer{ .limit = measure.len, .data = data };
    if (!output.objectFields(fields, nodes[0..n])) return null;
    return .{ .data = data, .len = output.len };
}
