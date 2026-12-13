// Frontend service
// the client sends everything here and we pass it to the catalog or the order service

const express = require('express');
const Cache = require('./cache');
const LoadBalancer = require('./loadBalancer');

const app = express();
app.use(express.json());

const PORT = 5000;
// the replicas come from CATALOG_URLS and ORDER_URLS, CATALOG_URL and ORDER_URL still work for one copy
const catalog = new LoadBalancer('catalog', process.env.CATALOG_URLS || process.env.CATALOG_URL || 'http://localhost:4000');
const orders = new LoadBalancer('order', process.env.ORDER_URLS || process.env.ORDER_URL || 'http://localhost:3000');

// the cache is on unless CACHE_ENABLED=false (we turn it off for the measurements)
const CACHE_ENABLED = process.env.CACHE_ENABLED != 'false';
const cache = new Cache(Number(process.env.CACHE_SIZE) || 10);

// look for the reply in the cache first, returns undefined on a miss
function fromCache(key) {
    if (!CACHE_ENABLED) return undefined;
    const value = cache.get(key);
    console.log((value === undefined ? 'cache miss: ' : 'cache hit: ') + key);
    return value;
}

// save a reply only if nothing was invalidated while we were waiting for it,
// otherwise we could put the old value back in the cache
function toCache(key, value, removalsBefore) {
    if (CACHE_ENABLED && cache.removals == removalsBefore) cache.put(key, value);
}

// search(topic) -> cache or catalog
app.get('/search/:topic', async (req, res) => {
    console.log('search request: ' + req.params.topic);
    const key = 'search:' + req.params.topic.toLowerCase();
    const saved = fromCache(key);
    if (saved !== undefined) return res.json(saved);

    const removals = cache.removals;
    try {
        const response = await catalog.send('get', '/search/' + encodeURIComponent(req.params.topic));
        console.log('found ' + response.data.length + ' books');
        toCache(key, response.data, removals);
        res.json(response.data);
    } catch (err) {
        sendError(res, err);
    }
});

// info(item_number) -> cache or catalog
app.get('/info/:id', async (req, res) => {
    console.log('info request: ' + req.params.id);
    const key = 'info:' + req.params.id;
    const saved = fromCache(key);
    if (saved !== undefined) return res.json(saved);

    const removals = cache.removals;
    try {
        const response = await catalog.send('get', '/info/' + req.params.id);
        console.log(response.data);
        toCache(key, response.data, removals);
        res.json(response.data);
    } catch (err) {
        sendError(res, err);
    }
});

// purchase(item_number) -> order, never from the cache
app.post('/purchase/:id', async (req, res) => {
    console.log('purchase request: ' + req.params.id);
    try {
        const response = await orders.send('post', '/purchase/' + req.params.id);
        console.log(response.data.message);
        res.json(response.data);
    } catch (err) {
        sendError(res, err);
    }
});

// the catalog calls this before it changes a book, so the next info gets the new value.
// search only keeps id and title, and those never change, so we leave it in the cache
app.post('/invalidate/:id', (req, res) => {
    const removed = cache.remove('info:' + req.params.id);
    console.log('invalidate book ' + req.params.id + (removed ? ': removed from the cache' : ': was not in the cache'));
    res.json({ removed: removed });
});

// for testing: what is in the cache and how many hits and misses we had
app.get('/cache', (req, res) => {
    res.json({ enabled: CACHE_ENABLED, ...cache.stats() });
});

// if the other service sent back an error we send the same error to the client,
// if it didn't answer at all then it's probably down
function sendError(res, err) {
    if (err.response) {
        console.log('error ' + err.response.status + ': ' + err.response.data.message);
        res.status(err.response.status).json(err.response.data);
    } else {
        console.log('service not responding: ' + err.message);
        res.status(503).json({ message: 'Service not available' });
    }
}

app.listen(PORT, () => {
    console.log('Frontend server is running on port ' + PORT);
    console.log('  cache: ' + (CACHE_ENABLED ? 'on, size ' + cache.size : 'off'));
    console.log('  catalog replicas: ' + catalog.urls.join(', '));
    console.log('  order replicas: ' + orders.urls.join(', '));
});
