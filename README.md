# SATFORGE

**Burn CPU. Forge sats.** A browser mining site that pays out a coin's Bitcoin creator fees to the people who mine.

- The coin (`$FORGE` by default) launches on Etchy with **creator fees routed to a Bitcoin address**: the Forge wallet.
- Visitors paste a Bitcoin address and mine in the browser. The mining is real double SHA-256 proof-of-work, used to measure who did how much work.
- There are no rounds. The server checks the Forge wallet every 10 seconds. Each fee drop is split between miners by recent work as soon as it has one Bitcoin confirmation, and the payout transaction id is posted on the site.

## Run it

Needs Node 22.13 or newer.

```
npm install
npm start
```

- Site: http://localhost:3000
- Admin: http://localhost:3000/admin

On first start the server writes an `ADMIN_KEY` line into `.env`. That is the admin password. Keep `.env` private.

## Set it up (admin → Settings)

1. **Forge wallet**: the Bitcoin address you entered as the creator-fee recipient on Etchy.
2. **Ticker, coin contract, coin page link, X, Telegram**: shown on the site once filled in.
3. **Minimum payout**: balances below this keep building until they pass it (default 1,000 sats).

## How money moves

1. A fee drop lands in the Forge wallet. The site shows it at once as "Confirming", with a link to the transaction.
2. After one confirmation it is split between miners by their share of recent work. Work loses half its weight every hour (adjustable), so the people mining now get the most, and someone who just left still catches the next drops.
3. Balances over the minimum are paid out. Each miner's share of the Bitcoin network fee comes out of their payout, so the wallet always goes down by exactly what was owed.
4. The payout transaction id appears in the public "Payouts out" list and under each miner's rig.

Bitcoin itself settles about every ten minutes, so "instant" here means: seen within 10 seconds, split and paid as soon as the drop confirms.

### Automatic payouts

To have payouts send themselves, add the Forge wallet's private key to `.env` and restart:

```
PAYOUT_KEY=<WIF starting with K or L, or 64 hex characters>
```

- Works with native SegWit (`bc1q…`) and Taproot (`bc1p…`) single-key wallets.
- The server arms itself only if the key controls the Forge wallet address. The admin panel shows "Armed" or the reason it is not.
- Only confirmed coins and the wallet's own change are spent.
- Payouts wait while the network fee is above your limit (default 25 sat/vB).
- A payout is written to the database before it is broadcast, so a crash can never pay anyone twice. A broadcast with no clear answer is retried with the same transaction; a rejected one is rolled back.

**This is a hot wallet.** Anyone who gets into the server can spend what is in it. Use a wallet that holds only the coin's fees, and send the first real payout with a small balance to watch it work.

### Payouts by hand

Without `PAYOUT_KEY` (or with auto-pay switched off in Settings) drops are still split automatically, and you send the money yourself: **Build batch** in the admin panel, download the CSV (`CSV (BTC)` is Electrum's pay-to-many format), send it as one transaction from your wallet, then paste the txid.

## Safety valves

- **Hold deposits larger than** (default 0.05 BTC): an unusually large deposit is not split until you release it in the admin panel, in case you sent your own funds to the wallet by mistake. "Not a fee" leaves a deposit out for good.
- **Hashrate cap per address** (default 100 MH/s) and **max addresses per IP** (default 5) limit farming.
- **Block** any address from the Miners table. It stops earning from new drops.
- Shares are verified server-side and cannot be replayed or forged.

## Deploying

**Dokploy, with zero-downtime updates:** follow [docs/DOKPLOY.md](docs/DOKPLOY.md). The variables to fill in are in [deploy/dokploy.env.example](deploy/dokploy.env.example). The live site is `satforge.lol`.

Anywhere else that runs Node or Docker and keeps a disk (a VPS, Railway, Render, Fly):

- Put it behind HTTPS and set `TRUST_PROXY=1` so visitor IPs are read from the proxy.
- Point `DATA_DIR` at a persistent disk. The whole state is one SQLite file, `satforge.db`. Back it up: it is the record of who is owed what.
- Set `ADMIN_KEY` (16 characters or more) and, if you use it, `PAYOUT_KEY` in the host's secret settings, not in the repository. With `NODE_ENV=production` the server never writes a key to disk; without an `ADMIN_KEY` the admin panel stays locked.
- `GET /api/health` is the health check.

## Brand files

- `public/logo.svg`: the mark on a transparent background.
- `public/brand/satforge-icon.svg` and `satforge-icon-1024.png`: square icon on black, for the coin image and social profiles.
- `public/brand/etchy.png`: Etchy's logo, used in the "Built on Etchy" badge.

## Check it works

```
npm test
```

Runs hashing, address checks, shares, fee-drop splitting, a signed automatic payout, broadcast failures, held deposits and the by-hand path against a throwaway database and a fake Bitcoin network. Then it starts two real servers on one database and checks the zero-downtime hand-over between them. It never touches real funds.
