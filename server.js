'use strict';
/*
 * SATFORGE server
 * - Hands out proof-of-work jobs and verifies shares (double SHA-256, like a mining pool).
 * - Watches the forge wallet. Every confirmed fee drop is split at once between miners by recent work.
 * - With a payout key set, balances over the minimum are sent on-chain automatically and the txid is posted.
 *   Without a key, payouts are exported as a list and sent by hand from the admin panel.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { normalizeAddress } = require('./lib/btcaddr');
const wallet = require('./lib/wallet');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const DATA = process.env.DATA_DIR || path.join(ROOT, 'data');

// ---------------------------------------------------------------- env
function loadEnv() {
  const file = path.join(ROOT, '.env');
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
  // In production (the Docker image) secrets come from the host's environment and nothing is written to disk.
  if (process.env.NODE_ENV === 'production') return;
  if (!process.env.ADMIN_KEY) {
    const key = crypto.randomBytes(24).toString('hex');
    fs.appendFileSync(file, `${fs.existsSync(file) && fs.statSync(file).size ? '\n' : ''}ADMIN_KEY=${key}\n`);
    process.env.ADMIN_KEY = key;
    console.log('[satforge] Generated a new admin key and saved it in .env (ADMIN_KEY).');
  }
}
loadEnv();

const PORT = Number(process.env.PORT) || 3000;
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const MEMPOOL_API = (process.env.MEMPOOL_API || 'https://mempool.space/api').replace(/\/$/, '');
const adminKey = String(process.env.ADMIN_KEY || '');
const ADMIN_KEY_HASH = adminKey.length >= 16 ? crypto.createHash('sha256').update(adminKey).digest() : null;
if (!ADMIN_KEY_HASH) console.warn('[satforge] ADMIN_KEY is missing or shorter than 16 characters. The admin panel is locked until it is set.');

// The payout key never leaves this process and is never logged or sent to the browser.
const payoutKey = wallet.loadKey(process.env.PAYOUT_KEY);
if (process.env.PAYOUT_KEY && !payoutKey) console.warn('[satforge] PAYOUT_KEY is set but is not a valid WIF or hex private key. Auto-pay is off.');
delete process.env.PAYOUT_KEY;

// ---------------------------------------------------------------- db
fs.mkdirSync(DATA, { recursive: true });
const db = new DatabaseSync(path.join(DATA, 'satforge.db'));
db.exec(`
  PRAGMA busy_timeout = 5000;
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  CREATE TABLE IF NOT EXISTS miners(
    address      TEXT PRIMARY KEY,
    total_work   REAL    NOT NULL DEFAULT 0,
    score        REAL    NOT NULL DEFAULT 0,
    shares       INTEGER NOT NULL DEFAULT 0,
    balance_sats INTEGER NOT NULL DEFAULT 0,
    locked_sats  INTEGER NOT NULL DEFAULT 0,
    paid_sats    INTEGER NOT NULL DEFAULT 0,
    banned       INTEGER NOT NULL DEFAULT 0,
    created_at   INTEGER NOT NULL,
    last_seen    INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS deposits(
    outpoint  TEXT PRIMARY KEY,
    txid      TEXT    NOT NULL,
    vout      INTEGER NOT NULL,
    sats      INTEGER NOT NULL,
    status    TEXT    NOT NULL,            -- incoming | held | split | change | ignored | dropped
    confirmed INTEGER NOT NULL DEFAULT 0,
    present   INTEGER NOT NULL DEFAULT 1,  -- listed in the latest wallet snapshot
    missing   INTEGER NOT NULL DEFAULT 0,
    spent_by  INTEGER,                     -- batch that spent this coin
    miners    INTEGER,
    seen_at   INTEGER NOT NULL,
    split_at  INTEGER
  );
  CREATE INDEX IF NOT EXISTS deposits_txid ON deposits(txid);
  CREATE TABLE IF NOT EXISTS batches(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    status TEXT NOT NULL,                  -- pending | sending | paid | cancelled | failed
    total_sats INTEGER NOT NULL, count INTEGER NOT NULL,
    txid TEXT, created_at INTEGER NOT NULL, paid_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS batch_items(batch_id INTEGER NOT NULL, address TEXT NOT NULL, sats INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS items_batch ON batch_items(batch_id);
  CREATE INDEX IF NOT EXISTS items_addr ON batch_items(address);
  CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

// migrations for databases created by the first version
function columns(table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}
function addColumn(table, name, def) {
  if (!columns(table).includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
}
if (columns('miners').includes('round_work')) {
  if (columns('miners').includes('score')) db.exec('ALTER TABLE miners DROP COLUMN score');
  db.exec('DROP INDEX IF EXISTS miners_round');
  db.exec('ALTER TABLE miners RENAME COLUMN round_work TO score');
}
db.exec('CREATE INDEX IF NOT EXISTS miners_score ON miners(score DESC)');
addColumn('batches', 'kind', "TEXT NOT NULL DEFAULT 'manual'");
addColumn('batches', 'fee_sats', 'INTEGER NOT NULL DEFAULT 0');
addColumn('batches', 'raw', 'TEXT');
addColumn('batches', 'error', 'TEXT');
addColumn('batch_items', 'fee_sats', 'INTEGER NOT NULL DEFAULT 0');

const q = {
  credit: db.prepare(`INSERT INTO miners(address,total_work,score,shares,created_at,last_seen) VALUES(?,?,?,1,?,?)
    ON CONFLICT(address) DO UPDATE SET total_work=total_work+excluded.total_work,
      score=score+excluded.score, shares=shares+1, last_seen=excluded.last_seen`),
  miner: db.prepare('SELECT * FROM miners WHERE address=?'),
  totals: db.prepare(`SELECT COUNT(*) miners, COALESCE(SUM(CASE WHEN banned=0 THEN score END),0) score,
    COALESCE(SUM(balance_sats+locked_sats),0) owed, COALESCE(SUM(paid_sats),0) paid FROM miners`),
  top: db.prepare('SELECT address, score FROM miners WHERE banned=0 AND score>0 ORDER BY score DESC LIMIT 10'),
  dropTotals: db.prepare(`SELECT COALESCE(SUM(CASE WHEN status='split' THEN sats END),0) split,
    COALESCE(SUM(CASE WHEN status='incoming' THEN sats END),0) incoming, MAX(split_at) last FROM deposits`),
  drops: db.prepare("SELECT txid, sats, status, confirmed, miners, seen_at, split_at FROM deposits WHERE status IN ('incoming','split') ORDER BY seen_at DESC LIMIT 8"),
  paidBatches: db.prepare("SELECT id,total_sats,fee_sats,count,txid,paid_at FROM batches WHERE status='paid' ORDER BY paid_at DESC LIMIT 8"),
  minerPayouts: db.prepare(`SELECT b.id, b.status, b.txid, b.paid_at, b.created_at, i.sats, i.fee_sats FROM batch_items i
    JOIN batches b ON b.id=i.batch_id WHERE i.address=? AND b.status IN ('pending','sending','paid') ORDER BY b.id DESC LIMIT 20`),
  setGet: db.prepare('SELECT key,value FROM settings'),
  setPut: db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'),
  payoutTx: db.prepare('SELECT 1 FROM batches WHERE txid=? LIMIT 1'),
  pendingManual: db.prepare("SELECT COUNT(*) n FROM batches WHERE status='pending'"),
};

function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ---------------------------------------------------------------- settings
const DEFAULTS = {
  ticker: 'FORGE',
  poolAddress: '',          // the BTC address that receives the coin's creator fees
  coinCa: '',               // Solana contract address of the coin
  coinUrl: '',              // link to the coin (its Etchy / pump.fun page)
  xUrl: '',
  tgUrl: '',
  minPayoutSats: '1000',
  halfLifeMin: '60',        // work loses half its weight after this many minutes
  maxDropSats: '5000000',   // bigger deposits wait for a manual release in the admin panel
  autopay: '1',             // only has an effect when PAYOUT_KEY is set and matches the forge wallet
  payoutGapSec: '30',       // shortest pause between two automatic payout transactions
  maxFeeRate: '25',         // sat/vB; automatic payouts wait while the network is pricier than this
  pollSec: '10',            // how often the forge wallet is checked
  maxHashrate: '100000000', // credited hashrate cap per address, H/s
  maxAddrPerIp: '5',
};
const settings = { ...DEFAULTS };
let scoreEpoch = Date.now();
function loadSettings() {
  for (const row of q.setGet.all()) {
    if (row.key in DEFAULTS) settings[row.key] = row.value;
    if (row.key === 'scoreEpoch') scoreEpoch = Number(row.value) || scoreEpoch;
  }
}
loadSettings();
const numSetting = (k) => Number(settings[k]) || 0;

function cleanUrl(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

function updateSettings(input) {
  const next = {};
  if ('ticker' in input) {
    const t = String(input.ticker).replace(/^\$/, '').trim().toUpperCase();
    if (!/^[A-Z0-9]{1,12}$/.test(t)) throw new Error('Ticker must be 1-12 letters or digits.');
    next.ticker = t;
  }
  if ('poolAddress' in input) {
    const raw = String(input.poolAddress).trim();
    const a = raw ? normalizeAddress(raw) : '';
    if (a === null) throw new Error('Forge wallet is not a valid Bitcoin mainnet address.');
    next.poolAddress = a;
  }
  if ('coinCa' in input) {
    const ca = String(input.coinCa).trim();
    if (ca && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(ca)) throw new Error('Coin address does not look like a Solana address.');
    next.coinCa = ca;
  }
  for (const k of ['coinUrl', 'xUrl', 'tgUrl']) {
    if (k in input) {
      const u = cleanUrl(input[k]);
      if (u === null) throw new Error(`${k} must be a full http(s) link.`);
      next[k] = u;
    }
  }
  if ('autopay' in input) next.autopay = input.autopay === true || input.autopay === '1' || input.autopay === 'on' ? '1' : '0';
  const ints = {
    minPayoutSats: [600, 1e8], halfLifeMin: [5, 10080], maxDropSats: [1000, 21e14], payoutGapSec: [10, 86400],
    maxFeeRate: [1, 1000], pollSec: [5, 3600], maxHashrate: [1e5, 1e13], maxAddrPerIp: [1, 1000],
  };
  for (const [k, [lo, hi]] of Object.entries(ints)) {
    if (k in input) {
      const n = Math.floor(Number(input[k]));
      if (!Number.isFinite(n) || n < lo || n > hi) throw new Error(`${k} must be between ${lo} and ${hi}.`);
      next[k] = String(n);
    }
  }
  if ('halfLifeMin' in next && next.halfLifeMin !== settings.halfLifeMin) renormalize();
  tx(() => {
    for (const [k, v] of Object.entries(next)) q.setPut.run(k, v);
  });
  const addrChanged = 'poolAddress' in next && next.poolAddress !== settings.poolAddress;
  Object.assign(settings, next);
  statsCache.at = 0;
  if (addrChanged) {
    engine.lastPollAt = 0;
    engine.pollError = null;
    kick();
  }
}

// ---------------------------------------------------------------- network (public chain data only)
const net = {
  async json(pathname) {
    const r = await fetch(MEMPOOL_API + pathname, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) {
      const err = new Error(`wallet lookup failed (HTTP ${r.status})`);
      err.status = r.status;
      throw err;
    }
    return r.json();
  },
  utxos(address) {
    return net.json(`/address/${address}/utxo`);
  },
  async feeRate() {
    const j = await net.json('/v1/fees/recommended');
    return Math.max(1, Number(j.halfHourFee) || 0);
  },
  /** Resolves { ok:true } when the network took the transaction, { ok:false, definite, message } otherwise. */
  async broadcast(hex) {
    let r;
    try {
      r = await fetch(MEMPOOL_API + '/tx', { method: 'POST', body: hex, signal: AbortSignal.timeout(15000) });
    } catch (err) {
      return { ok: false, definite: false, message: err.message };
    }
    const text = (await r.text().catch(() => '')).slice(0, 300);
    if (r.ok) return { ok: true };
    if (/already (in|known)|txn-already/i.test(text)) return { ok: true };
    return { ok: false, definite: r.status === 400, message: text || `HTTP ${r.status}` };
  },
  async txSeen(txid) {
    try {
      const r = await fetch(`${MEMPOOL_API}/tx/${txid}/status`, { signal: AbortSignal.timeout(10000) });
      return r.ok;
    } catch {
      return false;
    }
  },
};

