const std = @import("std");

extern fn main_nginx(argn: c_int, args: [*c][*c]const u8) callconv(.c) c_int;

pub fn main(init: std.process.Init) !u8 {
    var args = init.minimal.args.iterate();
    defer args.deinit();

    var args_array = std.array_list.Managed([*c]const u8).init(init.gpa);
    defer args_array.deinit();

    while (args.next()) |a| {
        try args_array.append(a.ptr);
    }
    return @intCast(main_nginx(@intCast(args_array.items.len), @ptrCast(args_array.items)));
}
