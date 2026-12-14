'use strict';
// Zero-downtime check: two real server processes share one database, the way an old and a new version
// do during a Dokploy update. The new one must wait as a standby, take over the moment the old one is
// told to stop, and answer every request that reached it in between. Also covers a crash of the active one.
const assert = require('node:assert');
const { fork } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const worker = require('../public/miner-worker.js');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'satforge-handover-'));
const ADDRESS = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];

function start(port) {
  const child = fork(path.join(__dirname, '..', 'server.js'), [], {
    env: { ...process.env, NODE_ENV: 'production', PORT: String(port), DATA_DIR, ADMIN_KEY: 'handover-test-key-0000', MEMPOOL_API: 'http://127.0.0.1:9', NODE_NO_WARNINGS: '1' },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  child.port = port;
  child.exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  children.push(child);
  return child;
}
const url = (child, p) => `http://127.0.0.1:${child.port}${p}`;
async function health(child) {
  try {
    const r = await fetch(url(child, '/api/health'), { signal: AbortSignal.timeout(1000) });
    return r.ok ? (await r.json()).state : 'down';
  } catch {
    return 'down';
  }
}
async function until(child, state, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if ((await health(child)) === state) return Date.now() - t0;
    await sleep(40);
  }
  throw new Error(`server on :${child.port} did not become ${state} within ${ms} ms`);
}
const job = (child) => fetch(url(child, '/api/job'), {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address: ADDRESS }),
});

const post = (child, p, body) => fetch(url(child, p), {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
/** Grinds one real share for a job, the way the browser does. */
function mine(j) {
  const prefix = worker.parsePrefix(j.prefix);
  for (let n = 0; ; n++) {
    worker.hash(prefix, 9, n);
    const h0 = worker.H[0] >>> 0;
    if (h0 < j.tHi || (h0 === j.tHi && (worker.H[1] >>> 0) < j.tLo)) return { address: ADDRESS, slot: j.slot, diff: j.diff, nonce: worker.hex8(9) + worker.hex8(n) };
  }
}

(async () => {
  // 1. the first server becomes active by itself
  const a = start(3311);
  await until(a, 'active', 8000);
  const first = (await (await job(a)).json()).job;
  const accepted = await post(a, '/api/share', mine(first));
  assert.strictEqual(accepted.status, 200);
  const next = (await accepted.json()).job || first;
  const late = mine(next); // a share the miner is still working on when the update happens
  await sleep(2300);       // one lease renewal, which records the hashrate
  const before = await (await fetch(url(a, '/api/stats'))).json();
  assert.ok(before.netHashrate > 0 && before.activeMiners === 1);
  console.log('ok  first server is active, hands out jobs and credits a share');

  // 2. a second server on the same database waits, and still reports healthy
  const b = start(3312);
  await until(b, 'standby', 8000);
  assert.strictEqual(await health(a), 'active');
  assert.strictEqual((await fetch(url(b, '/')).then((r) => r.status)), 200, 'a standby still serves the page');
  console.log('ok  second server is a healthy standby while the first keeps working');

  // 3. requests that reach the standby wait instead of failing
  let settled = false;
  const waiting = [job(b), fetch(url(b, '/api/stats'))].map((p) => p.then((r) => {
    settled = true;
    return r.status;
  }));
  await sleep(600);
  assert.strictEqual(settled, false, 'requests to a standby must wait for the hand-over');

  // 4. keep traffic on both while the first one is told to stop
  const results = { a: {}, b: {} };
  let running = true;
  const hammer = async (child, key) => {
    while (running) {
      const s = await job(child).then((r) => r.status, () => 'refused');
      results[key][s] = (results[key][s] || 0) + 1;
      await sleep(25);
    }
  };
  const load = [hammer(a, 'a'), hammer(b, 'b')];
  await sleep(300);
  const t0 = Date.now();
  a.send('shutdown');
  const took = await until(b, 'active', 5000);
  assert.deepStrictEqual(await Promise.all(waiting), [200, 200], 'the waiting requests are answered by the new server');
  assert.strictEqual(await a.exited, 0, 'the old server exits cleanly');
  const stopTook = Date.now() - t0;
  await sleep(400);
  running = false;
  await Promise.all(load);
  assert.deepStrictEqual(Object.keys(results.b), ['200'], `the new server never failed a request: ${JSON.stringify(results.b)}`);
  const badA = Object.keys(results.a).filter((s) => s !== '200' && s !== '503' && s !== 'refused');
  assert.deepStrictEqual(badA, [], `the old server only answered, asked to retry, or was gone: ${JSON.stringify(results.a)}`);
  assert.ok(took < 3000, `hand-over took ${took} ms`);
  console.log(`ok  hand-over: new server active ${took} ms after the stop signal, old one gone after ${stopTook} ms`);
  const stale = await post(b, '/api/share', late);
  assert.deepStrictEqual([stale.status, (await stale.json()).error], [400, 'low_difficulty'], 'a share for the old server\'s job is turned down once; the page then asks for a new job');
  const after = await (await fetch(url(b, '/api/stats'))).json();
  assert.ok(after.netHashrate > 0 && after.activeMiners === 1, 'the hashrate figure carries over instead of dropping to zero');
  assert.strictEqual(after.totalMiners, 1, 'the new server sees the same database');
  console.log(`    new server: ${JSON.stringify(results.b)}   old server: ${JSON.stringify(results.a)}`);

  // 5. if the active server dies without warning, a standby takes over once its lease runs out
  const c = start(3313);
  await until(c, 'standby', 8000);
  b.kill('SIGKILL');
  const crashTook = await until(c, 'active', 15000);
  assert.strictEqual((await job(c)).status, 200);
  console.log(`ok  crash: standby took over ${crashTook} ms after the active server was killed`);

  c.send('shutdown');
  assert.strictEqual(await c.exited, 0);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log('\nHand-over checks passed.');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  for (const child of children) child.kill('SIGKILL');
  process.exit(1);
});