const price = { usd: null };
async function refreshPrice() {
  try {
    const j = await net.json('/v1/prices');
    if (Number.isFinite(j.USD)) price.usd = j.USD;
  } catch {
    /* price is decoration only */
  }
}

// ---------------------------------------------------------------- proof of work
const BOOT_SECRET = crypto.randomBytes(32); // jobs die on restart, so old shares cannot be replayed
const SLOT_MS = 5 * 60 * 1000;
const MIN_DIFF = 2 ** 14;
const START_DIFF = 2 ** 20;
const MAX_DIFF = 2 ** 44;
const TARGET_SHARE_MS = 4000;
const TWO64 = 1n << 64n;

function makeJob(address, slot, diff) {
  const prefix = crypto.createHmac('sha256', BOOT_SECRET).update(`${address}|${slot}|${diff}`).digest();
  const target = TWO64 / BigInt(diff);
  return { slot, diff, prefix: prefix.toString('hex'), tHi: Number(target >> 32n), tLo: Number(target & 0xffffffffn) };
}

function verifyShare(address, slot, diff, nonceHex) {
  const prefix = crypto.createHmac('sha256', BOOT_SECRET).update(`${address}|${slot}|${diff}`).digest();
  const header = Buffer.concat([prefix, Buffer.from(nonceHex, 'hex')]);
  const once = crypto.createHash('sha256').update(header).digest();
  const hash = crypto.createHash('sha256').update(once).digest();
  return hash.readBigUInt64BE(0) < TWO64 / BigInt(diff) ? hash : null;
}

