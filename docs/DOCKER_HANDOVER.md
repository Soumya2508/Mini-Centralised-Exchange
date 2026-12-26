# Handover — run and verify the Docker deployment locally

> **Completed on 2026-12-26.** The results are in `docs/STAGE_I.md` and the
> operating commands in `README.md`. The text below is kept as the original
> brief: its statements that nothing was ever built describe that earlier
> state. Two of its commands do not work as written. Run demonstrations with
> `sh deploy/demo.sh <name>`, and set `MCX_API_PORT` and `MCX_TERMINAL_PORT`
> when starting an isolated project beside the main one.

This file is a **prompt to hand to a Claude coding agent running in VS Code**
on the project owner's machine (Windows with WSL2), where Docker is available.

Everything in this repository has been verified except the containerised
deployment. The environment it was authored in refuses connections to image
registries:

```
failed to resolve reference "docker.io/library/postgres:16-alpine":
Forbidden (agent proxy: no rule or network setting allows this host)
```

No image was ever built and no container ever started. `docker compose config`
validates; three container-specific defects found by source inspection have
been corrected; and the same four-process topology was verified running
natively, including the projector against a genuinely read-only mount. The
images, volume mounts, service ordering and container networking remain
**untested**. That is the only outstanding item in the project.

Copy everything below the line into the local agent.

---

# Task: run and verify the Docker Compose deployment

You are working on a durable single-writer order-matching exchange. The
implementation is **frozen**. Your job is narrow: get the existing four-service
Compose deployment actually running and verified on this machine, and fix only
genuine deployment defects.

## Ground rules

1. **Inspect before changing.** Read `compose.yaml`, `Dockerfile`,
   `frontend/Dockerfile`, `deploy/nginx.conf`, `src/http/main.ts`,
   `src/http/server.ts` (the `listen` method and the Host guard) and
   `src/readmodel/main.ts` before editing anything. Each surprising choice has
   a comment next to it explaining why; read the comment before overriding it.
2. **No new features, infrastructure or abstractions.** No extra services, no
   replacing nginx, no message broker, no authentication, no orchestration
   layer. If something looks architecturally wrong, write it in your report
   instead of changing it.
3. **Never delete the owner's data.** Do **not** run `docker compose down -v`
   on the default project, and do not remove the `mcx_pgdata` or `mcx_waldata`
   volumes, without asking first and getting an explicit yes. For anything
   destructive use an isolated project name — `docker compose -p mcxtest …` —
   whose volumes are separate and which you may discard freely.
4. **Report what actually happened,** with real command output. If something
   fails and you cannot fix it within these rules, say so plainly.
5. **Do not describe the deployment as verified until containers have been
   built, started and tested.**

---

## A. Environment preparation

### A1. Inspect the local repository first

```bash
cd <repo>
git status --short            # anything uncommitted?
git stash list
git log --oneline -5
git remote -v
```

**If there are uncommitted changes, do not discard them.** Show them to the
owner and ask. If they want to keep them while syncing:

```bash
git stash push -u -m "local work before compose verification"
```

### A2. Synchronise with the verified commit

The commit to verify is **`2068545`** on `main` of
`github.com/Soumya2508/Mini-Centralised-Exchange`.

```bash
git fetch --all --tags
git log --oneline -1 origin/main
```

Then, **without overwriting local work**:

```bash
git switch -c deploy/verify-compose 2068545
```

If a stash was taken, reapply it on the branch and resolve anything that
conflicts with the owner present: `git stash pop`.

### A3. Verify Docker, WSL2 and dependencies

This is Windows with WSL2. Run these **inside the WSL2 distribution**, not in
PowerShell, and confirm the repository lives on the Linux filesystem
(`/home/...`) rather than under `/mnt/c/...` — a bind-mounted Windows path
makes container I/O dramatically slower and can break file permissions. This
deployment uses named volumes rather than bind mounts, so it is less exposed
than most, but the build context is still read from wherever the repo sits.

