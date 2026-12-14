# Bazar.com - Lab 2 Design Document

Distributed and Operating Systems, Fall 2026

Team: Ameen Salahat, Mohammed Marei

## 1. Overview

In Lab 2 we made Bazar.com faster and kept it working when one copy of a service stops. We
added three things to the system from Lab 1:

- **a cache in the frontend**: the replies of `info` and `search` are kept in memory, so most
  reads don't go to the catalog.
- **replication**: the catalog and the order service run as two copies each (replicas), and
  the frontend sends the requests to them in turn (round-robin).
- **cache consistency**: when a book changes, the catalog tells the frontend to remove it from
  the cache before the change is written, so the client never gets an old price or stock.

We also added three books (5, 6 and 7). The system now runs as five Docker containers:

```
client (host) ---> frontend :5000  (cache + round-robin)
                     |  info, search                 |  purchase
                     v                               v
        catalog1 and catalog2               order1 <--- sync ---> order2
                                               |                     |
                                               v                     v
                                            catalog1              catalog2

  catalog1 (primary) ------ sync ------> catalog2 (backup)
          ^                                  |
          +---- updates sent to catalog2 ----+

  before a catalog replica writes a book, it sends POST /invalidate/:id to the frontend
```

## 2. The cache in the frontend

The cache lives in the memory of the frontend (`cache.js`). It saves the replies of `info`
(key `info:<id>`) and `search` (key `search:<topic>`). Only successful replies are saved, and
`purchase` never uses the cache.

An `info` request works like this:

1. The client sends `GET /info/2` to the frontend.
2. If `info:2` is in the cache the frontend answers from memory (`cache hit` in the log), and
   no other service is called.
3. If not (`cache miss`), it asks one of the catalog replicas, saves the reply in the cache and
   returns it to the client.

**Size and LRU.** The cache holds up to `CACHE_SIZE` entries (10 by default). We keep them in a
JavaScript `Map`, which remembers the order the keys were added. Every hit moves the entry to
the end, so the first key is always the one that wasn't used for the longest time, and that
one is removed when the cache is full. `CACHE_ENABLED=false` turns the cache off, which we use
for the measurements.

**Invalidation.** `POST /invalidate/:id` removes `info:<id>` and answers `{ removed: true }` or
`{ removed: false }`. The `search` entries stay, because they only hold ids and titles, and an
update only changes the price or the stock. There is one more case: an invalidate can arrive
while the frontend is still waiting for the catalog, and the old reply would then be saved
after the book had changed. To avoid this the cache counts the removals, and a reply is saved
only if the count did not change while waiting for it.

`GET /cache` shows the entries and the number of hits and misses. `tests/cacheTest.js` uses it
to check that a purchase or an update removes the old value.

## 3. Load balancing

The frontend has a list of addresses for each service, `CATALOG_URLS` and `ORDER_URLS`, and
each list has its own turn counter (`loadBalancer.js`). Requests go to the replicas one after
the other: catalog1, catalog2, catalog1 and so on, and the same for the two order replicas.
The log shows the replica every request was sent to. Cache hits don't count, because they
never leave the frontend.

**When a replica doesn't respond** the frontend sends the request to the next one in the list,
so the client gets a normal answer. If no replica responds it returns 503. An error reply such
as 404 or "out of stock" is a real answer, so it goes back to the client and nothing is sent
again.

**Purchases are more careful.** A read can be repeated with no harm, but a purchase sent twice
could take two copies. So a purchase goes to the next replica only if it never reached the
first one: the connection was refused, the host could not be reached or its name was not found
(this is what a stopped container gives in Docker). If the request timed out, the first replica
may have already done it, so the frontend returns 503 and does not send it again. Reads time
out after 5 seconds and purchases after 10.

We don't check the health of the replicas. A replica that is down is still tried when its turn
comes, which costs one failed attempt, and it is used again as soon as it is back.

## 4. Replication of the catalog

The catalog keeps the stock, so the two copies must never disagree on how many books are left.
We used **primary-backup** replication: catalog1 is the primary and catalog2 is the backup.
The role comes from an environment variable: a catalog with `PRIMARY_URL` set is a backup,
without it it is the primary.

**Reads** (`info` and `search`) can go to any copy. Each copy answers from its own memory.