// Recent work counts more than old work. Instead of shrinking every stored score all the time,
// new work is inflated; the ratios between miners come out the same.
const halfLifeMs = () => numSetting('halfLifeMin') * 60000;
const inflation = (now) => 2 ** ((now - scoreEpoch) / halfLifeMs());

function renormalize() {
  const now = Date.now();
  const f = 1 / inflation(now);
  tx(() => {
    db.prepare('UPDATE miners SET score = score * ? WHERE score > 0').run(Number.isFinite(f) ? f : 0);
    scoreEpoch = now;
    q.setPut.run('scoreEpoch', String(now));
  });
  statsCache.at = 0;
}

const live = new Map();     // address -> session state
const ipAddrs = new Map();  // ip -> Map(address -> last seen)
const seen = new Map();     // slot -> Set(address:diff:nonce)
const banned = new Set(db.prepare('SELECT address FROM miners WHERE banned=1').all().map((r) => r.address));

function liveState(address, now) {
  let st = live.get(address);
  if (!st || now - st.lastSeen > 120000) {
    st = {
      diff: st ? st.diff : START_DIFF,
      retargetAt: now, sharesSince: 0, lastShare: 0, lastSeen: now, started: now,
      win: [], tokens: 30, tokenAt: now, issuedAt: 0,
    };
    live.set(address, st);
  }
  st.lastSeen = now;
  return st;
}

function windowWork(st, now) {
  const cut = now - 60000;
  let i = 0;
  while (i < st.win.length && st.win[i][0] < cut) i++;
  if (i) st.win.splice(0, i);
  let sum = 0;
  for (const e of st.win) sum += e[1];
  return sum;
}

function hashrateOf(st, now) {
  if (!st.lastShare || now - st.lastShare > 90000) return 0;
  const span = Math.min(60000, Math.max(15000, now - st.started));
  return windowWork(st, now) / (span / 1000);
}

function ipAllowed(ip, address, now) {
  let m = ipAddrs.get(ip);
  if (!m) ipAddrs.set(ip, (m = new Map()));
  for (const [a, t] of m) if (now - t > 600000) m.delete(a);
  if (!m.has(address) && m.size >= numSetting('maxAddrPerIp')) return false;
  m.set(address, now);
  return true;
}

const clampDiff = (d) => Math.min(MAX_DIFF, Math.max(MIN_DIFF, Math.round(d)));

function issueJob(address, ip) {
  const now = Date.now();
  if (banned.has(address)) return [403, { error: 'banned', message: 'This address has been blocked from the forge.' }];
  if (!ipAllowed(ip, address, now)) {
    return [429, { error: 'too_many_addresses', message: 'Too many addresses are mining from this connection.' }];
  }
  const st = liveState(address, now);
  // A job went out a while ago and nothing came back: the device is slower than we guessed.
  if (st.issuedAt && st.sharesSince === 0 && now - Math.max(st.retargetAt, st.issuedAt) > 15000) {
    st.diff = clampDiff(st.diff / 2);
    st.retargetAt = now;
  }
  st.issuedAt = now;
  return [200, { address, job: makeJob(address, Math.floor(now / SLOT_MS), st.diff) }];
}

function submitShare(body, ip) {
  const address = normalizeAddress(body.address);
  if (!address) return [400, { error: 'bad_address' }];
  const slot = Number(body.slot);
  const diff = Number(body.diff);
  const nonce = String(body.nonce || '').toLowerCase();
  if (!Number.isSafeInteger(slot) || !Number.isSafeInteger(diff) || diff < MIN_DIFF || diff > MAX_DIFF || !/^[0-9a-f]{16}$/.test(nonce)) {
    return [400, { error: 'bad_share' }];
  }
  if (banned.has(address)) return [403, { error: 'banned' }];

  const now = Date.now();
  const cur = Math.floor(now / SLOT_MS);
  const st = liveState(address, now);
  if (slot !== cur && slot !== cur - 1) return [409, { error: 'stale', job: makeJob(address, cur, st.diff) }];

  // token bucket: bursts are fine, floods are not
  st.tokens = Math.min(30, st.tokens + ((now - st.tokenAt) / 1000) * 8);
  st.tokenAt = now;
  if (st.tokens < 1) return [429, { error: 'slow_down' }];
  st.tokens -= 1;

  let set = seen.get(slot);
  if (!set) seen.set(slot, (set = new Set()));
  const key = `${address}:${diff}:${nonce}`;
  if (set.has(key)) return [409, { error: 'duplicate' }];

  const hash = verifyShare(address, slot, diff, nonce);
  if (!hash) return [400, { error: 'low_difficulty' }];
  set.add(key);

  // credited work is capped per address so one machine cannot swallow every drop
  const capped = windowWork(st, now) + diff > numSetting('maxHashrate') * 60;
  const credited = capped ? 0 : diff;
  if (credited) {
    q.credit.run(address, credited, credited * inflation(now), now, now);
    st.win.push([now, credited]);
  }
  st.lastShare = now;
  st.sharesSince++;

  // vardiff: aim for one share every TARGET_SHARE_MS
  const elapsed = Math.max(1, now - st.retargetAt);
  let next = st.diff;
  if (st.sharesSince >= 3 && elapsed < 1500) {
    next = clampDiff(st.diff * 4);
  } else if (st.sharesSince >= 8 || elapsed >= 30000) {
    const factor = Math.min(4, Math.max(0.25, TARGET_SHARE_MS / (elapsed / st.sharesSince)));
    if (factor > 1.3 || factor < 0.75) next = clampDiff(st.diff * factor);
    st.retargetAt = now;
    st.sharesSince = 0;
  }
  const out = { ok: true, credited, capped, hash: hash.toString('hex') };
  if (next !== st.diff) {
    st.diff = next;
    st.retargetAt = now;
    st.sharesSince = 0;
    st.issuedAt = now;
    out.job = makeJob(address, cur, st.diff);
  } else if (slot !== cur) {
    st.issuedAt = now;
    out.job = makeJob(address, cur, st.diff);
  }
  return [200, out];
}

