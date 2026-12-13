// Order service
// handles purchase requests: asks the catalog if the book is in stock, then takes one copy
//
// in Lab 2 there are two copies of this service (order-1 and order-2),
// so everything that is different between them comes from environment variables:
//   PORT         the port to listen on (default 3000)
//   DATA_FILE    the file this copy keeps its orders in (default orders.json)
//   REPLICA_ID   the number of this copy, it is the first part of every order id (default 1)
//   CATALOG_URLS addresses of the catalog copies, separated by commas. this copy uses the
//                first one, and the next one only if the first one doesn't respond
//                (CATALOG_URL with one address still works)
//   PEER_URL     address of the other copy, every new order is sent to it
//
// when a copy starts it takes from the other copy the orders it missed while it was down

const express = require('express');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const CATALOG_URLS = (process.env.CATALOG_URLS || process.env.CATALOG_URL || 'http://localhost:4000')
    .split(',').map(url => url.trim()).filter(url => url != '');
const FILE = path.resolve(__dirname, process.env.DATA_FILE || 'orders.json');
const REPLICA_ID = process.env.REPLICA_ID || '1';
const PEER_URL = process.env.PEER_URL || '';

// the folder of the data file may not exist the first time a copy starts
fs.mkdirSync(path.dirname(FILE), { recursive: true });

// load the old orders from the file (if there are any)
let orders = [];
if (fs.existsSync(FILE)) {
    const data = fs.readFileSync(FILE, 'utf8');
    if (data.trim() != '') orders = JSON.parse(data);
}

// both copies keep all the orders, so the id starts with the copy's number
// (1-5, 2-5, ...) and two copies never give the same id to different orders
function biggestNumber() {
    return orders
        .filter(o => String(o.id).startsWith(REPLICA_ID + '-'))
        .reduce((max, o) => Math.max(max, Number(String(o.id).split('-')[1])), 0);
}
let lastNumber = biggestNumber();

// errors that mean the request never reached the catalog, so it's safe to send it to the next one
const NOT_REACHED = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH'];

// sends a request to the first catalog in the list, and to the next one if it doesn't respond.
// an update is only sent again if it never reached the first catalog,
// so one purchase can't take two copies of the book
async function toCatalog(method, path, body) {
    let lastError;
    for (const url of CATALOG_URLS) {
        try {
            return await axios({ method: method, url: url + path, data: body, timeout: 5000 });
        } catch (err) {
            // an error reply from the catalog (404, 409, 503) is still a reply
            if (err.response) throw err;
            if (method != 'get' && !NOT_REACHED.includes(err.code)) throw err;
            console.log('  catalog ' + url + ' is not responding: ' + err.message);
            lastError = err;
        }
    }
    throw lastError;
}

function writeOrders() {
    fs.writeFileSync(FILE, JSON.stringify(orders, null, 2));
}

// saves a new order in this copy, then sends it to the other copy
// so both files always have the same list of orders
async function saveOrder(bookId, book, status) {
    lastNumber++;
    const order = {
        id: REPLICA_ID + '-' + lastNumber,
        bookId: parseInt(bookId),
        title: book.title,
        price: book.price,
        status: status,
        date: new Date().toISOString()
    };
    orders.push(order);
    writeOrders();
    await syncToPeer(order);
}

// if the other copy doesn't answer we only print it, the purchase is not cancelled
async function syncToPeer(order) {
    if (PEER_URL == '') return;
    try {
        await axios.post(PEER_URL + '/sync', order, { timeout: 2000 });
        console.log('  order ' + order.id + ' synced to ' + PEER_URL);
    } catch (err) {
        console.log('  sync of order ' + order.id + ' to ' + PEER_URL + ' failed: ' + err.message);
    }
}

// the other copy sends every new order here
app.post('/sync', (req, res) => {
    const order = req.body || {};
    if (!order.id) {
        return res.status(400).json({ message: 'Wrong sync request' });
    }

    // the same order can't be saved twice
    if (orders.some(o => o.id == order.id)) {
        console.log('sync order ' + order.id + ': already saved, ignored');
        return res.json({ saved: false });
    }

    orders.push(order);
    writeOrders();
    console.log('sync order ' + order.id + ' (' + order.status + ': ' + order.title + ') saved');
    res.json({ saved: true });
});

// all the orders of this copy, the other copy asks for them when it starts
app.get('/orders', (req, res) => {
    res.json(orders);
});

// takes the orders this copy doesn't have from the other copy.
// it runs after listen, and if the other copy doesn't answer it tries again every 5 seconds,
// so the two copies end with the same orders even if they were down at different times
async function recoverFromPeer() {
    try {
        const res = await axios.get(PEER_URL + '/orders', { timeout: 3000 });
        const missing = res.data.filter(o => !orders.some(mine => mine.id == o.id));
        if (missing.length > 0) {
            orders.push(...missing);
            writeOrders();
            missing.forEach(o => console.log('  recovered order ' + o.id + ' (' + o.status + ': ' + o.title + ')'));
        }
        // our own orders may come back from the other copy if our file was lost
        lastNumber = Math.max(lastNumber, biggestNumber());
        console.log('recovery from ' + PEER_URL + ' done, ' + missing.length + ' orders were missing');
    } catch (err) {
        console.log('recovery: ' + PEER_URL + ' not responding (' + err.message + '), trying again in 5 seconds');
        setTimeout(recoverFromPeer, 5000);
    }
}

app.post('/purchase/:id', async (req, res) => {
    const id = req.params.id;
    let book;

    try {
        // first ask the catalog about the book
        const info = await toCatalog('get', '/info/' + id);
        book = info.data;

        if (book.quantity <= 0) {
            console.log('out of stock: ' + book.title);
            await saveOrder(id, book, 'failed');
            return res.status(400).json({ message: book.title + ' is out of stock' });
        }

        // the book is available, so decrease the stock by 1
        const update = await toCatalog('put', '/update/' + id, { change: -1 });

        console.log('bought book ' + book.title);
        await saveOrder(id, book, 'success');
        res.json({
            message: 'bought book ' + book.title,
            title: book.title,
            price: book.price,
            left: update.data.quantity
        });
    } catch (err) {
        if (err.response && err.response.status == 404) {
            console.log('book ' + id + ' not found');
            return res.status(404).json({ message: 'Book not found' });
        }
        // 409 = another order took the last copy between our two requests
        if (err.response && err.response.status == 409) {
            console.log('out of stock: ' + book.title);
            await saveOrder(id, book, 'failed');
            return res.status(400).json({ message: book.title + ' is out of stock' });
        }
        console.log('error: ' + err.message);
        res.status(500).json({ message: 'Could not reach the catalog service' });
    }
});

app.listen(PORT, () => {
    console.log('Order server is running on port ' + PORT);
    console.log('  replica: ' + REPLICA_ID);
    console.log('  data:    ' + FILE + ' (' + orders.length + ' orders)');
    console.log('  catalog: ' + CATALOG_URLS.join(', '));
    console.log('  peer:    ' + (PEER_URL || 'none'));
    if (PEER_URL != '') recoverFromPeer();
});
