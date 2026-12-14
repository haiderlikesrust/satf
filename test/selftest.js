'use strict';
// End-to-end self-test against a throwaway database and a fake Bitcoin network.
// Covers: hashing, address checks, shares, fee-drop splitting, automatic payouts (signing included),
// broadcast failures, held deposits and the by-hand payout path. Nothing here touches real funds.
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'satforge-test-'));
process.env.ADMIN_KEY = 'selftest-admin-key-0000';
process.env.PAYOUT_KEY = '01'.repeat(32); // dummy key, holds nothing

const btc = require('@scure/btc-signer');
const { normalizeAddress } = require('../lib/btcaddr');
const wallet = require('../lib/wallet');
const worker = require('../public/miner-worker.js');
const srv = require('../server.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FORGE = wallet.loadKey('01'.repeat(32)).addresses[0];
const txid = (n) => crypto.createHash('sha256').update('tx' + n).digest('hex');
const utxo = (n, value, confirmed = true) => ({ txid: txid(n), vout: 0, value, status: { confirmed } });

// fake network
const chain = { utxos: [], sent: [], broadcast: { ok: true }, seen: false };
srv.net.utxos = async () => chain.utxos;
srv.net.feeRate = async () => 2;
srv.net.txSeen = async () => chain.seen;
srv.net.broadcast = async (hex) => {
  if (chain.broadcast.ok) chain.sent.push(hex);
  return chain.broadcast;
};
const tick = async () => {
  srv.engine.lastAutoAt = 0;
  srv.engine.backoffUntil = 0;
  await srv.tick();
};
const outputsOf = (hex) => {
  const t = btc.Transaction.fromRaw(Buffer.from(hex, 'hex'));
  const out = {};
  for (let i = 0; i < t.outputsLength; i++) {
    const o = t.getOutput(i);
    out[btc.Address().encode(btc.OutScript.decode(o.script))] = Number(o.amount);
  }
  return out;
};

(async () => {
  // 1. browser hash == node double SHA-256
  for (let i = 0; i < 200; i++) {
    const prefix = crypto.randomBytes(32);
    const nonce = crypto.randomBytes(8);
    worker.hash(worker.parsePrefix(prefix.toString('hex')), nonce.readInt32BE(0), nonce.readInt32BE(4));
    let got = '';
    for (let k = 0; k < 8; k++) got += worker.hex8(worker.H[k]);
    const once = crypto.createHash('sha256').update(Buffer.concat([prefix, nonce])).digest();
    assert.strictEqual(got, crypto.createHash('sha256').update(once).digest('hex'));
  }
  console.log('ok  worker hash matches node sha256d');

  // 2. address validation
  const good = [
    '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa',
    '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy',
    'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq',
    'BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4',
    'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr',
    'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0',
  ];
  const bad = [
    '', 'hello', '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNb',
    'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdx',
    'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx',
    'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqh2y7hd',
    'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kemeawh',
  ];
  for (const a of good) assert.ok(normalizeAddress(a), `should accept ${a}`);
  for (const a of bad) assert.strictEqual(normalizeAddress(a), null, `should reject ${a}`);
  console.log('ok  address validation');

  // 3. mine real shares for two addresses
  function mine(address, shares) {
    let credited = 0;
    const [code, out] = srv.issueJob(address, '10.0.0.' + (address.length % 200));
    assert.strictEqual(code, 200);
    let job = out.job;
    let prefix = worker.parsePrefix(job.prefix);
    for (let n = 0; shares > 0; n++) {
      worker.hash(prefix, 7, n);
      const h0 = worker.H[0] >>> 0;
      if (h0 < job.tHi || (h0 === job.tHi && (worker.H[1] >>> 0) < job.tLo)) {
        const nonce = worker.hex8(7) + worker.hex8(n);
        const [c, r] = srv.submitShare({ address, slot: job.slot, diff: job.diff, nonce }, '10.0.0.1');
        assert.strictEqual(c, 200, JSON.stringify(r));
        credited += r.credited;
        assert.strictEqual(srv.submitShare({ address, slot: job.slot, diff: job.diff, nonce }, '10.0.0.1')[0], 409, 'replay must be rejected');
        if (r.job) {
          job = r.job;
          prefix = worker.parsePrefix(job.prefix);
        }
        shares--;
      }
    }
    return credited;
  }
  const A = good[2], B = good[4];
  const workA = mine(A, 3);
  const workB = mine(B, 1);
  assert.strictEqual(srv.submitShare({ address: A, slot: Math.floor(Date.now() / 300000), diff: 2 ** 30, nonce: '0'.repeat(16) }, '10.0.0.1')[0], 400);
  const cutA = srv.minerStats(A).sharePct;
  assert.ok(Math.abs(cutA - (100 * workA) / (workA + workB)) < 0.5, `cut should follow work, got ${cutA}`);
  console.log(`ok  shares accepted, replays rejected, A holds ${cutA.toFixed(1)}% of recent work`);

  // 4. point the forge at the dummy wallet
  srv.updateSettings({ poolAddress: FORGE, minPayoutSats: '1000' });
  await sleep(50);
  assert.ok(srv.autopayState().armed, 'auto-pay should arm when the key controls the forge wallet');

  // 5. an unconfirmed fee drop is shown but not split
  chain.utxos = [utxo(1, 100000, false)];
  await tick();
  assert.strictEqual(srv.publicStats().drops[0].state, 'confirming');
  assert.strictEqual(srv.minerStats(A).balanceSats, 0);
  console.log('ok  unconfirmed drop is visible but not credited');

  // 6. once confirmed it is split by work and paid out in one signed transaction
  chain.utxos = [utxo(1, 100000, true)];
  await tick();
  assert.strictEqual(chain.sent.length, 1, 'one payout should have been broadcast');
  let outs = outputsOf(chain.sent[0]);
  const a1 = srv.minerStats(A), b1 = srv.minerStats(B);
  assert.strictEqual(outs[A], a1.paidSats);
  assert.strictEqual(outs[B], b1.paidSats);
  const fee1 = 100000 - a1.paidSats - b1.paidSats;
  assert.ok(fee1 > 0 && fee1 < 1000, `network fee should be small, got ${fee1}`);
  assert.ok(Math.abs(a1.paidSats / (a1.paidSats + b1.paidSats) - workA / (workA + workB)) < 0.01);
  assert.strictEqual(a1.balanceSats + a1.lockedSats + b1.balanceSats + b1.lockedSats, 0);
  assert.ok(a1.payouts[0].txid && a1.payouts[0].status === 'paid');
  assert.strictEqual(srv.publicStats().payouts.length, 1);
  console.log(`ok  drop split and auto-paid: A ${a1.paidSats} sats, B ${b1.paidSats} sats, network fee ${fee1} sats`);

  // 7. the same coin is never split or spent twice
  await tick();
  await tick();
  assert.strictEqual(chain.sent.length, 1);
  assert.strictEqual(srv.publicStats().distributedSats, 100000);
  console.log('ok  no double split, no double spend');

  // 8. a broadcast that gets no clear answer is retried, never repeated as a new payment
  chain.utxos = [utxo(2, 60000, true)];
  chain.broadcast = { ok: false, definite: false, message: 'timeout' };
  await tick();
  assert.strictEqual(srv.minerStats(A).lockedSats > 0, true, 'balance should be locked while sending');
  assert.strictEqual(srv.minerStats(A).payouts[0].status, 'sending');
  chain.broadcast = { ok: true };
  await tick();
  assert.strictEqual(chain.sent.length, 2);
  assert.strictEqual(srv.minerStats(A).lockedSats, 0);
  assert.strictEqual(srv.minerStats(A).payouts[0].status, 'paid');
  console.log('ok  unclear broadcast is retried with the same transaction');

  // 9. a rejected broadcast is rolled back completely
  chain.utxos = [utxo(3, 80000, true)];
  chain.broadcast = { ok: false, definite: true, message: 'bad-txns-inputs-missingorspent' };
  const paidBefore = srv.minerStats(A).paidSats;
  await srv.tick();
  const a3 = srv.minerStats(A);
  assert.strictEqual(a3.paidSats, paidBefore);
  assert.strictEqual(a3.lockedSats, 0);
  assert.ok(a3.balanceSats > 0, 'balance must be restored after a rejected payout');
  chain.broadcast = { ok: true };
  await tick();
  assert.strictEqual(srv.minerStats(A).balanceSats, 0);
  assert.strictEqual(chain.sent.length, 3);
  console.log('ok  rejected payout rolled back, then sent cleanly');

  // 10. an unusually large deposit waits for the admin
  chain.utxos = [utxo(4, 9000000, true)];
  await tick();
  assert.strictEqual(chain.sent.length, 3);
  const held = srv.adminOverview().deposits.find((d) => d.status === 'held');
  assert.ok(held, 'large deposit should be held');
  srv.setDeposit(held.outpoint, 'ignore');
  await tick();
  assert.strictEqual(chain.sent.length, 3, 'ignored deposit must not be paid out');
  console.log('ok  oversized deposit held, then left out on request');

  // 11. by-hand path: auto-pay off, batch, change from the hand-sent tx is not treated as a fee drop
  srv.updateSettings({ autopay: '0' });
  await sleep(50);
  chain.utxos = [utxo(4, 9000000, true), utxo(5, 50000, true)];
  await tick();
  assert.strictEqual(chain.sent.length, 3, 'nothing is sent automatically when auto-pay is off');
  const batch = srv.createBatch({});
  assert.strictEqual(batch.total, 50000);
  const manualTx = txid('manual');
  chain.utxos = [{ txid: manualTx, vout: 1, value: 8990000, status: { confirmed: true } }];
  await tick(); // change shows up before the admin marks the batch paid
  srv.markBatchPaid(batch.id, manualTx);
  await tick();
  assert.strictEqual(srv.publicStats().distributedSats, 100000 + 60000 + 80000 + 50000, 'change must not count as a new drop');
  assert.strictEqual(srv.publicStats().owedSats, 0);
  console.log('ok  by-hand batch works and its change is not re-split');

  srv.db.close();
  fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  console.log('\nAll checks passed.');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