setInterval(() => {
  const now = Date.now();
  const cur = Math.floor(now / SLOT_MS);
  for (const s of seen.keys()) if (s < cur - 1) seen.delete(s);
  for (const [a, st] of live) if (now - st.lastSeen > 900000) live.delete(a);
  for (const [ip, m] of ipAddrs) {
    for (const [a, t] of m) if (now - t > 600000) m.delete(a);
    if (!m.size) ipAddrs.delete(ip);
  }
}, 60000).unref();
setInterval(() => coord.active && renormalize(), 5 * 60000).unref();

function liveTotals(now) {
  let hashrate = 0, miners = 0;
  for (const [addr, st] of live) {
    if (banned.has(addr)) continue;
    const h = hashrateOf(st, now);
    if (h > 0) {
      hashrate += h;
      miners++;
    }
  }
  return { hashrate, miners };
}

// ---------------------------------------------------------------- one active server at a time
// During an update two versions run side by side for a moment. Only the one holding the lease (a row in
// the database, renewed every 2 s) credits shares, splits fee drops and pays out. A new server waits as a
// standby; the old one releases the lease when it is told to stop and the standby takes over at once.
const INSTANCE = crypto.randomBytes(6).toString('hex');
const LEASE_MS = 8000, RENEW_MS = 2000, STANDBY_POLL_MS = 250;
const coord = {
  active: require.main !== module, // loaded as a library (tests): no coordination, always active
  draining: false,
  released: false,
  waiters: [],
  warm: null,                      // the previous server's hashrate, shown until ours has caught up
  timer: null,
};
const qLeader = db.prepare("SELECT value FROM settings WHERE key='leader'");
function readLeader() {
  try {
    return JSON.parse(qLeader.get().value);
  } catch {
    return null;
  }
}

function coordStep() {
  if (coord.released) return;
  const now = Date.now();
  let prev = null, won = false, lost = false;
  try {
    tx(() => {
      const cur = readLeader();
      if (coord.active) {
        if (cur && cur.id !== INSTANCE) {
          lost = true;
          return;
        }
        const t = liveTotals(now);
        const warm = coord.warm && coord.warm.until > now ? coord.warm : null;
        q.setPut.run('leader', JSON.stringify({
          id: INSTANCE, at: now,
          hashrate: Math.max(t.hashrate, warm ? warm.hashrate : 0), miners: Math.max(t.miners, warm ? warm.miners : 0),
        }));
      } else if (!cur || !cur.id || now - cur.at > LEASE_MS) {
        prev = cur;
        won = true;
        q.setPut.run('leader', JSON.stringify({ id: INSTANCE, at: now, hashrate: cur ? cur.hashrate || 0 : 0, miners: cur ? cur.miners || 0 : 0 }));
      }
    });
  } catch (err) {
    console.error('[coordinator] lease check failed:', err.message);
  }
  if (lost) {
    // Should not happen (it means this process stalled for longer than the lease). Step aside and re-queue.
    coord.active = false;
    clearTimeout(timer);
    console.warn('[coordinator] lost the lease to another server; standing by');
  }
  if (won) activate(prev);
}

function activate(prev) {
  const now = Date.now();
  loadSettings();
  banned.clear();
  for (const r of db.prepare('SELECT address FROM miners WHERE banned=1').all()) banned.add(r.address);
  if (prev && prev.hashrate > 0 && now - prev.at < 60000) coord.warm = { hashrate: prev.hashrate, miners: prev.miners || 0, until: now + 75000 };
  coord.active = true;
  statsCache.at = 0;
  renormalize();
  console.log('[coordinator] active');
  for (const resolve of coord.waiters.splice(0)) resolve(true);
  kick();
}

function coordLoop() {
  coordStep();
  if (coord.released) return;
  coord.timer = setTimeout(coordLoop, coord.active ? RENEW_MS : STANDBY_POLL_MS);
}

/** Resolves true once this server is the active one, false if that takes longer than `ms`. */
function whenActive(ms) {
  if (coord.active) return Promise.resolve(true);
  if (coord.released) return Promise.resolve(false);
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      const i = coord.waiters.indexOf(done);
      if (i >= 0) coord.waiters.splice(i, 1);
      resolve(false);
    }, ms);
    const done = (v) => {
      clearTimeout(t);
      resolve(v);
    };
    coord.waiters.push(done);
  });
}

// ---------------------------------------------------------------- fee drops
const engine = {
  lastPollAt: 0,
  pollError: null,
  lastAutoAt: 0,
  backoffUntil: 0,
  payoutNote: '',   // why automatic payouts are waiting, for the admin panel
  feeRate: null,
  feeRateAt: 0,
};

function autopayState() {
  if (!payoutKey) return { armed: false, reason: 'No payout key set. Payouts are manual.' };
  if (!settings.poolAddress) return { armed: false, reason: 'Set the forge wallet first.' };
  if (!payoutKey.inputFor(settings.poolAddress)) return { armed: false, reason: 'The payout key does not control the forge wallet address.' };
  if (settings.autopay !== '1') return { armed: false, reason: 'Auto-pay is switched off in Settings.' };
  return { armed: true, reason: '' };
}

/** Brings the deposits table in line with the wallet's current coins. */
function syncDeposits(utxos) {
  const now = Date.now();
  const maxDrop = numSetting('maxDropSats');
  tx(() => {
    db.exec('UPDATE deposits SET present=0 WHERE present=1');
    const get = db.prepare('SELECT status FROM deposits WHERE outpoint=?');
    const ins = db.prepare('INSERT INTO deposits(outpoint,txid,vout,sats,status,confirmed,present,seen_at) VALUES(?,?,?,?,?,?,1,?)');
    const upd = db.prepare('UPDATE deposits SET present=1, missing=0, confirmed=? WHERE outpoint=?');
    const revive = db.prepare("UPDATE deposits SET status='incoming' WHERE outpoint=?");
    for (const u of utxos) {
      if (!/^[0-9a-f]{64}$/.test(u.txid) || !Number.isSafeInteger(u.vout) || !Number.isSafeInteger(u.value) || u.value <= 0) continue;
      const outpoint = `${u.txid}:${u.vout}`;
      const confirmed = u.status && u.status.confirmed ? 1 : 0;
      const row = get.get(outpoint);
      if (!row) {
        const status = q.payoutTx.get(u.txid) ? 'change' : u.value > maxDrop ? 'held' : 'incoming';
        ins.run(outpoint, u.txid, u.vout, u.value, status, confirmed, now);
      } else {
        upd.run(confirmed, outpoint);
        if (row.status === 'dropped') revive.run(outpoint);
      }
    }
    // an unconfirmed deposit that vanishes was replaced or dropped by the network
    db.exec("UPDATE deposits SET missing=missing+1 WHERE present=0 AND status IN ('incoming','held')");
    db.exec("UPDATE deposits SET status='dropped' WHERE present=0 AND status IN ('incoming','held') AND missing>=6");
  });
}