```bash
uname -a
wsl.exe -l -v 2>/dev/null || echo "run from WSL2"
pwd                                  # expect /home/..., not /mnt/c/...
docker --version                     # Engine 24+ recommended
docker compose version               # v2 — the `docker compose` subcommand
docker info 2>&1 | head -30          # daemon reachable? storage driver? cgroup v2?
docker context ls
nproc && free -m && df -h .          # ~2 cores, ~4 GB RAM, ~10 GB free
```

If `docker info` fails, Docker Desktop is not running or WSL integration is off
for this distribution: Docker Desktop → Settings → Resources → WSL Integration.
Report that rather than trying to install anything.

**Check line endings.** If the repository was cloned on Windows with
`core.autocrlf=true`, shell scripts and config files may carry CRLF, which
breaks inside Linux containers in ways that are hard to read:

```bash
git config core.autocrlf
file deploy/nginx.conf compose.yaml
grep -lU $'\r' compose.yaml deploy/nginx.conf Dockerfile frontend/Dockerfile 2>/dev/null \
  && echo "CRLF found — see below" || echo "line endings are LF"
```

If CRLF is present, fix it for the checkout rather than editing files by hand:
`git config core.autocrlf input && git rm --cached -r . && git reset --hard`.

### A4. Check for conflicts before starting anything

```bash
docker ps -a
docker volume ls
docker network ls
# The deployment publishes 8080 and 8081 on loopback.
ss -ltnp 2>/dev/null | grep -E ':8080|:8081' || echo "8080 and 8081 are free"
```

On Windows a port can also be held by a process outside WSL2. If either is
taken, report it and ask before changing the published ports — do not silently
move them.

---

## B. Containerization and deployment

### B1. What it is supposed to do

| service | role | published to the host |
|:--|:--|:--|
| `postgres` | the read model's database | **nothing** |
| `exchange` | the single writer and the REST API | `127.0.0.1:8080` |
| `projector` | independent CQRS projection worker | nothing |
| `terminal` | the built React app behind nginx | `127.0.0.1:8081` |

Deliberate, load-bearing properties — do not "fix" these:

- `postgres` publishes **no** host port; it is reachable only inside the
  Compose network.
- Published ports bind `127.0.0.1`. Nothing here is authenticated — demo
  identities are an HTTP header — so binding `0.0.0.0` would expose an
  unauthenticated exchange to the network.
- `exchange` runs with `--host 0.0.0.0` so it binds the *container's*
  interfaces. Binding `127.0.0.1` inside a container binds that container's own
  loopback, which neither nginx nor Docker's publishing can reach. The
  host-side binding above is what keeps it private.
- `exchange` runs with `--allow-host exchange`, because an nginx location
  without an explicit `proxy_set_header Host` sends the upstream name.
- `exchange` runs **without** `--admin`. Administrative funding is off; adding
  that flag lets any caller mint balances.
- `projector` mounts the WAL volume **read-only** (`waldata:/data:ro`). It only
  reads the log.
- `projector` takes no `--market`: it reads the market from the log's genesis
  record and waits for that record to appear.

### B2. Build and start

```bash
docker compose build 2>&1 | tail -40
docker compose up -d
docker compose ps
```

Wait for health, then read each log:

```bash
for i in $(seq 1 45); do
  docker compose ps --format '{{.Service}}\t{{.Status}}'
  docker compose ps --format '{{.Status}}' | grep -q starting || break
  sleep 2
done

docker compose logs postgres  | tail -20
docker compose logs exchange  | tail -30
docker compose logs projector | tail -30
docker compose logs terminal  | tail -20
```

The exchange's first line is JSON. Confirm `"boundTo":"0.0.0.0"`,
`"projectedEndpoints":true` and `"adminEndpointsEnabled":false`.

The projector's first line is JSON. Confirm `"ready":true`,
`"cursorInitialised":true` and `"maintenanceLeaseHeld":true`. That line is
emitted only after the lease is held and the cursor verified, so it means what
it says.

### B3. Networking, volumes, connectivity and permissions

