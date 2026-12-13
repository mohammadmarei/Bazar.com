// In-memory cache for the frontend (LRU)
// keeps the last replies of info and search, when it's full we remove
// the entry that wasn't used for the longest time

class Cache {
    constructor(size) {
        this.size = size;
        // a Map keeps the keys in the order they were added,
        // so the first key is always the least recently used one
        this.items = new Map();
        this.hits = 0;
        this.misses = 0;
        // how many times remove was called
        this.removals = 0;
    }

    get(key) {
        if (!this.items.has(key)) {
            this.misses++;
            return undefined;
        }
        this.hits++;
        // move it to the end, it's the most recently used now
        const value = this.items.get(key);
        this.items.delete(key);
        this.items.set(key, value);
        return value;
    }

    put(key, value) {
        if (this.items.has(key)) {
            this.items.delete(key);
        } else if (this.items.size >= this.size) {
            const oldest = this.items.keys().next().value;
            this.items.delete(oldest);
            console.log('cache full, removed ' + oldest);
        }
        this.items.set(key, value);
    }

    // returns true if the key was in the cache
    remove(key) {
        this.removals++;
        return this.items.delete(key);
    }

    stats() {
        return {
            size: this.size,
            count: this.items.size,
            hits: this.hits,
            misses: this.misses,
            items: Object.fromEntries(this.items)
        };
    }
}

module.exports = Cache;