/** Splits every confirmed, unsplit deposit between miners by their current score. */
function splitDeposits() {
  if (q.pendingManual.get().n > 0) return 0; // a hand-sent batch is in flight: its change must not look like income
  const deps = db.prepare("SELECT outpoint, sats FROM deposits WHERE status='incoming' AND confirmed=1 AND present=1 ORDER BY seen_at").all();
  let done = 0;
  for (const dep of deps) {
    const ok = tx(() => {
      const rows = db.prepare('SELECT address, score FROM miners WHERE score>0 AND banned=0').all();
      const total = rows.reduce((s, r) => s + r.score, 0);
      if (!rows.length || !(total > 0)) return false;
      const allocs = rows.map((r) => {
        const exact = (dep.sats * r.score) / total;
        const sats = Math.floor(exact);
        return { address: r.address, sats, rem: exact - sats };
      });
      let left = dep.sats - allocs.reduce((s, a) => s + a.sats, 0);
      allocs.sort((a, b) => b.rem - a.rem);
      for (let i = 0; left > 0; i = (i + 1) % allocs.length, left--) allocs[i].sats++;
      for (let i = 0; left < 0; i = (i + 1) % allocs.length) {
        if (allocs[i].sats > 0) {
          allocs[i].sats--;
          left++;
        }
      }
      const add = db.prepare('UPDATE miners SET balance_sats=balance_sats+? WHERE address=?');
      let paidTo = 0;
      for (const a of allocs) {
        if (a.sats > 0) {
          add.run(a.sats, a.address);
          paidTo++;
        }
      }
      db.prepare("UPDATE deposits SET status='split', split_at=?, miners=? WHERE outpoint=?").run(Date.now(), paidTo, dep.outpoint);
      return true;
    });
    if (!ok) break;
    done++;
  }
  if (done) statsCache.at = 0;
  return done;
}

function walletSats() {
  return db.prepare(`SELECT COALESCE(SUM(sats),0) s FROM deposits WHERE spent_by IS NULL AND status!='dropped'
    AND (present=1 OR (status='change' AND seen_at > ?))`).get(Date.now() - 15 * 60000).s;
}

function settleBatch(id) {
  tx(() => {
    const upd = db.prepare('UPDATE miners SET locked_sats=locked_sats-?, paid_sats=paid_sats+? WHERE address=?');
    for (const it of db.prepare('SELECT address,sats,fee_sats FROM batch_items WHERE batch_id=?').all(id)) upd.run(it.sats + it.fee_sats, it.sats, it.address);
    db.prepare("UPDATE batches SET status='paid', paid_at=?, raw=NULL, error=NULL WHERE id=?").run(Date.now(), id);
  });
  statsCache.at = 0;
}

function undoBatch(id, status, error) {
  tx(() => {
    const b = db.prepare('SELECT txid FROM batches WHERE id=?').get(id);
    const upd = db.prepare('UPDATE miners SET locked_sats=locked_sats-?, balance_sats=balance_sats+? WHERE address=?');
    for (const it of db.prepare('SELECT address,sats,fee_sats FROM batch_items WHERE batch_id=?').all(id)) upd.run(it.sats + it.fee_sats, it.sats + it.fee_sats, it.address);
    db.prepare('UPDATE deposits SET spent_by=NULL WHERE spent_by=?').run(id);
    if (b && b.txid) db.prepare("DELETE FROM deposits WHERE txid=? AND status='change' AND present=0").run(b.txid);
    db.prepare('UPDATE batches SET status=?, error=?, txid=NULL, raw=NULL WHERE id=?').run(status, error || null, id);
  });
  statsCache.at = 0;
}

/** A batch whose broadcast got no clear answer is retried until the network says yes or no. */
async function resolveSending() {
  const rows = db.prepare("SELECT id, txid, raw FROM batches WHERE status='sending'").all();
  for (const b of rows) {
    if (await net.txSeen(b.txid)) {
      settleBatch(b.id);
      continue;
    }
    const r = await net.broadcast(b.raw);
    if (r.ok) settleBatch(b.id);
    else if (r.definite) {
      undoBatch(b.id, 'failed', r.message);
      engine.backoffUntil = Date.now() + 5 * 60000;
      engine.payoutNote = `Last payout was rejected by the network: ${r.message}`;
    } else {
      engine.payoutNote = 'Waiting for the network to accept a payout.';
      return false;
    }
  }
  return true;
}