```bash
# Reachable inside the network, by service name.
docker compose exec terminal wget -qO- http://exchange:8080/health; echo

# Through the proxy, which must forward a Host header the exchange allows.
curl -s http://127.0.0.1:8081/health; echo
curl -s http://127.0.0.1:8081/api/market; echo

# PostgreSQL reachable from the exchange...
docker compose exec exchange sh -c 'nc -z postgres 5432 && echo "exchange -> postgres OK"'
docker compose exec postgres psql -U mcx -d mcx -c '\dn'   # expect public + readmodel

# ...and NOT from the host.
docker compose port postgres 5432 || echo "no published port for postgres — correct"
curl -s --max-time 3 http://127.0.0.1:5432; echo "exit=$? (non-zero is correct)"

# The exchange runs as the unprivileged `node` user and must own /data.
docker compose exec exchange sh -c 'id && ls -la /data && ls -la /data/wal | head'
docker compose exec exchange sh -c 'touch /data/.probe && rm /data/.probe && echo "exchange can write /data"'

# The projector must NOT be able to write there.
docker compose exec projector sh -c 'touch /data/.probe 2>&1 || echo "projector cannot write /data — correct"'

# Published bindings are loopback-only.
docker compose ps --format '{{.Service}}\t{{.Ports}}'
ss -ltnp 2>/dev/null | grep -E ':8080|:8081'
# Expect 127.0.0.1:8080 and 127.0.0.1:8081 — never 0.0.0.0 or :::
```

### B4. A genuine cold start, on isolated volumes

Separate project name, so the owner's volumes are untouched.

```bash
docker compose -p mcxtest down -v          # safe: this project has no prior data
docker compose -p mcxtest up -d --build
sleep 30
docker compose -p mcxtest logs projector | head -5
docker compose -p mcxtest ps
docker compose -p mcxtest port terminal 80   # note the port; it may not be 8081
```

The projector must reach `"ready":true` with **no** `--market` and no metadata
prepared by hand.

---

## C. Functional verification

Use the isolated project for this. Set `BASE` to whatever
`docker compose -p mcxtest port terminal 80` printed.

```bash
BASE=http://127.0.0.1:8081
```

### C1. Demo accounts

```bash
curl -s $BASE/api/demo-users; echo
for u in alice bob carol dave; do
  printf '%-6s ' $u; curl -s -H "X-Demo-User: $u" $BASE/api/balances; echo
done
```

Expect alice funded in USDT, bob and dave in BTC, carol in both.

### C2. Placement, price-time priority and maker-price execution

```bash
# Two makers rest sells at DIFFERENT prices; bob's is cheaper and earlier.
curl -s -X POST $BASE/api/orders -H 'content-type: application/json' \
  -H 'X-Demo-User: bob' \
  -d '{"side":"sell","price":"68000.00","quantity":"0.05000000","idempotencyKey":"hv-m1"}'; echo
curl -s -X POST $BASE/api/orders -H 'content-type: application/json' \
  -H 'X-Demo-User: dave' \
  -d '{"side":"sell","price":"68100.00","quantity":"0.05000000","idempotencyKey":"hv-m2"}'; echo

# A taker crossing both. It must fill bob FIRST (better price) and execute at
# the MAKERS' prices — 68000 then 68100 — never at the taker's 68500.
curl -s -X POST $BASE/api/orders -H 'content-type: application/json' \
  -H 'X-Demo-User: alice' \
  -d '{"side":"buy","price":"68500.00","quantity":"0.07000000","idempotencyKey":"hv-t1"}'; echo
```

Check the returned `trades`: two of them, 0.05 at `68000.000000` and 0.02 at
`68100.000000`. **Partial fill**: dave's order should now show
`executedQuantity` 0.02 and `openQuantity` 0.03.

Verified natively on this commit, the response's `affectedOrders` reads:

```
order 1  executed 0.05000000  open 0.00000000  FILLED
order 2  executed 0.02000000  open 0.03000000  PARTIALLY_FILLED
```

### C3. Fund reservation, cancellation and balances