**Writes** (`PUT /update/:id`) are only done by the primary:

1. If the update reaches the backup, the backup does not change anything. It sends the same
   request to the primary and returns the primary's answer. If the primary does not answer it
   returns 503.
2. The primary checks the request (404 for an unknown book, 400 for wrong values, 409 if the
   stock would go below 0) and changes the book in memory. The check and the change happen with
   no `await` between them, so Node can't run another request in the middle. Two purchases of
   the last copy at the same time can't both pass the check, even when they come from two
   different order replicas.
3. It sends `POST /invalidate/:id` to the frontend and waits for the answer.
4. It writes the books to its own file.
5. It sends the changed book to the backup with `PUT /sync/:id`.
6. Only then it answers the request.

The backup saves the book it gets in `/sync` in the same order: memory, invalidate, file. The
invalidate is sent before the file is written, so when the client gets the answer of a purchase
or an update, the old value is already out of the cache.

Every write on the primary gets a number that only grows (it starts from the current time, so
it keeps growing after a restart). The number is sent with the sync, and the backup ignores a
sync with a smaller number than the last one it saved for this book. So if two syncs of the same
book arrive in the wrong order, the backup keeps the newer one.

If the backup is down, the primary only prints that the sync failed and the update still
succeeds. If the frontend is down, the invalidate fails and the update still succeeds.

**Recovery of the backup.** While the backup is down it misses the syncs, so when it starts it
asks the primary for all the books and the number of the last write (`GET /books`). For every
book that is different it replaces its copy, sends an invalidate to the frontend and writes its
file. This runs right after the backup starts listening, so a sync that arrives in the middle is
not lost: a book is only replaced if the backup did not already save a newer sync for it (the
same write numbers). If the primary is down too, the backup answers reads with the books in its
file and asks the primary again every 5 seconds until it answers. The primary never needs this,
because no write can happen while it is down.

## 5. Replication of the orders

The two order replicas (order1 and order2) both handle purchases, and both keep the full list
of orders:

- Each order replica has a list of catalogs (`CATALOG_URLS`): order1 uses catalog1 first and
  order2 uses catalog2 first, so the reads are spread over both catalogs. If its catalog does
  not respond, it uses the other one. The `info` request can always be sent again, but the
  update is sent to the next catalog only if it never reached the first one (connection
  refused or the name was not found), so one purchase can't take two copies. Updates that reach
  catalog2 are forwarded to the primary, so the stock is always checked in one place. If order2 reads a stock that is a little old from catalog2, it can't sell a book
  that is not there, because the primary answers 409 and the purchase fails as "out of stock".
- After a replica saves an order in its file, it sends it to the other replica with
  `POST /sync`. The other replica saves it, and ignores an order id it already has.
- The order id starts with the number of the replica (`1-5`, `2-5`), so the two replicas never
  give the same id to different orders. After a restart a replica continues from the biggest
  number it already used.
- Failed purchases (out of stock) are saved and synced too, like in Lab 1.

If the other replica is down the purchase still succeeds and the replica only prints that the
sync failed.

**Recovery of an order replica.** When an order replica starts, it asks the other one for all
its orders (`GET /orders`) and saves the ones it doesn't have. If the other replica is down it
tries again every 5 seconds. Because both replicas do this, they end with the same orders even
if they were down at different times. After the recovery a replica continues its numbering from
the biggest id it has, so it never reuses an id even if its own file was lost.

## 6. Running in Docker

`docker-compose.yml` starts five containers on one network (`bazar-net`): frontend, catalog1,
catalog2, order1 and order2. The two copies of a service use the same image and the same code;
everything that is different comes from environment variables (`PRIMARY_URL`, `PEER_URL`,
`REPLICA_ID`, `CATALOG_URL`, `DATA_FILE`, `FRONTEND_URL`). Inside the network the services
call each other by the container name (`http://catalog1:4000`).

Each replica keeps its data in its own folder on the host (`data/catalog1`, `data/catalog2`,
`data/order1`, `data/order2`) with a volume, so the data stays after `docker compose down`.
The first time a catalog starts, it copies the books from `src/catalog/catalog.json`.

## 7. How to run

