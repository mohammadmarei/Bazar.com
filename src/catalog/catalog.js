// Catalog service
// keeps the books in a json file and handles the query and update requests
//
// in Lab 2 there are two copies of this service (catalog-1 and catalog-2),
// so everything that is different between them comes from environment variables:
//   PORT          the port to listen on (default 4000)
//   DATA_FILE     the file this copy keeps its books in (default catalog.json)
//   PRIMARY_URL   address of the primary copy, empty on the primary itself
//   PEER_URL      address of the other copy
//   FRONTEND_URL  address of the frontend, to remove changed books from its cache
//
// when the backup starts it takes all the books from the primary (GET /books),
// so it gets the changes it missed while it was down

const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 4000;
const FILE = path.resolve(__dirname, process.env.DATA_FILE || 'catalog.json');
const PRIMARY_URL = process.env.PRIMARY_URL || '';
const PEER_URL = process.env.PEER_URL || '';
const FRONTEND_URL = process.env.FRONTEND_URL || '';

// the copy without a PRIMARY_URL is the primary, all the writes go to it
const IS_PRIMARY = PRIMARY_URL == '';

// the first time a copy starts it has no data file yet,
// so it starts with the same books as catalog.json
if (!fs.existsSync(FILE)) {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.copyFileSync(__dirname + '/catalog.json', FILE);
    console.log('created ' + FILE + ' from catalog.json');
}

// read the books from the file when the server starts
let books = JSON.parse(fs.readFileSync(FILE, 'utf8'));

function saveBooks() {
    fs.writeFileSync(FILE, JSON.stringify(books, null, 2));
}

// asks the frontend to remove a book from its cache (server-push invalidation).
// it is always called before the book is written to the file.
// if the frontend doesn't answer we only print it, the update still happens
async function invalidate(id) {
    if (FRONTEND_URL == '') return;
    try {
        const res = await fetch(FRONTEND_URL + '/invalidate/' + id, {
            method: 'POST',
            signal: AbortSignal.timeout(2000)
        });
        console.log('  invalidate book ' + id + ' sent to the frontend (' + res.status + ')');
    } catch (err) {
        console.log('  invalidate book ' + id + ' failed: ' + err.message);
    }
}

// every write on the primary gets a bigger number than the one before.
// it starts from the time, so it keeps growing after the primary restarts.
// the backup uses it to ignore a sync that arrives after a newer one
let writeNumber = Date.now();
const lastSync = {};

// the primary sends the book after the change to the other copy
async function syncToPeer(book, number) {
    if (PEER_URL == '') return;
    try {
        const res = await fetch(PEER_URL + '/sync/' + book.id, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ book: book, number: number }),
            signal: AbortSignal.timeout(2000)
        });
        console.log('  synced book ' + book.id + ' to ' + PEER_URL + ' (' + res.status + ')');
    } catch (err) {
        console.log('  sync of book ' + book.id + ' to ' + PEER_URL + ' failed: ' + err.message);
    }
}

// a backup doesn't change books itself, it sends the update to the primary
// and returns the primary's answer
async function forwardToPrimary(req, res) {
    console.log('update book ' + req.params.id + ': forwarded to the primary ' + PRIMARY_URL);
    try {
        const answer = await fetch(PRIMARY_URL + '/update/' + req.params.id, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(req.body || {}),
            signal: AbortSignal.timeout(5000)
        });
        res.status(answer.status).json(await answer.json());
    } catch (err) {
        console.log('  primary not responding: ' + err.message);
        res.status(503).json({ message: 'Primary catalog not available' });
    }
}

// query by topic
app.get('/search/:topic', (req, res) => {
    const topic = req.params.topic.toLowerCase();
    const result = books
        .filter(b => b.topic.toLowerCase() == topic)
        .map(b => ({ id: b.id, title: b.title }));

    console.log('search "' + req.params.topic + '":', result);
    res.json(result);
});

// query by item
app.get('/info/:id', (req, res) => {
    const book = books.find(b => b.id == req.params.id);
    if (!book) {
        console.log('info: book ' + req.params.id + ' not found');
        return res.status(404).json({ message: 'Book not found' });
    }

    console.log('info:', book);
    res.json({ title: book.title, quantity: book.quantity, price: book.price });
});

