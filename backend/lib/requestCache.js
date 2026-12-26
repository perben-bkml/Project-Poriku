// Share pending requests even if their freshness window has elapsed. A zero TTL only
// shares in-flight work. Deleting a key always lets the next caller start a fresh read.
export function cachedRequest(cache, key, produce, ttl, now = Date.now) {
    const hit = cache.get(key);
    if (hit && (hit.pending || hit.expires > now())) return hit.value;

    const entry = {
        value: Promise.resolve().then(produce),
        pending: true,
        expires: now() + ttl,
    };
    cache.set(key, entry);
    const evict = () => {
        if (cache.get(key) === entry) cache.delete(key);
    };
    entry.value.then(() => {
        entry.pending = false;
        if (entry.expires <= now()) evict();
    }, evict);
    return entry.value;
}
