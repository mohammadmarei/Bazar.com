// Order service
// handles purchase requests: asks the catalog if the book is in stock, then takes one copy
//
// in Lab 2 there are two copies of this service (order-1 and order-2),
// so everything that is different between them comes from environment variables:
//   PORT         the port to listen on (default 3000)
//   DATA_FILE    the file this copy keeps its orders in (default orders.json)
//   REPLICA_ID   the number of this copy, it is the first part of every order id (default 1)
//   CATALOG_URL  address of the catalog this copy asks about the books

const express = require('express');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const CATALOG_URL = process.env.CATALOG_URL || 'http://localhost:4000';
const FILE = path.resolve(__dirname, process.env.DATA_FILE || 'orders.json');
const REPLICA_ID = process.env.REPLICA_ID || '1';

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
let lastNumber = orders
    .filter(o => String(o.id).startsWith(REPLICA_ID + '-'))
    .reduce((max, o) => Math.max(max, Number(String(o.id).split('-')[1])), 0);

function saveOrder(bookId, book, status) {
    lastNumber++;
    orders.push({
        id: REPLICA_ID + '-' + lastNumber,
        bookId: parseInt(bookId),
        title: book.title,
        price: book.price,
        status: status,
        date: new Date().toISOString()
    });
    fs.writeFileSync(FILE, JSON.stringify(orders, null, 2));
}

app.post('/purchase/:id', async (req, res) => {
    const id = req.params.id;
    let book;

    try {
        // first ask the catalog about the book
        const info = await axios.get(CATALOG_URL + '/info/' + id);
        book = info.data;

        if (book.quantity <= 0) {
            console.log('out of stock: ' + book.title);
            saveOrder(id, book, 'failed');
            return res.status(400).json({ message: book.title + ' is out of stock' });
        }

        // the book is available, so decrease the stock by 1
        const update = await axios.put(CATALOG_URL + '/update/' + id, { change: -1 });

        saveOrder(id, book, 'success');
        console.log('bought book ' + book.title);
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
            saveOrder(id, book, 'failed');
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
    console.log('  catalog: ' + CATALOG_URL);
});