// update a book
// the body can have price (new price), quantity (new stock)
// or change (add/remove from the stock, the order service sends -1)
app.put('/update/:id', async (req, res) => {
    if (!IS_PRIMARY) return forwardToPrimary(req, res);

    const book = books.find(b => b.id == req.params.id);
    if (!book) {
        return res.status(404).json({ message: 'Book not found' });
    }

    const { price, quantity, change } = req.body || {};
    let newQuantity = book.quantity;
    if (quantity != undefined) newQuantity = Number(quantity);
    if (change != undefined) newQuantity += Number(change);

    if (isNaN(newQuantity) || (price != undefined && isNaN(price))) {
        return res.status(400).json({ message: 'Wrong values' });
    }

    // the check and the change in memory happen with no await between them,
    // so two orders at the same time can't both take the last copy,
    // and every read after this point already gets the new values
    if (newQuantity < 0) {
        console.log('update: not enough stock for ' + book.title);
        return res.status(409).json({ message: 'Not enough stock' });
    }

    book.quantity = newQuantity;
    if (price != undefined) book.price = Number(price);
    const number = ++writeNumber;
    const changed = { ...book };
    console.log('update book ' + book.id + ' (write ' + number + ')');

    // remove the book from the cache first, then write the file, then tell the backup
    await invalidate(book.id);
    saveBooks();
    console.log('  updated:', changed);
    await syncToPeer(changed, number);

    res.json(changed);
});

// the primary sends every changed book here, so the backup has the same data
app.put('/sync/:id', async (req, res) => {
    const { book, number } = req.body || {};
    if (!book || book.id != req.params.id) {
        return res.status(400).json({ message: 'Wrong sync request' });
    }

    // two syncs for the same book can arrive in the wrong order,
    // so we keep only the newest one
    if (lastSync[book.id] != undefined && number <= lastSync[book.id]) {
        console.log('sync book ' + book.id + ': old write ' + number + ', ignored');
        return res.json({ saved: false });
    }
    lastSync[book.id] = number;

    // same order as on the primary: memory, then invalidate, then the file
    const i = books.findIndex(b => b.id == book.id);
    if (i == -1) books.push(book);
    else books[i] = book;
    console.log('sync book ' + book.id + ' from the primary (write ' + number + ')');

    await invalidate(book.id);
    saveBooks();
    console.log('  saved:', book);
    res.json({ saved: true });
});

// all the books and the number of the last write,
// a backup asks the primary for this when it starts
app.get('/books', (req, res) => {
    res.json({ number: writeNumber, books: books });
});

// a backup that was down missed the syncs sent in that time, so when it starts it takes
// all the books from the primary. it runs after listen, so a sync that comes in the
// middle is not lost: a book is only replaced if no newer sync was saved for it already.
// if the primary doesn't answer, it tries again every 5 seconds
async function recoverFromPrimary() {
    try {
        const res = await fetch(PRIMARY_URL + '/books', { signal: AbortSignal.timeout(3000) });
        const data = await res.json();
        let changed = 0;

        for (const book of data.books) {
            if (lastSync[book.id] != undefined && lastSync[book.id] >= data.number) continue;
            lastSync[book.id] = data.number;

            const i = books.findIndex(b => b.id == book.id);
            if (i != -1 && JSON.stringify(books[i]) == JSON.stringify(book)) continue;
            if (i == -1) books.push(book);
            else books[i] = book;
            changed++;
            console.log('  recovered book ' + book.id + ':', book);
            await invalidate(book.id);
        }

        if (changed > 0) saveBooks();
        console.log('recovery from the primary done, ' + changed + ' books were different');
    } catch (err) {
        console.log('recovery: primary not responding (' + err.message + '), trying again in 5 seconds');
        setTimeout(recoverFromPrimary, 5000);
    }
}

app.listen(PORT, () => {
    console.log('Catalog server is running on port ' + PORT);
    console.log('  role:     ' + (IS_PRIMARY ? 'primary' : 'backup of ' + PRIMARY_URL));
    console.log('  data:     ' + FILE + ' (' + books.length + ' books)');
    console.log('  peer:     ' + (PEER_URL || 'none'));
    console.log('  frontend: ' + (FRONTEND_URL || 'none'));
    if (!IS_PRIMARY) recoverFromPrimary();
});
