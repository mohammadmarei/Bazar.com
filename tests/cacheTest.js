// Cache consistency test for Lab 2 (needs node 18 or newer, no npm install)
//
// run it from the project folder while the services are running:
//   node tests/cacheTest.js          (uses book 2)
//   node tests/cacheTest.js 5        (another book)
//
// it reads a book twice (miss, then hit), buys it, and checks that the next info
// is a miss again and shows the new stock. the purchase takes one copy of the book

const FRONTEND = process.env.FRONTEND_URL || 'http://localhost:5000';
const CATALOG = process.env.CATALOG_URL || 'http://localhost:4000';
const ID = process.argv[2] || '2';

let failed = 0;

function check(step, ok, details) {
    if (!ok) failed++;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + step + (details ? '  (' + details + ')' : ''));
}

async function request(url, method, body) {
    const res = await fetch(url, {
        method: method || 'GET',
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined
    });
    return { status: res.status, data: await res.json() };
}

// info through the frontend, the hit counter tells us if it came from the cache
async function info() {
    const before = (await request(FRONTEND + '/cache')).data;
    const book = (await request(FRONTEND + '/info/' + ID)).data;
    const after = (await request(FRONTEND + '/cache')).data;
    return { book: book, hit: after.hits > before.hits };
}

async function testPurchase() {
    // start with the book out of the cache
    await request(FRONTEND + '/invalidate/' + ID, 'POST');

    const first = await info();
    check('first info is a miss', !first.hit, 'stock ' + first.book.quantity);

    const second = await info();
    check('second info is a hit', second.hit && second.book.quantity == first.book.quantity);

    const bought = await request(FRONTEND + '/purchase/' + ID, 'POST');
    check('purchase worked', bought.status == 200, bought.data.message);

    const cached = (await request(FRONTEND + '/cache')).data.items;
    check('purchase removed the book from the cache', cached['info:' + ID] == undefined);

    const third = await info();
    check('info after the purchase is a miss', !third.hit);
    check('it shows the new stock', third.book.quantity == first.book.quantity - 1,
        first.book.quantity + ' -> ' + third.book.quantity);
}

async function main() {
    const cache = (await request(FRONTEND + '/cache')).data;
    if (!cache.enabled) {
        console.log('the cache is off, start the frontend with CACHE_ENABLED=true');
        process.exitCode = 1;
        return;
    }

    const book = await request(CATALOG + '/info/' + ID);
    if (book.status != 200) {
        console.log('there is no book ' + ID);
        process.exitCode = 1;
        return;
    }
    // the test buys one copy, so there must be at least one
    if (book.data.quantity < 1) {
        await request(CATALOG + '/update/' + ID, 'PUT', { change: 1 });
    }

    console.log('cache consistency test on book ' + ID + ': ' + book.data.title + '\n');
    await testPurchase();

    console.log('\n' + (failed == 0 ? 'all steps passed' : failed + ' steps failed'));
    if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
    console.log('test stopped: ' + (err.cause ? err.cause.code : err.message) + ', are the services running?');
    process.exitCode = 1;
});
