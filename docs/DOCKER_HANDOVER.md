# Handover — verify the Docker Compose deployment locally

This file is a **prompt to hand to a Claude coding agent running in VS Code**
on the project owner's machine, where Docker is available.

Everything in this repository has been verified except the containerised
deployment. The environment it was authored in refuses connections to image
registries:

```
failed to resolve reference "docker.io/library/postgres:16-alpine":
Forbidden (agent proxy: no rule or network setting allows this host)
```

So no image was ever built and no container was ever started. `docker compose
config` validates, and the same four-process topology was verified running
natively, but the images, volume mounts, service ordering and container
networking are **untested**. That is the only outstanding item.

Copy everything below the line into the local agent.

---

## Task: verify and, if necessary, repair the Docker Compose deployment

You are working on a durable single-writer order-matching exchange. Your job
is **narrow**: get the existing Docker Compose deployment actually running and
verified, and fix only genuine deployment defects.

### Ground rules

1. **Inspect before changing.** Read `compose.yaml`, `Dockerfile`,
   `frontend/Dockerfile`, `deploy/nginx.conf`, `src/http/main.ts`,
   `src/http/server.ts` (the `listen` method and the Host guard) and
   `src/readmodel/main.ts` before editing anything. The deployment was
   designed deliberately; assume a surprising choice has a reason until you
   have read the comment next to it.
2. **Do not redesign the exchange.** No new services, no new infrastructure,
   no replacing nginx, no adding a message broker, no authentication. If
   something looks architecturally wrong, write it in your report instead of
   changing it.
3. **Never delete the owner's data.** Do not run `docker compose down -v`
   against the default project, and do not remove the `mcx_pgdata` or
   `mcx_waldata` volumes, without explicitly asking first. For anything
   destructive use an **isolated project name** so the volumes are separate:
   `docker compose -p mcxtest ...`. Those you may discard freely.
4. **Report what actually happened.** Paste real command output. If something
   fails and you cannot fix it within the rules above, say so plainly rather
   than working around it.
5. **Do not describe the deployment as verified until containers have been
   built, started and tested.**

### Step 0 — check out the exact commit

The commit to verify is **`9efd14b`** on `main` of
`github.com/Soumya2508/Mini-Centralised-Exchange`.

```bash
git fetch --all
git checkout 9efd14b        # or: git switch main && git pull
git log --oneline -1          # expect 9efd14b (or later on main)
git status --short            # expect a clean tree
```

Work on a branch:

```bash
git switch -c deploy/verify-compose
```

### Step 1 — prerequisites

```bash
docker --version              # Docker Engine 24+ recommended
docker compose version        # v2 (the `docker compose` subcommand, not docker-compose)
docker info | head -20        # the daemon must be running
nproc && free -m && df -h .   # ~2 cores and ~4 GB free is comfortable
```

No `.env` file is required. Credentials live in `compose.yaml` and are
local-only placeholders (`mcx` / `mcx_local_only`). They are not secrets
because nothing in this deployment is reachable off the host.

### Step 2 — what the deployment is supposed to do

Four services:

| service | role | published to the host |
|:--|:--|:--|
| `postgres` | the read model's database | **nothing** |
| `exchange` | the single writer and the REST API | `127.0.0.1:8080` |
| `projector` | independent projection worker | nothing |
| `terminal` | the built React app behind nginx | `127.0.0.1:8081` |

Expected behaviour:

- `postgres` publishes **no** host port. It is reachable only inside the
  Compose network. This is deliberate.
- Published ports are bound to `127.0.0.1`, never `0.0.0.0`. Nothing here is
  authenticated — demo identities are an HTTP header — so exposing it to the
  LAN would expose an unauthenticated exchange.
- `exchange` runs with `--host 0.0.0.0` so it binds the *container's*
  interfaces. Binding `127.0.0.1` inside a container binds that container's
  own loopback, which neither nginx nor Docker's port publishing can reach.
  The host-side binding above is what keeps it private.
- `exchange` runs with `--allow-host exchange` because an nginx location
  without an explicit `proxy_set_header Host` sends the upstream name.
- `exchange` runs **without** `--admin`. Administrative funding is off; adding
  that flag lets any caller mint balances.
- `projector` mounts the WAL volume **read-only** (`waldata:/data:ro`). It
  only ever reads the log.
- `projector` takes no `--market`: it reads the market from the log's genesis
  record and waits for that record to appear.

### Step 3 — build and start

```bash
docker compose build 2>&1 | tail -30
docker compose up -d
docker compose ps
```

Wait for health:

```bash
for i in $(seq 1 60); do
  docker compose ps --format '{{.Service}} {{.Status}}'
  docker compose ps --format '{{.Status}}' | grep -q unhealthy && break
  docker compose ps --format '{{.Status}}' | grep -cq starting || break
  sleep 2
done
docker compose ps
```

Then the logs of each:

