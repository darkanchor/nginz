// Shared layout used by both the response filter and the purge API.
const core = @import("ngx_core.zig");
extern var ngx_current_msec: core.ngx_msec_t;

pub fn nowMs() u64 {
    return ngx_current_msec;
}

pub const CACHE_TAGS_ZONE_SIZE: usize = 8 * 1024 * 1024;

pub const MAX_TAGS = 256;
pub const MAX_URIS_PER_TAG = 64;
pub const MAX_TAG_LEN = 64;
pub const MAX_URI_LEN = 256;

pub const TagEntry = extern struct {
    tag: [MAX_TAG_LEN]u8,
    tag_len: usize,
    expires: u64,
    uris: [MAX_URIS_PER_TAG][MAX_URI_LEN]u8,
    uri_lens: [MAX_URIS_PER_TAG]usize,
    uri_count: usize,
};

pub const cache_tags_store = extern struct {
    initialized: core.ngx_flag_t,
    tag_count: usize,
    tags: [MAX_TAGS]TagEntry,
    tag_used: [MAX_TAGS]u8,
    capture_invalid_rejected: u64,
    capture_tag_capacity_rejected: u64,
    capture_uri_capacity_rejected: u64,

    // The caller holds the cache-tags zone mutex. One pass per operation
    // bounds reclamation independently of the number of tags in a batch.
    pub fn reap(store: *cache_tags_store, now: u64) void {
        if (store.tag_count == 0) return;
        for (&store.tag_used, 0..) |*used, index| {
            if (used.* == 0) continue;
            const end = store.tags[index].expires;
            if (end == 0 or now < end) continue;
            used.* = 0;
            store.tag_count -= 1;
        }
    }
};
