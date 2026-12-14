# Deploy satforge.lol on Dokploy (zero-downtime updates)

The app is one Docker image (the [`Dockerfile`](../Dockerfile) at the repo root): a Node server that serves the site and the API and runs the wallet engine. Everything it remembers is one SQLite file on a volume.

| Dokploy piece | What it is | Holds |
|---|---|---|
| **Application** `satforge` | This repository, built from the `Dockerfile` and run as a Docker Swarm service. Traefik sends `satforge.lol` to it on port 3000. | The admin key and the payout key, at runtime only |
| **Volume** `satforge-data` | Mounted at `/app/data` | `satforge.db`: who mined what, every fee drop, every payout |

There is no separate database service to create.

## Why an Application and not Docker Compose

A Dokploy **Docker Compose** service stops the old container and only then starts the new one, so the site is down for the restart. A Dokploy **Application** runs as a Swarm service, which can start the new version first and stop the old one only after the new one is healthy. The settings in step 5 turn that on.

### What happens on an update

1. **Build.** Dokploy builds the new image while the old version keeps serving. If the build fails, nothing changes.
2. **Standby.** The new container starts and opens the same database. Only one server may run the forge at a time (a lease in the database, renewed every 2 seconds), so it waits as a **standby**. Its health check counts that as healthy.
3. **Hand-over.** Swarm tells the old container to stop. It finishes the wallet step in progress, releases the lease and lets open requests complete. The standby takes over within a quarter of a second. Requests that reached it in between wait a moment instead of failing.
4. **Miners keep mining.** A miner's current job belongs to the old server, so their next share is turned down once and the page fetches a new job by itself. They lose a few seconds of work and see no error. The site's hashrate figure carries over, so it doesn't drop to zero.
5. **Rollback.** If the new version doesn't become healthy within a minute, Swarm puts the previous one back.

Payouts are safe across the hand-over regardless. Every payout is written to the database before it is broadcast, and the new server retries anything in flight with the same transaction.

`npm test` runs this hand-over with two real server processes on one database, plus a crash of the active one.

## Set up

1. **Application.**
   - In your Dokploy project, choose **Create Service → Application** and name it `satforge`.
   - In **General**, set the provider to GitHub (`haiderlikesrust/satf`, branch `main`). A Git URL with a deploy key also works.
   - Set **Build Type** to **Dockerfile**, **Dockerfile Path** to `Dockerfile` and **Docker Context Path** to `.`.
2. **Environment.**
   - Paste [`deploy/dokploy.env.example`](../deploy/dokploy.env.example) into the **Environment** tab.
   - Fill in `ADMIN_KEY` with a long random value. Without it the admin panel stays locked.
   - Leave `PAYOUT_KEY` empty for the first deploy. Add it when you are ready for automatic payouts (see **Go live**).
   - Both are runtime variables. Never put them in **Build-time Arguments**.
3. **Volume. Do not skip this.**
   - In **Advanced → Volumes**, add a **Volume Mount** with volume name `satforge-data` and mount path `/app/data`.
   - Without it the database lives inside the container and every update wipes balances and payout history. The hand-over also needs it: the old and the new server meet in that one file.
4. **Domain.**
   - Point DNS for `satforge.lol` (an `A` record) at the server's IP.
   - In **Domains**, add `satforge.lol` with path `/`, container port **3000**, and HTTPS with Let's Encrypt.
   - For `www.satforge.lol`, add it the same way, then add a "www to non-www" redirect under **Advanced → Redirects**.
   - If the domain goes through Cloudflare's proxy (orange cloud), the app sees Cloudflare's addresses instead of visitors', and the "max addresses per IP" limit stops working as intended. Use DNS-only, or set Traefik to trust Cloudflare's forwarded headers.
5. **Zero-downtime settings.** In **Advanced → Cluster Settings**:
   - **Replicas:** leave it at `1`. A second replica would only wait in standby.
   - **Swarm Settings → Update Config:**
     ```json
     { "Parallelism": 1, "Delay": 0, "FailureAction": "rollback", "Monitor": 60000000000, "MaxFailureRatio": 0, "Order": "start-first" }
     ```
   - **Swarm Settings → Rollback Config:**
     ```json
     { "Parallelism": 1, "Delay": 0, "FailureAction": "pause", "Monitor": 60000000000, "MaxFailureRatio": 0, "Order": "start-first" }
     ```
   - **Health Check:** the same check that is built into the image. Paste it anyway, so an update never starts without one:
     ```json
     { "Test": ["CMD", "node", "-e", "fetch('http://127.0.0.1:3000/api/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"], "Interval": 5000000000, "Timeout": 3000000000, "StartPeriod": 20000000000, "Retries": 3 }
     ```
   - Durations in these fields are in nanoseconds (5000000000 = 5 s).
6. **Deploy.** Click **Deploy** and follow the build log. Then open `https://satforge.lol/api/health`. It should show `"ok": true` and `"state": "active"`.
7. **Admin.** Open `https://satforge.lol/admin`, sign in with `ADMIN_KEY`, and fill in **Settings**: the forge wallet address, ticker, coin contract and links.
8. **Optional:** turn on **Autodeploy** so every push to `main` deploys the same way.

## Check an update yourself

Leave this running while you click **Deploy**. It should print only `200`, with one slower response during the hand-over:

```bash
while true; do curl -s -o /dev/null -w '%{http_code} %{time_total}s\n' https://satforge.lol/api/stats; sleep 0.5; done
```

The new container's log shows `[coordinator] standby: waiting for the running server to hand over`, then `[coordinator] active`. The old one's shows `[coordinator] released`.

## Go live

1. Launch the coin on Etchy with creator fees routed to the forge wallet's Bitcoin address.
2. In `/admin` → **Settings**, save that address as the forge wallet, plus the ticker, contract address and coin link.
3. For automatic payouts, add the wallet's private key as `PAYOUT_KEY` in the **Environment** tab and redeploy. The admin panel shows **Armed** when the key controls the forge wallet, or the reason it does not.
4. Watch the first real payout with a small balance in the wallet before you leave it alone.

To stop automatic payouts at any time, untick **Send payouts automatically** in `/admin` → **Settings**. It takes effect at once and survives updates.

## Back up the database

`satforge.db` on the `satforge-data` volume is the record of who is owed what. Back it up on a schedule: with Dokploy's volume backups if your version has them, or by copying the file off the server. The app also needs `satforge.db-wal` next to it, so copy the whole folder.

## Rules that keep updates seamless

- **Database changes must be additive.** Add tables and columns; don't rename or drop them in the same release as the code that stops using them. After a rollback, the previous version runs against the new schema.
- **Keep one replica, on one server.** The volume is local to the machine, so this setup is for a single Dokploy server.
- **Changing an environment variable needs a redeploy.** It goes through the same hand-over. Settings changed in `/admin` apply immediately.
- **Never point another app at `satforge-data`.**

## Local check of the image

With Docker running:

```sh
docker build -t satforge .
docker run --rm -p 3000:3000 -v satforge-test:/app/data -e ADMIN_KEY=local-test-key-0000 satforge
```

Reference: [Dokploy zero downtime](https://docs.dokploy.com/docs/core/applications/zero-downtime), [Dokploy advanced settings](https://docs.dokploy.com/docs/core/applications/advanced).
