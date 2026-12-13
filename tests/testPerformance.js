// Performance measurements for Lab 2 (needs node 18 or newer, no npm install)
//
// run it from the project folder while docker is running:
//   node tests/testPerformance.js            (200 requests for each test)
//   node tests/testPerformance.js 500        (another number of requests)
//
// it restarts only the frontend container twice, once with the cache off and once with it on,
// and for each mode measures the response time of info, search and purchase from the host.
// with the cache on it also measures the cost of cache consistency:
//   - an update (it makes the catalog send an invalidate to the frontend before writing)
//   - the invalidate request itself
//   - an info that hits the cache, and the first info after an invalidate (a miss)
// then it sends the same reads from inside the frontend container ("inside docker"),
// without the Windows -> Docker network, to see what the cache itself saves.
// the summary is printed and saved to docs/performance.csv
// (draw the plots after it with: node tests/plotPerformance.js)
//
// the purchases change the stock in ./data, delete that folder after the test
// to start again with the original books

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const FRONTEND = process.env.FRONTEND_URL || 'http://localhost:5000';
const CATALOG = process.env.CATALOG_URL || 'http://localhost:4000';
const COUNT = Number(process.argv[2]) || 200;
const OUT = path.join(__dirname, '..', 'docs', 'performance.csv');
const BOOKS = [1, 2, 3, 4, 5, 6, 7];
const TOPICS = ['distributed systems', 'undergraduate school'];

const sleep = ms => new Promise(r => setTimeout(r, ms));

// sends one request and returns how long it took in milliseconds
async function timed(url, options) {
    const start = performance.now();
    const res = await fetch(url, options);
    await res.json();
    return { ms: performance.now() - start, status: res.status };
}

