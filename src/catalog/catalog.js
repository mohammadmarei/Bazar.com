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
app.put('/update/:id', (req, res) => {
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

    // the check and the update happen in the same request,
    // so two orders at the same time can't both take the last copy
    if (newQuantity < 0) {
        console.log('update: not enough stock for ' + book.title);
        return res.status(409).json({ message: 'Not enough stock' });
    }

    book.quantity = newQuantity;
    if (price != undefined) book.price = Number(price);
    saveBooks();

    console.log('updated:', book);
    res.json(book);
});

app.listen(PORT, () => {
    console.log('Catalog server is running on port ' + PORT);
    console.log('  role:     ' + (IS_PRIMARY ? 'primary' : 'backup of ' + PRIMARY_URL));
    console.log('  data:     ' + FILE + ' (' + books.length + ' books)');
    console.log('  peer:     ' + (PEER_URL || 'none'));
    console.log('  frontend: ' + (FRONTEND_URL || 'none'));
});