```bash
# A resting buy reserves quote funds: `locked` rises, `available` falls.
curl -s -H 'X-Demo-User: carol' $BASE/api/balances; echo
curl -s -X POST $BASE/api/orders -H 'content-type: application/json' \
  -H 'X-Demo-User: carol' \
  -d '{"side":"buy","price":"60000.00","quantity":"0.02000000","idempotencyKey":"hv-r1"}'; echo
curl -s -H 'X-Demo-User: carol' $BASE/api/balances; echo
# Expect locked to have risen by 1200.000000 USDT (60000 x 0.02).

# Cancelling releases it. The order id comes from a PROJECTED endpoint, which
# lags the writer by design — give the projector a moment, or this returns an
# empty list for an order that certainly exists. (That lag is the freshness
# contract the terminal exists to show, not a bug.)
sleep 3
curl -s -H 'X-Demo-User: carol' $BASE/api/orders/open; echo
OID=$(curl -s -H 'X-Demo-User: carol' $BASE/api/orders/open \
  | python3 -c 'import json,sys; o=json.load(sys.stdin).get("orders",[]); print(o[0]["orderId"] if o else "EMPTY")')
echo "cancelling order $OID"
# If this printed EMPTY, the projection has not caught up (or the exchange is
# running without a database): wait and query again before concluding anything.
curl -s -X POST $BASE/api/orders/$OID/cancel -H 'content-type: application/json' \
  -H 'X-Demo-User: carol' -d '{"idempotencyKey":"hv-c1"}'; echo
curl -s -H 'X-Demo-User: carol' $BASE/api/balances; echo
# Expect locked back to 0.000000 and available back to 500000.000000.
```

Verified natively on this commit: carol starts at `500000.000000` available /
`0.000000` locked, and the resting buy moves exactly `1200.000000` USDT
(60000 × 0.02) into locked — `498800.000000` / `1200.000000`.

### C4. CQRS projection and manual refresh

```bash
sleep 2
curl -s "$BASE/api/orderbook?levels=5"; echo
curl -s "$BASE/api/trades?limit=5"; echo
curl -s -H 'X-Demo-User: dave' $BASE/api/orders/open; echo
curl -s $BASE/api/status; echo
```

Projected responses carry `"consistency":"projected"` and an
`asOfDecisionSeq`. `/api/status` should show a `projection` block with
`"caughtUp":true`. These are served from PostgreSQL by the independent
projector — if they return `503 NO_READ_MODEL`, the exchange is not attached
to the database.

### C5. Persistent idempotency

```bash
curl -s -o /dev/null -w 'first:  %{http_code}\n' -X POST $BASE/api/orders \
  -H 'content-type: application/json' -H 'X-Demo-User: alice' \
  -d '{"side":"buy","price":"60000.00","quantity":"0.00100000","idempotencyKey":"hv-idem"}'
curl -s -o /dev/null -w 'retry:  %{http_code}\n' -X POST $BASE/api/orders \
  -H 'content-type: application/json' -H 'X-Demo-User: alice' \
  -d '{"side":"buy","price":"60000.00","quantity":"0.00100000","idempotencyKey":"hv-idem"}'
```

Expect **201 then 200**. The retry must return `"duplicate":true` with the
original `orderId`, and must not create a second order.

### C6. Restart recovery, without duplicate funding

```bash
curl -s -H 'X-Demo-User: alice' $BASE/api/balances > /tmp/before.json
docker compose -p mcxtest restart exchange projector
sleep 25
curl -s -H 'X-Demo-User: alice' $BASE/api/balances > /tmp/after.json
diff <(python3 -m json.tool /tmp/before.json) <(python3 -m json.tool /tmp/after.json) \
  && echo "IDENTICAL — demo funding was not applied twice"

# And recovery replayed rather than starting empty:
docker compose -p mcxtest logs exchange | grep -o '"decisionsReplayed":[0-9]*' | tail -1
```

Demo provisioning uses fixed idempotency keys
(`demo-funding:<userId>:<asset>`), so a restart must not re-credit. Also retry
`hv-idem` from C5 after the restart: it must still answer 200 with the original
order, which is the durable idempotency registry surviving a restart.