function put(url, body) {
    return timed(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
}

function summary(test, mode, times) {
    const sorted = [...times].sort((a, b) => a - b);
    const avg = times.reduce((s, t) => s + t, 0) / times.length;
    return {
        test: test,
        mode: mode,
        count: times.length,
        avg: avg.toFixed(2),
        median: sorted[Math.floor(sorted.length / 2)].toFixed(2),
        min: sorted[0].toFixed(2),
        max: sorted[sorted.length - 1].toFixed(2)
    };
}

// recreates the frontend container with the cache on or off and waits until it answers
async function restartFrontend(cacheOn) {
    console.log('\nstarting the frontend with the cache ' + (cacheOn ? 'on' : 'off') + '...');
    execSync('docker compose up -d frontend', {
        env: { ...process.env, CACHE_ENABLED: cacheOn ? 'true' : 'false' },
        stdio: 'ignore'
    });
    for (let i = 0; i < 60; i++) {
        try {
            const res = await fetch(FRONTEND + '/cache');
            const data = await res.json();
            if (data.enabled == cacheOn) return;
        } catch (err) { }
        await sleep(500);
    }
    throw new Error('the frontend did not start');
}

// info and search, the same requests in both modes
async function measureReads(mode) {
    const results = [];

    // a few requests first, so the first connection is not counted
    for (let i = 0; i < 10; i++) await timed(FRONTEND + '/info/1');

    let times = [];
    for (let i = 0; i < COUNT; i++) {
        times.push((await timed(FRONTEND + '/info/' + BOOKS[i % BOOKS.length])).ms);
    }
    results.push(summary('info', mode, times));

    times = [];
    for (let i = 0; i < COUNT; i++) {
        times.push((await timed(FRONTEND + '/search/' + encodeURIComponent(TOPICS[i % 2]))).ms);
    }
    results.push(summary('search', mode, times));
    return results;
}

// purchases of book 1, after making sure there is enough stock for all of them
async function measurePurchases(mode) {
    await put(CATALOG + '/update/1', { quantity: COUNT + 10 });
    const times = [];
    for (let i = 0; i < COUNT; i++) {
        const r = await timed(FRONTEND + '/purchase/1', { method: 'POST' });
        if (r.status != 200) throw new Error('purchase failed with status ' + r.status);
        times.push(r.ms);
    }
    return summary('purchase', mode, times);
}

// the same reads sent from inside the frontend container, so the time of the
// Windows -> Docker network is not counted and we see what the cache itself saves
// (this function runs inside the container, it's sent there as text)
async function insideDocker(count, cacheOn) {
    const F = 'http://localhost:5000';
    const BOOKS = [1, 2, 3, 4, 5, 6, 7];
    const TOPICS = ['distributed systems', 'undergraduate school'];
    async function timed(url, options) {
        const start = performance.now();
        const res = await fetch(url, options);
        await res.json();
        return performance.now() - start;
    }
    const result = {};
    for (let i = 0; i < 20; i++) await timed(F + '/info/1');
    result.info = [];
    for (let i = 0; i < count; i++) result.info.push(await timed(F + '/info/' + BOOKS[i % BOOKS.length]));
    result.search = [];
    for (let i = 0; i < count; i++) result.search.push(await timed(F + '/search/' + encodeURIComponent(TOPICS[i % 2])));
    if (cacheOn) {
        result.miss = [];
        result.invalidate = [];
        for (let i = 0; i < count; i++) {
            await timed(F + '/invalidate/3', { method: 'POST' });
            result.miss.push(await timed(F + '/info/3'));
        }
        for (let i = 0; i < count; i++) {
            await timed(F + '/info/3');
            result.invalidate.push(await timed(F + '/invalidate/3', { method: 'POST' }));
        }
    }
    console.log(JSON.stringify(result));
}

function measureInside(mode) {
    const cacheOn = mode == 'cache on';
    const code = insideDocker.toString() + '\ninsideDocker(' + COUNT + ', ' + cacheOn + ');';
    const out = execSync('docker exec -i frontend node -', { input: code }).toString();
    const r = JSON.parse(out);
    const rows = [
        summary('info (inside docker)', mode, r.info),
        summary('search (inside docker)', mode, r.search)
    ];
    if (cacheOn) {
        rows.push(summary('info miss after invalidate (inside docker)', mode, r.miss));
        rows.push(summary('invalidate request (inside docker)', mode, r.invalidate));
    }
    return rows;
}

// the cost of keeping the cache correct (only with the cache on)
async function measureConsistency() {
    const results = [];
    const hits = [], misses = [], updates = [], invalidates = [];
    let wrong = 0;

    for (let i = 0; i < COUNT; i++) {
        const price = 20 + (i % 2);
        await timed(FRONTEND + '/info/3');                       // puts book 3 in the cache
        hits.push((await timed(FRONTEND + '/info/3')).ms);        // served from the cache
        updates.push((await put(CATALOG + '/update/3', { price: price })).ms); // invalidate + write + sync
        const start = performance.now();
        const res = await fetch(FRONTEND + '/info/3');            // first read after the invalidate
        const book = await res.json();
        misses.push(performance.now() - start);
        if (book.price != price) wrong++;
    }

    // the invalidate request alone, from the host to the frontend
    for (let i = 0; i < COUNT; i++) {
        await timed(FRONTEND + '/info/3');
        invalidates.push((await timed(FRONTEND + '/invalidate/3', { method: 'POST' })).ms);
    }

    results.push(summary('info hit', 'cache on', hits));
    results.push(summary('info miss after invalidate', 'cache on', misses));
    results.push(summary('update (with invalidate and sync)', 'cache on', updates));
    results.push(summary('invalidate request', 'cache on', invalidates));
    console.log('reads after an update that returned the old price: ' + wrong + ' of ' + COUNT);
    return results;
}

async function main() {
    console.log('Bazar.com performance test, ' + COUNT + ' requests for each test');
    const rows = [];

    await restartFrontend(false);
    rows.push(...await measureReads('cache off'));
    rows.push(await measurePurchases('cache off'));
    rows.push(...measureInside('cache off'));

    await restartFrontend(true);
    rows.push(...await measureReads('cache on'));
    rows.push(await measurePurchases('cache on'));
    rows.push(...await measureConsistency());
    rows.push(...measureInside('cache on'));

    console.log('');
    console.table(rows);

    // how much faster the reads are with the cache
    for (const test of ['info', 'search', 'info (inside docker)', 'search (inside docker)']) {
        const off = rows.find(r => r.test == test && r.mode == 'cache off');
        const on = rows.find(r => r.test == test && r.mode == 'cache on');
        console.log(test + ': ' + off.avg + ' ms without cache, ' + on.avg + ' ms with cache, ' +
            (off.avg / on.avg).toFixed(1) + 'x faster');
    }

    const header = 'test,mode,count,avg_ms,median_ms,min_ms,max_ms';
    const lines = rows.map(r => [r.test, r.mode, r.count, r.avg, r.median, r.min, r.max].join(','));
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, header + '\n' + lines.join('\n') + '\n');
    console.log('\nsaved to ' + OUT);
}

main().catch(err => {
    console.log('error: ' + err.message);
    console.log('is docker compose running? start it with: docker compose up -d --build');
});