async function autoPay() {
  const state = autopayState();
  if (!state.armed) {
    engine.payoutNote = state.reason;
    return null;
  }
  const now = Date.now();
  if (q.pendingManual.get().n > 0) {
    engine.payoutNote = 'A manual batch is still open. Mark it paid or cancel it.';
    return null;
  }
  if (now < engine.backoffUntil || now - engine.lastAutoAt < numSetting('payoutGapSec') * 1000) return null;

  let recipients = db.prepare('SELECT address, balance_sats gross FROM miners WHERE balance_sats>=? AND banned=0 ORDER BY balance_sats DESC LIMIT 300')
    .all(numSetting('minPayoutSats'));
  if (!recipients.length) {
    engine.payoutNote = 'Armed. Nobody is over the minimum payout right now.';
    return null;
  }

  if (!engine.feeRate || now - engine.feeRateAt > 60000) {
    engine.feeRate = await net.feeRate();
    engine.feeRateAt = Date.now();
  }
  if (engine.feeRate > numSetting('maxFeeRate')) {
    engine.payoutNote = `Waiting: network fee is ${engine.feeRate} sat/vB, above your limit of ${settings.maxFeeRate}.`;
    return null;
  }

  // confirmed coins that were already split (or deliberately ignored), plus our own change
  const coins = db.prepare(`SELECT outpoint, txid, vout, sats FROM deposits WHERE spent_by IS NULL
    AND status IN ('split','change','ignored')
    AND ((present=1 AND (confirmed=1 OR status='change')) OR (status='change' AND present=0 AND seen_at > ?))`).all(now - 15 * 60000);

  let plan = null;
  for (let guard = 0; guard < 400 && recipients.length; guard++) {
    plan = wallet.planPayout(payoutKey, settings.poolAddress, coins, recipients, engine.feeRate);
    if (plan.ok) break;
    if (plan.reason === 'insufficient_funds') recipients = recipients.slice(0, -1);
    else if (plan.reason === 'below_dust_after_fee') recipients = recipients.filter((r) => !plan.drop.includes(r.address));
    else break;
  }
  if (!plan || !plan.ok || !recipients.length) {
    engine.payoutNote = plan && plan.reason === 'insufficient_funds'
      ? 'Waiting: the wallet has no confirmed coins to cover the balances yet.'
      : 'Waiting: balances are too small to send at the current network fee.';
    return null;
  }

  // Book it first, then broadcast: a crash in between can never pay anyone twice.
  const id = tx(() => {
    const net$ = plan.outputs.reduce((s, o) => s + o.net, 0);
    const b = db.prepare("INSERT INTO batches(status,kind,total_sats,fee_sats,count,txid,raw,created_at) VALUES('sending','auto',?,?,?,?,?,?)")
      .run(net$, plan.fee, plan.outputs.length, plan.txid, plan.hex, now);
    const batchId = Number(b.lastInsertRowid);
    const ins = db.prepare('INSERT INTO batch_items(batch_id,address,sats,fee_sats) VALUES(?,?,?,?)');
    const lock = db.prepare('UPDATE miners SET balance_sats=balance_sats-?, locked_sats=locked_sats+? WHERE address=? AND balance_sats>=?');
    for (const o of plan.outputs) {
      ins.run(batchId, o.address, o.net, o.fee);
      if (lock.run(o.gross, o.gross, o.address, o.gross).changes !== 1) throw new Error('balance changed during payout');
    }
    const spend = db.prepare('UPDATE deposits SET spent_by=? WHERE outpoint=? AND spent_by IS NULL');
    for (const u of plan.inputs) if (spend.run(batchId, u.outpoint).changes !== 1) throw new Error('coin already spent');
    if (plan.change) {
      db.prepare("INSERT INTO deposits(outpoint,txid,vout,sats,status,confirmed,present,seen_at) VALUES(?,?,?,?,'change',0,0,?)")
        .run(`${plan.txid}:${plan.change.vout}`, plan.txid, plan.change.vout, plan.change.sats, now);
    }
    return batchId;
  });
  engine.lastAutoAt = now;
  statsCache.at = 0;

  const r = await net.broadcast(plan.hex);
  if (r.ok) {
    settleBatch(id);
    engine.payoutNote = `Armed. Last payout: batch #${id}.`;
    console.log(`[satforge] payout #${id} sent: ${plan.outputs.length} miners, tx ${plan.txid}`);
  } else if (r.definite) {
    undoBatch(id, 'failed', r.message);
    engine.backoffUntil = Date.now() + 5 * 60000;
    engine.payoutNote = `Last payout was rejected by the network: ${r.message}`;
    console.warn(`[satforge] payout #${id} rejected: ${r.message}`);
  } else {
    engine.payoutNote = 'Waiting for the network to accept a payout.';
  }
  return id;
}

let ticking = false;
async function tick() {
  if (ticking || !coord.active || coord.draining) return;
  ticking = true;
  try {
    const addr = settings.poolAddress;
    if (!addr) return;
    const utxos = await net.utxos(addr);
    if (settings.poolAddress !== addr || !Array.isArray(utxos) || !coord.active || coord.draining) return;
    syncDeposits(utxos);
    splitDeposits();
    engine.lastPollAt = Date.now();
    engine.pollError = null;
    if (await resolveSending()) await autoPay();
  } catch (err) {
    engine.pollError = err.message;
    if (err.status === 429) engine.pollDelay = Math.min(120000, (engine.pollDelay || 10000) * 2);
  } finally {
    ticking = false;
  }
}

let timer = null;
function schedule() {
  clearTimeout(timer);
  if (!coord.active || coord.draining) return;
  const delay = Math.max(numSetting('pollSec') * 1000, engine.pollError ? engine.pollDelay || 0 : 0);
  timer = setTimeout(async () => {
    await tick();
    if (!engine.pollError) engine.pollDelay = 0;
    schedule();
  }, delay);
  timer.unref();
}
function kick() {
  tick().finally(schedule);
}

// ---------------------------------------------------------------- stats
const statsCache = { at: 0, data: null };
const maskAddr = (a) => `${a.slice(0, 7)}…${a.slice(-5)}`;

function publicStats() {
  const now = Date.now();
  if (statsCache.data && now - statsCache.at < 2000) return statsCache.data;
  const t = q.totals.get();
  const d = q.dropTotals.get();
  let { hashrate: netHashrate, miners: activeMiners } = liveTotals(now);
  if (coord.warm && coord.warm.until > now) {
    // just took over from the previous version: miners are still reconnecting, keep its figures as a floor
    netHashrate = Math.max(netHashrate, coord.warm.hashrate);
    activeMiners = Math.max(activeMiners, coord.warm.miners);
  }
  const data = {
    name: 'SATFORGE',
    ticker: settings.ticker,
    poolAddress: settings.poolAddress,
    coinCa: settings.coinCa,
    coinUrl: settings.coinUrl,
    xUrl: settings.xUrl,
    tgUrl: settings.tgUrl,
    minPayoutSats: numSetting('minPayoutSats'),
    halfLifeMin: numSetting('halfLifeMin'),
    autopay: autopayState().armed,
    usd: price.usd,
    netHashrate,
    activeMiners,
    totalMiners: t.miners,
    distributedSats: d.split,
    incomingSats: d.incoming,
    lastDropAt: d.last || null,
    paidSats: t.paid,
    owedSats: t.owed,
    totalScore: t.score,
    leaderboard: q.top.all().map((r) => {
      const st = live.get(r.address);
      return {
        address: maskAddr(r.address),
        pct: t.score > 0 ? (r.score / t.score) * 100 : 0,
        hashrate: st ? hashrateOf(st, now) : 0,
      };
    }),
    drops: q.drops.all().map((r) => ({
      txid: r.txid,
      sats: r.sats,
      state: r.status === 'split' ? 'split' : r.confirmed ? 'queued' : 'confirming',
      miners: r.miners || 0,
      at: r.split_at || r.seen_at,
    })),
    payouts: q.paidBatches.all(),
  };
  statsCache.at = now;
  statsCache.data = data;
  return data;
}

function minerStats(address) {
  const now = Date.now();
  const s = publicStats();
  const row = q.miner.get(address);
  const st = live.get(address);
  const isBanned = !!(row && row.banned);
  const share = row && !isBanned && s.totalScore > 0 ? Math.min(1, row.score / s.totalScore) : 0;
  return {
    address,
    banned: isBanned,
    hashrate: st ? hashrateOf(st, now) : 0,
    shares: row ? row.shares : 0,
    sharePct: share * 100,
    balanceSats: row ? row.balance_sats : 0,
    lockedSats: row ? row.locked_sats : 0,
    paidSats: row ? row.paid_sats : 0,
    payouts: q.minerPayouts.all(address),
  };
}

