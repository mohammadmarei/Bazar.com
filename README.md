# Bazar.com

Lab 1 and Lab 2 for Distributed and Operating Systems, Fall 2026.

Bazar.com is a small online book store with seven books, built from three microservices.
The services talk to each other with HTTP REST calls, and each one runs in its own Docker
container.

Team: Ameen Salahat, Mohammed Marei

## Architecture

```
client (host) ---> frontend :5000 ---> catalog :4000   (search, info)
                        |
                        +------> order :3000 ---> catalog :4000   (info, then update)
```

| Service  | Folder            | Port | What it does                                              |
|----------|-------------------|------|-----------------------------------------------------------|
| frontend | `src/front-end/`  | 5000 | Receives the client's requests and forwards them          |
| catalog  | `src/catalog/`    | 4000 | Keeps the books, their stock and price in `catalog.json`  |
| order    | `src/order/`      | 3000 | Handles purchases and keeps the orders in `orders.json`   |

All services are written in Node.js with Express.

## REST API

| Service  | Request                | Reply                                                     |
|----------|------------------------|-----------------------------------------------------------|
| frontend | `GET /search/:topic`   | List of `{ id, title }` for the books in this topic      |
| frontend | `GET /info/:id`        | `{ title, quantity, price }`                              |
| frontend | `POST /purchase/:id`   | `{ message: "bought book ...", title, price, left }`      |
| catalog  | `GET /search/:topic`   | Same as the frontend                                      |
| catalog  | `GET /info/:id`        | Same as the frontend, or 404                              |
| catalog  | `PUT /update/:id`      | Body: `price`, `quantity` or `change`. 409 if the stock would go below 0 |
| order    | `POST /purchase/:id`   | Buys one copy, or fails if the book is out of stock       |

The two topics are `distributed systems` and `undergraduate school`.

## Lab 2: replication and caching

In Lab 2 the frontend gets an in-memory cache and a round-robin load balancer, and the
catalog and order services run as two replicas each:

```
client (host) ---> frontend :5000  (cache + round-robin)
                     |  reads                     |  purchase
                     v                            v
          catalog-1 (primary)  catalog-2      order-1     order-2
             catalog1.json   catalog2.json   orders1.json  orders2.json
```

- Only `info` and `search` are served from the cache. Purchases and updates always go to the
  backend.
- All writes go to catalog-1, the primary. If catalog-2 receives an update, it forwards it to
  catalog-1. This keeps the two replicas from selling the last copy twice.
- Before a catalog replica writes a book to its file, it asks the frontend to remove that book
  from the cache.
- After writing, catalog-1 sends the new book to catalog-2. After saving an order, each order
  replica sends it to the other one.
- Each order replica uses its own catalog first, and the other catalog if its own one is down.
- When catalog-2 or an order replica starts, it takes what it missed while it was down from the
  other copy (`GET /books` or `GET /orders`), and tries again every 5 seconds if that copy is
  down too.

The new books in Lab 2:

| ID | Title                            | Topic                | Stock | Price |
|----|----------------------------------|----------------------|-------|-------|
| 5  | How to finish Project 3 on time  | distributed systems  | 10    | 40    |
| 6  | Why theory classes are so hard   | undergraduate school | 7     | 20    |
| 7  | Spring in the Pioneer Valley     | undergraduate school | 12    | 35    |

New endpoints:

| Service  | Request                | What it does                                                        |
|----------|------------------------|---------------------------------------------------------------------|
| frontend | `POST /invalidate/:id` | Removes the book from the cache. Replies `{ removed: true/false }`  |
| frontend | `GET /cache`           | Shows what is in the cache and the number of hits and misses         |
| catalog  | `PUT /update/:id`      | Same as Lab 1. On catalog-2 it is forwarded to catalog-1             |
| catalog  | `PUT /sync/:id`        | Internal: catalog-1 sends the updated book, catalog-2 saves it       |
| catalog  | `GET /books`           | Internal: all the books and the last write number, for recovery      |
| order    | `POST /sync`           | Internal: one order replica sends a new order to the other           |
| order    | `GET /orders`          | Internal: all the orders of this replica, for recovery               |