You need Docker Desktop and Node.js 18 or newer. From the project folder:

```
docker compose up --build                       # starts the five containers
node client/client.js demo                      # in another terminal
node client/client.js info 2                    # or one command at a time
node tests/cacheTest.js                         # the cache consistency test
node tests/testPerformance.js                   # the measurements (docker must be running)
node tests/plotPerformance.js                   # the plots from docs/performance.csv
docker compose down                             # stop
```

To start again with the original books, delete the `data` folder after `docker compose down`.
To run without the cache, start with `$env:CACHE_ENABLED="false"` (PowerShell) or
`CACHE_ENABLED=false` (bash). The ports on the host are 5000 (frontend), 4000 and 4001
(catalog1, catalog2) and 3001 and 3002 (order1, order2). More details are in the README.

The output of every part (cache hit and miss, round-robin, invalidate, sync of the catalog and
the orders, concurrent purchases, a replica going down and recovering) is in
[lab2-output.txt](lab2-output.txt), and the measurements are in
[performance.md](performance.md).

## 8. Results in short

Inside the Docker network the cache makes `info` 2.4 times faster (4.56 ms -> 1.87 ms) and
`search` 2 times faster. From the host the gain is only 1.2x to 1.3x, because each request
from Windows into a container costs about 10 ms more, with or without the cache. A miss after
an invalidate costs about the same as a read without the cache. An update costs about 32 ms
because it waits for two invalidates, a file write and a sync. In 200 tests, no read after an
update returned the old value. The full tables and plots are in [performance.md](performance.md).

## 9. Design tradeoffs

- **Primary-backup instead of letting both catalogs write.** If both copies could change the
  stock, two purchases of the last copy on different replicas could both succeed, and we would
  need a lock or an agreement between the replicas. With one primary the check is in one place
  and it is simple. The cost is that a write on the backup takes one extra request, and no
  write can happen while the primary is down.
- **Invalidate before the write and wait for it.** This makes every update a little slower
  (it waits for the frontend), but the client never sees an old value after its update is done.
  The other choice, sending the invalidate after answering, is faster but a read right after the
  update could still get the old value.
- **Syncing after the write instead of before.** The primary answers only after the backup
  saved the change (or after the sync failed), so most of the time both copies agree when the
  client gets the answer. We don't wait for the backup to agree before changing the primary
  (like two-phase commit), because that would block every write when the backup is down.
- **Each order replica reads from its own catalog replica first.** This spreads the reads over
  both catalogs. The stock it reads may be a little old, but this is safe because the primary
  checks the stock again on the write.
- **Recovery by copying everything.** A replica that starts takes all the books or all the
  orders from the other copy, instead of only the changes it missed. With 7 books and a few
  hundred orders this is small and simple. With a big store it would be better to send only the
  changes after the last write number or order id the replica has.

## 10. Known problems

- **No writes while the primary is down.** If catalog1 stops, every update and purchase fails
  (the backup answers 503), even though catalog2 is still running. Reads still work (part 9 of
  lab2-output.txt).
- **A sync lost while both replicas are running is not recovered.** A replica only recovers
  when it starts. If one sync fails while both are up (for example a short network problem),
  the backup or the other order replica stays behind until that book or order changes again,
  or until it restarts.
- **The primary is fixed.** If catalog1 is lost for good, someone has to change the
  environment variables to make catalog2 the primary.
- **Reads from the backup can be a little old.** Between the moment the primary writes and the
  moment the sync reaches the backup (a few ms), a read sent to catalog2 can still get the old
  stock. When the sync arrives the backup sends its own invalidate, so this old value does not
  stay in the cache.

## 11. Possible improvements

- **Choosing a new primary.** The backup could check the primary every few seconds, and if it
  does not answer a few times in a row, become the primary itself. To avoid two primaries after
  the old one comes back, the new primary could have a higher "term" number that the old one
  must accept, like in leader election (for example Raft).
- **A sync that is not lost.** Instead of trying once, a replica could keep the syncs that
  failed in a list and send them again when the other replica answers, or the replicas could
  compare their data every few seconds (for example the last write number) and run the same
  recovery we run on start.
- **More replicas.** The primary could have a list of backups instead of one `PEER_URL`, and
  send the sync to all of them at the same time.