```bash
docker compose logs postgres  | tail -20
docker compose logs exchange  | tail -30
docker compose logs projector | tail -30
docker compose logs terminal  | tail -20
```

The exchange's first line is JSON. Confirm `"boundTo":"0.0.0.0"`,
`"projectedEndpoints":true` and `"adminEndpointsEnabled":false`.

The projector's first line is JSON. Confirm `"ready":true`,
`"cursorInitialised":true` and `"maintenanceLeaseHeld":true`.

### Step 4 — container networking, volumes and PostgreSQL connectivity

```bash
# The exchange is reachable from inside the network, by service name.
docker compose exec terminal wget -qO- http://exchange:8080/health; echo

# And through the proxy, which must forward a Host header the exchange allows.
curl -s http://127.0.0.1:8081/health; echo
curl -s http://127.0.0.1:8081/api/market; echo

# PostgreSQL is reachable from the exchange and the projector...
docker compose exec exchange sh -c 'nc -z postgres 5432 && echo "exchange -> postgres OK"'

# ...and NOT from the host.
curl -s --max-time 3 http://127.0.0.1:5432 ; echo "exit=$?  (a non-zero exit is correct)"
docker compose port postgres 5432 || echo "no published port for postgres — correct"

# Volume permissions: the exchange runs as the unprivileged `node` user and
# must own /data.
docker compose exec exchange sh -c 'id && ls -la /data && touch /data/.probe && rm /data/.probe && echo "exchange can write /data"'

# The projector must NOT be able to write there.
docker compose exec projector sh -c 'touch /data/.probe 2>&1 || echo "projector cannot write /data — correct"'
```

Confirm the published bindings are loopback-only:

```bash
docker compose ps --format '{{.Service}} {{.Ports}}'
# Expect 127.0.0.1:8080->8080/tcp and 127.0.0.1:8081->80/tcp, and NOTHING for postgres.
ss -ltnp 2>/dev/null | grep -E '8080|8081' || netstat -ltnp 2>/dev/null | grep -E '8080|8081'
# Expect 127.0.0.1:8080 and 127.0.0.1:8081, never 0.0.0.0 or :::
```

### Step 5 — a genuine fresh start, on isolated volumes

Use a **separate project name** so the owner's volumes are untouched.

```bash
docker compose -p mcxtest down -v          # safe: this project has no prior data
docker compose -p mcxtest up -d --build
sleep 25
docker compose -p mcxtest logs projector | head -5
docker compose -p mcxtest port terminal 80
```

The projector must reach `"ready":true` with **no** `--market` supplied and
with no manual metadata preparation. If it reports that no readable log
appeared, that is the ordering problem described in Step 7.

### Step 6 — exercise the exchange

Against the isolated project (substitute its terminal port if different from
8081; `docker compose -p mcxtest port terminal 80` prints it).

```bash
BASE=http://127.0.0.1:8081

# Demo accounts exist, with starting balances.
curl -s -H 'X-Demo-User: alice' $BASE/api/balances; echo
curl -s -H 'X-Demo-User: bob'   $BASE/api/balances; echo

# Rest a sell, then cross it with a buy. The trade must execute at the
# MAKER's price (68000), not the taker's (68500).
curl -s -X POST $BASE/api/orders -H 'content-type: application/json' \
  -H 'X-Demo-User: bob' \
  -d '{"side":"sell","price":"68000.00","quantity":"0.05000000","idempotencyKey":"hv-1"}'; echo

curl -s -X POST $BASE/api/orders -H 'content-type: application/json' \
  -H 'X-Demo-User: alice' \
  -d '{"side":"buy","price":"68500.00","quantity":"0.03000000","idempotencyKey":"hv-2"}'; echo
# Expect a trade at 68000.000000.

# Idempotency: the SAME key must come back duplicate=true, HTTP 200, and must
# NOT create a second order.
curl -s -o /dev/null -w '%{http_code}\n' -X POST $BASE/api/orders \
  -H 'content-type: application/json' -H 'X-Demo-User: alice' \
  -d '{"side":"buy","price":"68500.00","quantity":"0.03000000","idempotencyKey":"hv-2"}'
# Expect 200, not 201.

# Projected queries, served from PostgreSQL by the independent projector.
sleep 2
curl -s $BASE/api/orderbook?levels=5; echo
curl -s $BASE/api/trades?limit=5; echo
curl -s -H 'X-Demo-User: bob' $BASE/api/orders/open; echo
curl -s $BASE/api/status; echo
# Expect "consistency":"projected" with an asOfDecisionSeq, and in /api/status
# a projection block with "caughtUp":true.

# Cancellation.
OID=$(curl -s -H 'X-Demo-User: bob' $BASE/api/orders/open \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["orders"][0]["orderId"])')
curl -s -X POST $BASE/api/orders/$OID/cancel -H 'content-type: application/json' \
  -H 'X-Demo-User: bob' -d '{"idempotencyKey":"hv-cancel-1"}'; echo

# Administrative funding must be REFUSED (the flag is off by design).
curl -s -o /dev/null -w '%{http_code}\n' -X POST $BASE/api/admin/credit \
  -H 'content-type: application/json' -d '{"userId":1,"asset":"USDT","amount":"1.00"}'
# Expect 400 (no such endpoint), never 200.
```