### C7. PostgreSQL outage isolation and catch-up

```bash
# Trading must continue with the database stopped.
docker compose -p mcxtest stop postgres
sleep 3
curl -s -o /dev/null -w 'order while db down: %{http_code}\n' -X POST $BASE/api/orders \
  -H 'content-type: application/json' -H 'X-Demo-User: alice' \
  -d '{"side":"buy","price":"59000.00","quantity":"0.00100000","idempotencyKey":"hv-out1"}'
# Expect 201 — the writer does not depend on PostgreSQL.

curl -s -H 'X-Demo-User: alice' $BASE/api/balances; echo    # authoritative: still works
curl -s -o /dev/null -w 'projected while db down: %{http_code}\n' "$BASE/api/trades?limit=5"
# Expect 503 — projected reads are unavailable, trading is not.

docker compose -p mcxtest start postgres
sleep 25
curl -s $BASE/api/status; echo
# Expect the projection block back with "caughtUp":true and the new decision included.
docker compose -p mcxtest logs projector | tail -20
```

The projector may fail-stop and restart during the outage; that is its designed
bounded-retry behaviour. What matters is that trading never stopped and the
projection caught up exactly afterwards.

### C8. The browser

Open the terminal (`http://127.0.0.1:8081` or the port from B4) and confirm:

- the market header, order book, trades and balances all render;
- panels are badged with where the data came from — **authoritative** for
  balances, **projected** with a decision number for the book and trades;
- placing an order from the form works and shows an acknowledgement naming a
  decision to refresh past;
- projected panels are marked **stale** after that order until **Refresh** is
  pressed, then clear — nothing polls, by design;
- the account selector changes identity, and a second browser tab can hold a
  *different* account at the same time (it is per-tab).

---

## D. Data protection and deployment boundaries

Re-confirm before finishing:

- No `docker compose down -v` was run against the default project, and no
  `mcx_pgdata` or `mcx_waldata` volume was removed, without explicit
  permission. Destructive checks used `-p mcxtest`.
- `postgres` still publishes no host port.
- 8080 and 8081 bind `127.0.0.1` only.
- `--admin` is absent, and `POST /api/admin/credit` returns 400:

```bash
curl -s -o /dev/null -w 'admin credit: %{http_code}\n' -X POST $BASE/api/admin/credit \
  -H 'content-type: application/json' -d '{"userId":1,"asset":"USDT","amount":"1.00"}'
```

- Nothing was changed to make the unauthenticated exchange reachable off the
  host.

---

## E. Diagnosing failures

In order; each is a failure the design anticipates.

**The exchange container exits immediately.** Read the JSON on stderr. If it
says *"this database holds a projection of a DIFFERENT write-ahead log"*, the
WAL volume and the database do not match and that check is protecting you —
serving it would present another history's orders and balances as this
exchange's. Either pair matching volumes or rebuild the read model:

```bash
docker compose -p mcxtest run --rm projector \
  node build/src/readmodel/main.js --wal /data/wal --rebuild
```

**`connection refused` from nginx to the exchange.** Confirm
`docker compose logs exchange | head -1` shows `"boundTo":"0.0.0.0"`. If it
shows `127.0.0.1`, the `--host` argument is not reaching the process.

**HTTP 400, "this server answers only on localhost".** The Host header reaching
the exchange is not in its allowlist. Check `proxy_set_header Host $host` in
the nginx location and `--allow-host exchange` in the exchange's command.

**The projector exits with "no readable write-ahead log appeared".** It started
before the exchange created the log and waited `WAL_WAIT_MS` (120 s) in vain.
Check the exchange actually started; raise `WAL_WAIT_MS` only if it is
genuinely slow rather than broken.

**The projector cannot write `/data`.** It should not need to — the mount is
read-only on purpose. If it genuinely needs to, that is a real defect: report
it rather than removing `:ro`.

**Permission denied on `/data`.** The image creates `/data` owned by `node` and
runs as `node`. A named volume inherits that on first use, but one created
earlier by a different image may not. On the isolated project, recreate it:
`docker compose -p mcxtest down -v && docker compose -p mcxtest up -d`.