// ---------------------------------------------------------------- admin
function createBatch(input) {
  if (autopayState().armed) throw new Error('Auto-pay is armed, so payouts go out on their own. Switch it off in Settings to send by hand.');
  if (db.prepare("SELECT COUNT(*) n FROM batches WHERE status='sending'").get().n) throw new Error('An automatic payout is still being sent.');
  const min = Math.max(600, Math.floor(Number(input.minSats)) || numSetting('minPayoutSats'));
  const max = Math.min(2000, Math.max(1, Math.floor(Number(input.maxOutputs)) || 500));
  return tx(() => {
    const rows = db.prepare('SELECT address, balance_sats FROM miners WHERE balance_sats>=? AND banned=0 ORDER BY balance_sats DESC LIMIT ?').all(min, max);
    if (!rows.length) throw new Error(`No miner has reached the minimum payout of ${min} sats yet.`);
    const total = rows.reduce((s, r) => s + r.balance_sats, 0);
    const b = db.prepare("INSERT INTO batches(status,kind,total_sats,count,created_at) VALUES('pending','manual',?,?,?)").run(total, rows.length, Date.now());
    const id = Number(b.lastInsertRowid);
    const ins = db.prepare('INSERT INTO batch_items(batch_id,address,sats) VALUES(?,?,?)');
    const lock = db.prepare('UPDATE miners SET locked_sats=locked_sats+?, balance_sats=balance_sats-? WHERE address=?');
    for (const r of rows) {
      ins.run(id, r.address, r.balance_sats);
      lock.run(r.balance_sats, r.balance_sats, r.address);
    }
    statsCache.at = 0;
    return { id, total, count: rows.length };
  });
}

function pendingBatch(id) {
  const b = db.prepare('SELECT * FROM batches WHERE id=?').get(id);
  if (!b) throw new Error('Batch not found.');
  if (b.status !== 'pending') throw new Error(`Batch #${id} is ${b.status}, so this does not apply.`);
  return b;
}

function markBatchPaid(id, txidRaw) {
  const txid = String(txidRaw || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(txid)) throw new Error('Paste the 64-character Bitcoin transaction id.');
  pendingBatch(id);
  tx(() => {
    db.prepare('UPDATE batches SET txid=? WHERE id=?').run(txid, id);
    // change coming back from this transaction is the wallet's own money, not a new fee drop
    db.prepare("UPDATE deposits SET status='change' WHERE txid=? AND status IN ('incoming','held')").run(txid);
  });
  settleBatch(id);
  return { id, txid };
}

function cancelBatch(id) {
  pendingBatch(id);
  undoBatch(id, 'cancelled', null);
  return { id };
}

function setDeposit(outpointRaw, action) {
  const outpoint = String(outpointRaw || '');
  const row = db.prepare('SELECT status FROM deposits WHERE outpoint=?').get(outpoint);
  if (!row) throw new Error('Deposit not found.');
  if (action === 'release') {
    if (row.status !== 'held' && row.status !== 'ignored') throw new Error('Only held or ignored deposits can be released.');
    db.prepare("UPDATE deposits SET status='incoming' WHERE outpoint=?").run(outpoint);
  } else if (action === 'ignore') {
    if (row.status !== 'held' && row.status !== 'incoming') throw new Error('Only deposits that are not split yet can be ignored.');
    db.prepare("UPDATE deposits SET status='ignored' WHERE outpoint=?").run(outpoint);
  } else throw new Error('Unknown action.');
  statsCache.at = 0;
  if (action === 'release') splitDeposits();
  return { outpoint, action };
}

function setBanned(addressRaw, flag) {
  const address = normalizeAddress(addressRaw);
  if (!address) throw new Error('Not a valid Bitcoin address.');
  const r = db.prepare('UPDATE miners SET banned=? WHERE address=?').run(flag ? 1 : 0, address);
  if (!r.changes) throw new Error('That address has never mined here.');
  if (flag) banned.add(address);
  else banned.delete(address);
  statsCache.at = 0;
  return { address, banned: !!flag };
}

function adminOverview() {
  const now = Date.now();
  statsCache.at = 0;
  const s = publicStats();
  const miners = db.prepare(`SELECT address, score, shares, balance_sats, locked_sats, paid_sats, banned, last_seen
    FROM miners ORDER BY score DESC, balance_sats DESC LIMIT 500`).all();
  for (const m of miners) {
    const st = live.get(m.address);
    m.hashrate = st ? hashrateOf(st, now) : 0;
    m.pct = !m.banned && s.totalScore > 0 ? (m.score / s.totalScore) * 100 : 0;
    delete m.score;
  }
  const auto = autopayState();
  return {
    stats: s,
    settings: { ...settings },
    walletSats: settings.poolAddress && engine.lastPollAt ? walletSats() : null,
    walletCheckedAt: engine.lastPollAt || null,
    pollError: engine.pollError,
    autopay: { ...auto, hasKey: !!payoutKey, keyAddresses: payoutKey ? payoutKey.addresses : [], note: engine.payoutNote, feeRate: engine.feeRate },
    eligible: db.prepare('SELECT COUNT(*) n, COALESCE(SUM(balance_sats),0) sats FROM miners WHERE balance_sats>=? AND banned=0').get(numSetting('minPayoutSats')),
    miners,
    deposits: db.prepare("SELECT outpoint, txid, sats, status, confirmed, miners, seen_at, split_at FROM deposits WHERE status!='change' ORDER BY seen_at DESC LIMIT 40").all(),
    batches: db.prepare('SELECT id,status,kind,total_sats,fee_sats,count,txid,created_at,paid_at,error FROM batches ORDER BY id DESC LIMIT 40').all(),
  };
}

// ---------------------------------------------------------------- http
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8',
  '.webp': 'image/webp', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
};
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; worker-src 'self'; frame-ancestors 'none'",
};

function send(res, status, body, headers = {}) {
  const isJson = typeof body === 'object' && !Buffer.isBuffer(body);
  const payload = isJson ? JSON.stringify(body) : body;
  res.writeHead(status, {
    'Content-Type': isJson ? MIME['.json'] : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
    ...closing(),
    ...headers,
  });
  res.end(payload);
}
// While stopping, ask the proxy not to reuse this connection, so nothing is sent to a server that is leaving.
const closing = () => (coord.draining ? { Connection: 'close' } : {});

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 16384) {
        reject(new Error('too_large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(v && typeof v === 'object' ? v : {});
      } catch {
        reject(new Error('bad_json'));
      }
    });
    req.on('error', reject);
  });
}

function clientIp(req) {
  if (TRUST_PROXY) {
    const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (xf) return xf;
  }
  return req.socket.remoteAddress || 'unknown';
}

