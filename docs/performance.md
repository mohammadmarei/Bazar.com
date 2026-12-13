# Bazar.com - Lab 2 Performance Results

All the numbers here come from one run of `node tests/testPerformance.js` (200 requests for
each test) on a laptop with Windows 11 and Docker Desktop, with the five containers running and
a fresh `data/` folder. The raw numbers are in [performance.csv](performance.csv) and the
plots are made from it with `node tests/plotPerformance.js`.

## How we measured

- The script restarts only the frontend container twice: once with `CACHE_ENABLED=false` and
  once with `CACHE_ENABLED=true`. The catalog and order replicas stay the same.
- The requests are sent one after the other (not at the same time), and before each test we send
  a few requests that are not counted, so the first connection does not change the average.
- `info` asks for books 1 to 7 in turn, and `search` asks for the two topics in turn. With a
  cache of 10 entries all of them fit, so with the cache on almost every read is a hit.
- `purchase` buys book 1 200 times. Before that the script sets its stock to 210 so no purchase
  fails.
- Every read and purchase is measured in two places:
  - **from the host**: the script runs on Windows and sends the request to `localhost:5000`,
    like the client does.
  - **inside Docker**: the same reads are sent from inside the frontend container to
    `localhost:5000`. This removes the Windows -> Docker network from the time, so we can see
    what the cache itself saves.

## 1. Response time with and without the cache

| Request  | Measured from | Cache off (ms) | Cache on (ms) | Faster with cache |
|----------|---------------|---------------:|--------------:|------------------:|
| info     | host          | 14.37          | 12.10         | 1.2x              |
| search   | host          | 14.24          | 10.96         | 1.3x              |
| purchase | host          | 56.13          | 56.18         | -                 |
| info     | inside Docker | 4.56           | 1.87          | 2.4x              |
| search   | inside Docker | 4.14           | 2.06          | 2.0x              |

(averages, the median, min and max are in the csv)

![Response time with and without the cache](performance-cache.svg)

**How much does the cache help?**

- Inside Docker the cache makes `info` 2.4 times faster and `search` 2 times faster. With a
  hit, the frontend answers from memory and does not wait for the catalog, so it saves one full
  request to a catalog replica (about 2-2.7 ms here).
- From the host the gain is small (1.2x to 1.3x). Each request from Windows into a container
  goes through the Docker Desktop network (port forwarding into the Linux VM), and this alone
  costs about 10 ms. That is the same with or without the cache, so it hides most of the
  difference. The real client also runs on the host, so this is what a user of our system
  would see on this machine.
- Purchases are never cached, so the cache does not make them faster (56 ms in both modes).
  A purchase is slower than a read because it does more
  work: the order replica asks a catalog replica for the book, sends the update to the primary,
  the primary sends the invalidate to the frontend, writes the file and syncs the backup, and
  then the order replica saves the order and syncs the other order replica.

## 2. Cost of cache consistency

These were measured with the cache on. For the update test the script does 200 times:
read book 3 (miss, now it's in the cache), read it again (hit), send `PUT /update/3` with a new
price to catalog1, then read book 3 again (miss) and check that it shows the new price.

| What we measured                               | From host (ms) | Inside Docker (ms) |
|------------------------------------------------|---------------:|-------------------:|
| info served from the cache (hit)               | 10.96          | 1.87               |
| `POST /invalidate/:id` to the frontend         | 9.98           | 1.02               |
| first info after an invalidate (miss)          | 13.64          | 3.07               |
| `PUT /update/:id` (invalidate + write + sync)  | 31.61          | -                  |

Reads after an update that returned the old price: **0 of 200**.

![Cost of keeping the cache consistent](performance-consistency.svg)

**What is the overhead of the consistency operations?**

- An invalidate is a very small request: the frontend only removes one key from a Map. Inside
  Docker it takes about 1 ms, and almost all of that is the HTTP request itself. From the host
  it costs about the same as any other request (10 ms) because of the Docker network.
- For an update, the invalidate is part of the time the client waits: the catalog sends the
  invalidate and waits for the reply before it writes the file, then it writes and syncs the
  backup. The backup also sends an invalidate when it saves the sync. So one update costs two
  invalidates, one file write and one sync, and that is why it takes about 32 ms compared to
  11-14 ms for a read.
- The overhead is only paid on writes. Reads do not do anything extra to stay consistent.

**What is the latency of a request that sees a cache miss?**

- The first read after an invalidate takes 3.07 ms inside Docker, compared to 1.87 ms for a hit,
  so a miss costs about 1.2 ms more (1.6 times a hit). From the host it is 13.64 ms compared to
  10.96 ms.
- A miss after an invalidate costs about the same as a read with the cache off (4.56 ms inside
  Docker, a bit less here), because it does the same work: the frontend asks a catalog replica
  and then saves the reply in the cache.

## Notes

- The results depend on the machine and change between runs. An earlier run on the same laptop
  gave 3.71 ms -> 1.24 ms for `info` inside Docker (3.0x) and 41-49 ms for a purchase, so the
  numbers can move by 20-30%, but the cache was always 2-3 times faster inside Docker and only
  1.1-1.3 times faster from the host.
- To measure again, run
  `node tests/testPerformance.js` and then `node tests/plotPerformance.js` to update the csv
  and the plots. The purchases change the stock in `data/`, so stop the containers and delete
  `data/` after the test to go back to the original books.
- The test sends one request at a time, so these numbers show the time of one request and not
  how many requests per second the system can handle.
