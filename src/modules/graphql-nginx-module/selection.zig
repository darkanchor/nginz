const std = @import("std");

const Failure = error{ Syntax, Brace, String, Operation, Fragment, Limit };
const max_definitions = 64;
const max_nesting = 128;
const max_fields = 100_000;

pub const Result = struct {
    max_depth: u32 = 0,
    fields: u32 = 0,
    has_introspection: bool = false,
    is_valid: bool = true,
    error_message: []const u8 = "",

    fn include(self: *Result, child: Result, extra_depth: u32) Failure!void {
        self.fields += child.fields;
        self.max_depth = @max(self.max_depth, child.max_depth + extra_depth);
        if (self.fields > max_fields or self.max_depth > max_nesting) return error.Limit;
        self.has_introspection = self.has_introspection or child.has_introspection;
    }
};

fn eq(a: []const u8, b: []const u8) bool {
    return std.mem.eql(u8, a, b);
}

const Cursor = struct {
    rest: []const u8,

    fn peek(c: *Cursor) u8 {
        while (c.rest.len != 0) {
            switch (c.rest[0]) {
                ' ', '\r', '\n', '\t', ',' => c.rest = c.rest[1..],
                '#' => c.rest = c.rest[std.mem.indexOfAny(u8, c.rest, "\r\n") orelse c.rest.len ..],
                else => return c.rest[0],
            }
        }
        return 0;
    }

    fn take(c: *Cursor, ch: u8) bool {
        if (c.peek() != ch) return false;
        c.rest = c.rest[1..];
        return true;
    }

    fn name(c: *Cursor) Failure![]const u8 {
        const ch = c.peek();
        if (!std.ascii.isAlphabetic(ch) and ch != '_') return error.Syntax;
        var n: usize = 1;
        while (n < c.rest.len and (std.ascii.isAlphanumeric(c.rest[n]) or c.rest[n] == '_')) n += 1;
        defer c.rest = c.rest[n..];
        return c.rest[0..n];
    }

    fn quoted(c: *Cursor) Failure!void {
        const triple = std.mem.startsWith(u8, c.rest, "\"\"\"");
        const delimiter: []const u8 = if (triple) "\"\"\"" else "\"";
        c.rest = c.rest[delimiter.len..];
        while (c.rest.len > 0) {
            if (std.mem.startsWith(u8, c.rest, delimiter)) {
                c.rest = c.rest[delimiter.len..];
                return;
            }
            if (!triple and (c.rest[0] == '\r' or c.rest[0] == '\n')) return error.String;
            if (triple and std.mem.startsWith(u8, c.rest, "\\\"\"\"")) {
                c.rest = c.rest[4..];
            } else if (!triple and c.rest[0] == '\\' and c.rest.len > 1) {
                c.rest = c.rest[2..];
            } else c.rest = c.rest[1..];
        }
        return error.String;
    }

    // Skip argument/variable values, or index a whole selection set on
    // the first pass. Input object braces never contribute to query depth.
    fn balanced(c: *Cursor) Failure!void {
        var stack: [max_nesting]u8 = undefined;
        var n: usize = 0;
        while (true) {
            const ch = c.peek();
            switch (ch) {
                0 => return error.Brace,
                '"' => {
                    try c.quoted();
                    continue;
                },
                '(', '[', '{' => {
                    if (n == stack.len) return error.Limit;
                    stack[n] = if (ch == '(') ')' else if (ch == '[') ']' else '}';
                    n += 1;
                },
                ')', ']', '}' => {
                    if (n == 0 or stack[n - 1] != ch) return error.Brace;
                    n -= 1;
                },
                else => {},
            }
            c.rest = c.rest[1..];
            if (n == 0) return;
        }
    }

    fn directives(c: *Cursor) Failure!void {
        while (c.take('@')) {
            _ = try c.name();
            if (c.peek() == '(') try c.balanced();
        }
    }
};

const Definition = struct {
    name: []const u8,
    selection: []const u8,
    fragment: bool,
    visiting: bool = false,
    cost: ?Result = null,
};

