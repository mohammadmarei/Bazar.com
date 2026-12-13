// Cache consistency test for Lab 2 (needs node 18 or newer, no npm install)
//
// run it from the project folder while the services are running:
//   node tests/cacheTest.js          (uses book 2)
//   node tests/cacheTest.js 5        (another book)
//
// it reads a book twice (miss, then hit), changes it with a purchase and with price
// updates, and checks that the next info is a miss again and shows the new value.
// at the end it measures a hit and the first miss after an invalidate.
// the price is put back, the purchase takes one copy of the book

const FRONTEND = process.env.FRONTEND_URL || 'http://localhost:5000';
const CATALOG = process.env.CATALOG_URL || 'http://localhost:4000';
const CATALOG_BACKUP = process.env.CATALOG_BACKUP_URL || 'http://localhost:4001';
const ID = process.argv[2] || '2';
const ROUNDS = 20;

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

// the same check after a price update, sent to the primary or to the backup
async function testUpdate(name, url, price) {
    await info(); // make sure the book is in the cache
    const update = await request(url + '/update/' + ID, 'PUT', { price: price });
    check('update on the ' + name + ' worked', update.status == 200);

    const after = await info();
    check('info after it is a miss', !after.hit);
    check('it shows the new price', after.book.price == price, 'price ' + after.book.price);
}

async function testReplicas() {
    const primary = (await request(CATALOG + '/info/' + ID)).data;
    const backup = (await request(CATALOG_BACKUP + '/info/' + ID)).data;
    check('both catalog replicas have the same data',
        primary.quantity == backup.quantity && primary.price == backup.price);
}

async function timed() {
    const start = performance.now();
    await request(FRONTEND + '/info/' + ID);
    return performance.now() - start;
}

async function measure() {
    let misses = 0;
    let hits = 0;
    for (let i = 0; i < ROUNDS; i++) {
        await request(FRONTEND + '/invalidate/' + ID, 'POST');
        misses += await timed();
        hits += await timed();
    }
    console.log('\naverage of ' + ROUNDS + ' rounds:');
    console.log('  miss after invalidate: ' + (misses / ROUNDS).toFixed(2) + ' ms');
    console.log('  hit:                   ' + (hits / ROUNDS).toFixed(2) + ' ms');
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
    const oldPrice = book.data.price;
    await testUpdate('primary', CATALOG, oldPrice + 1);
    await testUpdate('backup', CATALOG_BACKUP, oldPrice + 2);
    await request(CATALOG + '/update/' + ID, 'PUT', { price: oldPrice });
    await testReplicas();
    await measure();

    console.log('\n' + (failed == 0 ? 'all steps passed' : failed + ' steps failed'));
    if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
    console.log('test stopped: ' + (err.cause ? err.cause.code : err.message) + ', are the services running?');
    process.exitCode = 1;
});