const adminFails = new Map(); // ip -> { n, until }
function adminAuthed(req, ip) {
  const now = Date.now();
  const f = adminFails.get(ip);
  if (f && f.until > now) return false;
  const given = crypto.createHash('sha256').update(String(req.headers['x-admin-key'] || '')).digest();
  if (ADMIN_KEY_HASH && crypto.timingSafeEqual(given, ADMIN_KEY_HASH)) {
    adminFails.delete(ip);
    return true;
  }
  const n = (f ? f.n : 0) + 1;
  adminFails.set(ip, { n, until: n >= 8 ? now + 15 * 60 * 1000 : 0 });
  return false;
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname === '/admin' ? '/admin.html' : pathname;
  let file;
  try {
    file = path.join(PUBLIC, path.normalize(decodeURIComponent(rel)));
  } catch {
    return send(res, 400, 'Bad request');
  }
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 403, 'Forbidden');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'Not found');
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'no-cache',
      ...SECURITY_HEADERS,
      ...closing(),
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

async function handleApi(req, res, pathname) {
  const ip = clientIp(req);
  const method = req.method;

  // Docker's health check. A standby counts as healthy: it is ready to take over.
  if (pathname === '/api/health') {
    return send(res, 200, { ok: true, state: coord.released ? 'stopping' : coord.active ? 'active' : 'standby', uptime: Math.round(process.uptime()) });
  }
  // Everything else needs the active server. During a hand-over a request waits here for a moment.
  if (!coord.active && !(await whenActive(12000))) {
    return send(res, 503, { error: 'handover', message: 'The forge is restarting. Try again in a moment.' }, { 'Retry-After': '1' });
  }

  if (pathname === '/api/stats' && method === 'GET') return send(res, 200, publicStats());

  if (method === 'POST' && (pathname === '/api/job' || pathname === '/api/share' || pathname === '/api/miner')) {
    const body = await readJson(req);
    if (pathname === '/api/share') {
      const [code, out] = submitShare(body, ip);
      return send(res, code, out);
    }
    const address = normalizeAddress(body.address);
    if (!address) return send(res, 400, { error: 'bad_address', message: 'That is not a valid Bitcoin address.' });
    if (pathname === '/api/job') {
      const [code, out] = issueJob(address, ip);
      return send(res, code, out);
    }
    return send(res, 200, minerStats(address));
  }

  if (pathname.startsWith('/api/admin/')) {
    if (!adminAuthed(req, ip)) return send(res, 401, { error: 'unauthorized', message: 'Wrong admin key.' });
    const body = method === 'POST' ? await readJson(req) : {};
    const route = pathname.slice('/api/admin/'.length);
    try {
      if (route === 'overview' && method === 'GET') return send(res, 200, adminOverview());
      if (route === 'check-wallet' && method === 'POST') {
        await tick();
        if (engine.pollError) throw new Error(engine.pollError);
        return send(res, 200, { ok: true });
      }
      if (route === 'settings' && method === 'POST') {
        updateSettings(body);
        return send(res, 200, { ok: true });
      }
      if (route === 'batch' && method === 'POST') return send(res, 200, createBatch(body));
      if (route === 'deposit' && method === 'POST') return send(res, 200, setDeposit(body.outpoint, body.action));
      if (route === 'ban' && method === 'POST') return send(res, 200, setBanned(body.address, !!body.banned));
      const m = /^batch\/(\d+)(?:\/(paid|cancel))?$/.exec(route);
      if (m) {
        const id = Number(m[1]);
        if (!m[2] && method === 'GET') {
          const batch = db.prepare('SELECT id,status,kind,total_sats,fee_sats,count,txid FROM batches WHERE id=?').get(id);
          if (!batch) return send(res, 404, { error: 'not_found', message: 'Batch not found.' });
          const items = db.prepare('SELECT address,sats,fee_sats FROM batch_items WHERE batch_id=? ORDER BY sats DESC').all(id);
          return send(res, 200, { batch, items });
        }
        if (m[2] === 'paid' && method === 'POST') return send(res, 200, markBatchPaid(id, body.txid));
        if (m[2] === 'cancel' && method === 'POST') return send(res, 200, cancelBatch(id));
      }
    } catch (err) {
      return send(res, 400, { error: 'rejected', message: err.message });
    }
  }
  return send(res, 404, { error: 'not_found' });
}

const server = http.createServer((req, res) => {
  let pathname;
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
  } catch {
    return send(res, 400, 'Bad request');
  }
  if (pathname.startsWith('/api/')) {
    handleApi(req, res, pathname).catch((err) => {
      if (res.headersSent) return res.end();
      const known = err.message === 'bad_json' || err.message === 'too_large';
      if (!known) console.error('[satforge] api error:', err);
      send(res, known ? 400 : 500, { error: known ? err.message : 'server_error' });
    });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
  serveStatic(req, res, pathname);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Stop without dropping anything: finish the wallet step in progress, hand the lease to the waiting
// server, let open requests complete, then exit. Docker gives a container 10 s by default; this takes 1-2.
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  setTimeout(() => process.exit(0), 9000).unref();
  coord.draining = true;
  clearTimeout(timer);
  clearTimeout(coord.timer);
  // The proxy parks keep-alive connections here and would reuse one after the hand-over (a 503). Close them
  // now: it reconnects, and the platform already routes new connections to the new server.
  server.closeIdleConnections();
  if (coord.active) {
    await sleep(500); // answers sent from now on carry "Connection: close"
    server.closeIdleConnections();
    for (let i = 0; ticking && i < 100; i++) await sleep(50);
    try {
      tx(() => {
        const cur = readLeader();
        if (cur && cur.id === INSTANCE) q.setPut.run('leader', JSON.stringify({ ...cur, id: null, at: Date.now() }));
      });
    } catch (err) {
      console.error('[coordinator] could not release the lease (it expires by itself):', err.message);
    }
    coord.active = false;
    console.log('[coordinator] released');
  }
  coord.released = true;
  for (const resolve of coord.waiters.splice(0)) resolve(false);
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeIdleConnections();
    setTimeout(resolve, 3000).unref();
  });
  try {
    db.close();
  } catch {
    /* already closed */
  }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('message', (m) => m === 'shutdown' && shutdown()); // same thing for a parent process (tests, Windows)

if (require.main === module) {
  server.listen(PORT, () => {
    const auto = autopayState();
    console.log(`[satforge] forge is lit:  http://localhost:${PORT}`);
    console.log(`[satforge] admin panel:   http://localhost:${PORT}/admin`);
    console.log(`[satforge] auto-pay:      ${auto.armed ? 'ARMED' : 'off. ' + auto.reason}`);
    refreshPrice();
    setInterval(refreshPrice, 300000).unref();
    coordLoop();
    if (!coord.active) console.log('[coordinator] standby: waiting for the running server to hand over');
  });
}

module.exports = {
  db, net, engine, settings, makeJob, verifyShare, issueJob, submitShare, renormalize, updateSettings,
  syncDeposits, splitDeposits, autoPay, resolveSending, tick, createBatch, markBatchPaid, cancelBatch, setDeposit,
  minerStats, publicStats, adminOverview, autopayState,
};