Environment variables:

| Variable                         | Used by  | Example                                        |
|----------------------------------|----------|------------------------------------------------|
| `CATALOG_URLS`                   | frontend | `http://catalog1:4000,http://catalog2:4000`    |
| `ORDER_URLS`                     | frontend | `http://order1:3000,http://order2:3000`        |
| `CACHE_ENABLED`, `CACHE_SIZE`    | frontend | `true`, `10`                                   |
| `FRONTEND_URL`                   | catalog  | `http://frontend:5000`                         |
| `PRIMARY_URL`, `PEER_URL`, `DATA_FILE` | catalog | `http://catalog1:4000`, `http://catalog2:4000`, `data/catalog.json` |
| `CATALOG_URLS`, `PEER_URL`, `DATA_FILE`, `REPLICA_ID` | order | `http://catalog1:4000,http://catalog2:4000`, `http://order2:3000`, `data/orders.json`, `1` |

## How to run

You need Docker Desktop and Node.js 18 or newer.

1. Start the five containers (frontend, catalog1, catalog2, order1, order2):
   ```
   docker compose up --build
   ```
2. In another terminal, run the client from the project folder:
   ```
   node client/client.js search "distributed systems"
   node client/client.js info 2
   node client/client.js purchase 2
   node client/client.js update 2 price 55
   node client/client.js test 4 5
   node client/client.js demo
   ```
   `test 4 5` sends 5 purchases for book 4 at the same time. `demo` runs all the commands
   one after the other.
3. Stop the services with Ctrl+C or `docker compose down`.

The client only needs the frontend on port 5000, and `update` talks to catalog1 on port 4000.
The other replicas are also published on the host for testing:

| Container | Host port | Data on the host            |
|-----------|-----------|-----------------------------|
| frontend  | 5000      | -                           |
| catalog1  | 4000      | `data/catalog1/catalog.json` |
| catalog2  | 4001      | `data/catalog2/catalog.json` |
| order1    | 3001      | `data/order1/orders.json`   |
| order2    | 3002      | `data/order2/orders.json`   |

Each replica keeps its data in its own folder under `data/`, so the stock and the orders stay
after a restart. The first time a catalog replica starts, it copies the books from
`src/catalog/catalog.json`. To go back to the original data, run `docker compose down` and
delete the `data` folder.

To run without the cache (for the measurements), set `CACHE_ENABLED` before starting:
```
$env:CACHE_ENABLED="false"; docker compose up --build      # PowerShell
CACHE_ENABLED=false docker compose up --build              # bash
```

If one of these ports is already used on your machine, change the first number of that port
in `docker-compose.yml` (for example `"4005:4000"`).

## Documents

- [docs/design.md](docs/design.md): the design, how it works, tradeoffs, known problems and
  possible improvements
- [docs/output.txt](docs/output.txt): output of `node client/client.js demo` and the logs
  of the three services
- [docs/lab2-design.md](docs/lab2-design.md): Lab 2 design: the cache, load balancing,
  replication, how to run, tradeoffs, known problems and possible improvements
- [docs/lab2-output.txt](docs/lab2-output.txt): output of every part of Lab 2 (cache hit and
  miss, round-robin, invalidate, sync, a replica going down and recovering), of the cache
  consistency test and of the performance test
- [docs/performance.md](docs/performance.md): response times with and without the cache, the
  cost of cache consistency, tables and plots

To test and measure again (with the five containers running):
```
node tests/cacheTest.js           # checks that purchases and updates remove old values from the cache
node tests/testPerformance.js      # 200 requests for each test, saves docs/performance.csv
node tests/plotPerformance.js      # draws the plots in docs/ from the csv
```

## Project structure

```
client/client.js          command line client
docker-compose.yml        runs the five containers
docs/                     design documents, sample output and performance results
tests/                    cache consistency test, performance test and plots
src/catalog/              catalog service
src/order/                order service
src/front-end/            frontend service
```