const Document = struct {
    defs: [max_definitions]Definition = undefined,
    count: usize = 0,

    fn index(doc: *Document, query: []const u8, requested: ?[]const u8) Failure!*Definition {
        var c = Cursor{ .rest = query };
        var selected: ?*Definition = null;
        var operations: usize = 0;
        var anonymous = false;
        while (c.peek() != 0) {
            if (doc.count == doc.defs.len) return error.Limit;
            if (c.peek() == '}') return error.Brace;
            var fragment = false;
            var name: []const u8 = "";
            if (c.peek() != '{') {
                const kind = try c.name();
                if (eq(kind, "fragment")) {
                    fragment = true;
                    name = try c.name();
                    if (eq(name, "on") or !eq(try c.name(), "on")) return error.Fragment;
                    _ = try c.name();
                } else {
                    if (!eq(kind, "query") and !eq(kind, "mutation") and !eq(kind, "subscription")) return error.Syntax;
                    if (std.ascii.isAlphabetic(c.peek()) or c.peek() == '_') name = try c.name();
                    if (c.peek() == '(') try c.balanced();
                }
                try c.directives();
            }
            for (doc.defs[0..doc.count]) |prev| {
                if (prev.fragment == fragment and eq(prev.name, name)) return error.Operation;
            }
            if (c.peek() != '{') return error.Brace;
            const start = c.rest;
            try c.balanced();
            const def = &doc.defs[doc.count];
            def.* = .{ .name = name, .selection = start[0 .. start.len - c.rest.len], .fragment = fragment };
            doc.count += 1;
            if (!fragment) {
                operations += 1;
                if (name.len == 0) anonymous = true;
                if (requested == null or eq(name, requested.?)) selected = def;
            }
        }
        if (operations > 1 and (requested == null or anonymous)) return error.Operation;
        return selected orelse error.Operation;
    }

    // Memoize costs, but charge every spread. The limit bounds both nested
    // syntax and the number of frames spent resolving a fragment chain.
    fn measure(doc: *Document, def: *Definition, level: usize) Failure!Result {
        if (def.visiting) return error.Fragment;
        if (def.cost) |cost| return cost;
        def.visiting = true;
        var c = Cursor{ .rest = def.selection };
        const result = try doc.selection(&c, level);
        def.visiting = false;
        def.cost = result;
        return result;
    }

    fn selection(doc: *Document, c: *Cursor, level: usize) Failure!Result {
        if (level > max_nesting) return error.Limit;
        if (!c.take('{')) return error.Brace;
        var result = Result{};
        while (!c.take('}')) {
            if (std.mem.startsWith(u8, c.rest, "...")) {
                c.rest = c.rest[3..];
                if (c.peek() != '@' and c.peek() != '{') {
                    const spread = try c.name();
                    if (!eq(spread, "on")) {
                        try c.directives();
                        for (doc.defs[0..doc.count]) |*def| {
                            if (def.fragment and eq(def.name, spread)) {
                                try result.include(try doc.measure(def, level + 1), 0);
                                break;
                            }
                        } else return error.Fragment;
                        continue;
                    }
                    _ = try c.name();
                }
                try c.directives();
                try result.include(try doc.selection(c, level + 1), 0);
            } else {
                var field = try c.name();
                if (c.take(':')) field = try c.name();
                if (c.peek() == '(') try c.balanced();
                try c.directives();
                try result.include(.{
                    .fields = 1,
                    .max_depth = 1,
                    .has_introspection = eq(field, "__schema") or eq(field, "__type"),
                }, 0);
                if (c.peek() == '{') try result.include(try doc.selection(c, level + 1), 1);
            }
        }
        if (result.fields == 0) return error.Syntax;
        return result;
    }

    fn run(doc: *Document, query: []const u8, operation: ?[]const u8) Failure!Result {
        const selected = try doc.index(query, operation);
        for (doc.defs[0..doc.count]) |*def| _ = try doc.measure(def, 1);
        return selected.cost.?;
    }
};

pub fn inspect(query: []const u8, operation: ?[]const u8) Result {
    var doc = Document{};
    return doc.run(query, operation) catch |err| .{ .is_valid = false, .error_message = switch (err) {
        error.Brace => "Unbalanced brace or delimiter",
        error.String => "Unterminated string",
        error.Operation => "Unknown or ambiguous operation",
        error.Fragment => "Unknown or cyclic fragment",
        error.Limit => "GraphQL inspection limit exceeded",
        error.Syntax => "Invalid or unsupported GraphQL syntax",
    } };
}