Open `http://127.0.0.1:8081` in a browser and confirm the terminal loads,
shows the order book and balances, and that placing an order from the UI
works.

### Step 7 — restart, without duplicate demo funding

```bash
# Record balances first.
curl -s -H 'X-Demo-User: alice' $BASE/api/balances | tee /tmp/before.json; echo

# Restart WITHOUT -v, so volumes persist.
docker compose -p mcxtest restart exchange projector
sleep 20

curl -s -H 'X-Demo-User: alice' $BASE/api/balances | tee /tmp/after.json; echo
diff <(python3 -m json.tool /tmp/before.json) <(python3 -m json.tool /tmp/after.json) \
  && echo "IDENTICAL — demo funding was not applied twice"
```

Demo provisioning uses fixed idempotency keys (`demo-funding:<userId>:<asset>`),
so a restart must not re-credit. A difference here is a real defect.

Also confirm recovery replayed rather than starting empty:

```bash
docker compose -p mcxtest logs exchange | grep -o '"decisionsReplayed":[0-9]*' | tail -1
# Expect a non-zero count after the restart.
```

### Step 8 — diagnosing failures

Work through these in order; each is a failure actually anticipated in the
design.

**The exchange container exits immediately.** Read the JSON on stderr. If it
says *"this database holds a projection of a DIFFERENT write-ahead log"*, the
WAL volume and the database do not match — that check is deliberate and is
protecting you. Either use matching volumes or rebuild the read model:
```bash
docker compose -p mcxtest run --rm projector \
  node build/src/readmodel/main.js --wal /data/wal --rebuild
```

**`connection refused` from nginx to the exchange.** Confirm the exchange is
binding the container's interfaces: `docker compose logs exchange | head -1`
must show `"boundTo":"0.0.0.0"`. If it shows `127.0.0.1`, the `--host` argument
is not reaching it.

**HTTP 400 `"this server answers only on localhost"`.** The Host header
arriving at the exchange is not in its allowlist. Check that the nginx
location sets `proxy_set_header Host $host` and that `--allow-host exchange`
is present in the exchange's command.

**The projector exits with "no readable write-ahead log appeared".** It
started before the exchange created the log and waited `WAL_WAIT_MS`
(120 s) in vain. Check the exchange actually started; raise `WAL_WAIT_MS` only
if the exchange is genuinely slow rather than broken.

**The projector cannot write `/data`.** It should not need to — the mount is
read-only on purpose. If it genuinely needs to write, that is a real defect:
report it rather than removing `:ro`.

**Permission denied on `/data`.** The image creates `/data` owned by `node`
and runs as `node`. A named volume inherits that on first use, but a volume
created earlier by a different image may not. On the isolated test project,
recreate it: `docker compose -p mcxtest down -v && docker compose -p mcxtest up -d`.

**PostgreSQL healthcheck never passes.** `docker compose logs postgres`. On
some hosts initdb is slow; raise `start_period` before suspecting anything
else.

**The terminal loads but every API call fails.** The app calls same-origin
`/api` paths, so this is the proxy. `docker compose exec terminal nginx -t`,
then `docker compose logs terminal`.

### Step 9 — finish

If you changed anything:

```bash
git diff
npm run build && npx tsc --noEmit
npm test                       # requires PostgreSQL; see README
```

Update `docs/STAGE_I.md` — specifically the section headed **"Not verified"**,
which currently says the deployment was never executed. Replace it with what
you actually observed. Update the README's Docker section the same way.

Commit with no Claude attribution and author
`Soumya Ranjan Patra <128572816+Soumya2508@users.noreply.github.com>`:

```bash
git -c user.name="Soumya Ranjan Patra" \
    -c user.email="128572816+Soumya2508@users.noreply.github.com" \
    commit -m "Verify the Compose deployment locally"
```

Clean up the isolated test project:

```bash
docker compose -p mcxtest down -v
```

Leave the owner's default project alone unless they ask otherwise.

### Report back

Concise, with **real** command output:

1. Whether all four services built and started, with `docker compose ps`.
2. The exchange's and projector's first JSON lines.
3. Output of the networking, volume and PostgreSQL connectivity checks.
4. Confirmation that PostgreSQL has no published port and that 8080/8081 bind
   to 127.0.0.1 only.
5. The fresh-start result on isolated volumes.
6. The order, match, idempotent-retry, projected-query and cancellation
   outputs, with the trade price noted.
7. The restart comparison, showing balances identical.
8. Any defect you found, what caused it, and what you changed.
9. Anything you chose not to change, and why.