**PostgreSQL healthcheck never passes.** `docker compose logs postgres`. On
some hosts initdb is slow; raise `start_period` before suspecting anything
else.

**The terminal loads but every API call fails.** The app calls same-origin
`/api` paths, so this is the proxy: `docker compose exec terminal nginx -t`,
then `docker compose logs terminal`.

**The build fails on `npm ci`.** Both Dockerfiles fall back to `npm install`.
If it fails in the frontend stage, check that `frontend/package-lock.json` is
committed and that the Node version in the image satisfies the engines field.

**Anything behaves strangely only on this machine.** Check A3's line-ending
test. CRLF in `deploy/nginx.conf` or a Dockerfile produces errors that look
unrelated to line endings.

---

## F. Everyday commands for the owner

Add these to the README's Docker section once verified. They exist as npm
aliases so the whole exchange is one command rather than four processes:

| task | command |
|:--|:--|
| start everything | `npm run up` (`docker compose up -d --build`) |
| stop, keeping data | `npm run down` (`docker compose down`) |
| restart, keeping state | `npm run restart` |
| service health | `npm run ps` |
| follow logs | `npm run logs` |
| logs for one service | `docker compose logs -f exchange` |
| the trading terminal | <http://127.0.0.1:8081> |
| the REST API | <http://127.0.0.1:8080> |

**Demonstrations.** Five of the six need no database and run in a throwaway
container against the built image:

```bash
docker compose run --rm --no-deps exchange npm run demo:matching
docker compose run --rm --no-deps exchange npm run demo:concurrency
docker compose run --rm --no-deps exchange npm run demo:double-spend
docker compose run --rm --no-deps exchange npm run demo:idempotency
docker compose run --rm --no-deps exchange npm run demo:crash
```

The sixth, `npm run demo:outage`, starts and stops a **real PostgreSQL server**
with `pg_ctl` and therefore needs a local PostgreSQL installation — it does not
run inside these containers. Run it natively, or use C7 above, which
demonstrates the same isolation and catch-up against the Compose database.

**Benchmarks.** These need a local PostgreSQL and a quiet machine, and are not
meant to run in containers alongside the application:

```bash
npm run bench:final              # Experiments 1 and 2
npm run bench:projection-final   # Experiment 3
npm run bench:http-final         # the application benchmark
```

See `docs/BENCHMARKS.md` Part 13 for what each establishes. Figures measured on
a different machine will differ; the ratios between rows measured in one
session are what the experiments establish.

---

## G. Finishing

If you changed anything:

```bash
git diff
npm run build && npx tsc --noEmit
npm test                        # needs PostgreSQL; see the README
```

Update the **"Not verified"** section near the end of `docs/STAGE_I.md` and the
Docker block in `README.md`, both of which currently say the deployment was
never executed. Replace them with what you actually observed — and if something
remains unverified, say which.

Commit with no Claude attribution:

```bash
git -c user.name="Soumya Ranjan Patra" \
    -c user.email="128572816+Soumya2508@users.noreply.github.com" \
    commit -m "Verify the Compose deployment locally"
```

Clean up the isolated project, leaving the owner's alone:

```bash
docker compose -p mcxtest down -v
```

## Report back

Concise, with **real** command output:

1. **Deployment status** — did all four services build and start?
   `docker compose ps`.
2. **Commands executed and what came back** — the exchange's and projector's
   first JSON lines; the networking, volume, permission and connectivity
   checks.
3. **Boundaries confirmed** — PostgreSQL unpublished; 8080/8081 on
   `127.0.0.1`; `/api/admin/credit` returning 400.
4. **Cold start** on isolated volumes.
5. **Functional verification** — C1 to C8, with the trade prices from C2 and
   the balance figures from C3 quoted, and the restart diff from C6.
6. **Defects corrected** — what was wrong, what caused it, what you changed.
7. **Final commit reference** and the application URL.
8. **Remaining limitations or genuine blockers**, including anything you chose
   not to change and why.
