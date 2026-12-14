'use strict';
// Builds and signs payout transactions from the forge wallet (P2WPKH bc1q… or Taproot bc1p…).
// Uses @scure/btc-signer, an audited library, rather than hand-rolled signing.
const btc = require('@scure/btc-signer');
const { pubECDSA, pubSchnorr } = require('@scure/btc-signer/utils.js');

const DUST = 546;

/** Accepts a WIF private key (K…/L…) or 64 hex characters. Returns null when it is neither. */
function loadKey(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  let priv;
  try {
    priv = /^[0-9a-fA-F]{64}$/.test(s) ? Uint8Array.from(Buffer.from(s, 'hex')) : btc.WIF().decode(s);
  } catch {
    return null;
  }
  const wpkh = btc.p2wpkh(pubECDSA(priv));
  const tr = btc.p2tr(pubSchnorr(priv));
  return {
    priv,
    addresses: [wpkh.address, tr.address],
    // what an input from `address` needs in order to be signed
    inputFor(address) {
      if (address === wpkh.address) return (u) => ({ txid: u.txid, index: u.vout, witnessUtxo: { script: wpkh.script, amount: BigInt(u.sats) } });
      if (address === tr.address) {
        return (u) => ({ txid: u.txid, index: u.vout, witnessUtxo: { script: tr.script, amount: BigInt(u.sats) }, tapInternalKey: tr.tapInternalKey });
      }
      return null;
    },
  };
}

function build(key, fromAddress, inputs, outputs, changeSats) {
  const mk = key.inputFor(fromAddress);
  const tx = new btc.Transaction();
  for (const u of inputs) tx.addInput(mk(u));
  for (const o of outputs) tx.addOutputAddress(o.address, BigInt(o.sats));
  let changeVout = null;
  if (changeSats >= DUST) {
    changeVout = outputs.length;
    tx.addOutputAddress(fromAddress, BigInt(changeSats));
  }
  tx.sign(key.priv);
  tx.finalize();
  return { tx, changeVout };
}

/**
 * Plans one payout transaction.
 *   utxos:      [{ txid, vout, sats }]  spendable coins of the forge wallet
 *   recipients: [{ address, gross }]    what each miner is owed
 *   feeRate:    sat/vB
 * The network fee is shared equally between the recipients, so the wallet's books stay exact:
 * the wallet goes down by exactly the sum of what was owed.
 * Returns { ok:false, reason, drop? } or { ok:true, hex, txid, vsize, fee, inputs, outputs:[{address,gross,net,fee}], change }.
 */
function planPayout(key, fromAddress, utxos, recipients, feeRate) {
  if (!key || !key.inputFor(fromAddress)) return { ok: false, reason: 'key_mismatch' };
  if (!recipients.length) return { ok: false, reason: 'no_recipients' };
  const need = recipients.reduce((s, r) => s + r.gross, 0);

  const inputs = [];
  let have = 0;
  for (const u of [...utxos].sort((a, b) => b.sats - a.sats)) {
    if (have >= need) break;
    inputs.push(u);
    have += u.sats;
  }
  if (have < need) return { ok: false, reason: 'insufficient_funds', have, need };
  const change = have - need;

  // trial build to measure the real size, then price it
  const trial = build(key, fromAddress, inputs, recipients.map((r) => ({ address: r.address, sats: r.gross })), change);
  const fee = Math.ceil((trial.tx.vsize + 1) * feeRate);
  const base = Math.floor(fee / recipients.length);
  const extra = fee % recipients.length;
  const outputs = recipients.map((r, i) => {
    const share = base + (i < extra ? 1 : 0);
    return { address: r.address, gross: r.gross, fee: share, net: r.gross - share };
  });
  const tooSmall = outputs.filter((o) => o.net < DUST).map((o) => o.address);
  if (tooSmall.length) return { ok: false, reason: 'below_dust_after_fee', drop: tooSmall };

  const final = build(key, fromAddress, inputs, outputs.map((o) => ({ address: o.address, sats: o.net })), change);

  // read the signed transaction back and check every output before anything is sent
  const check = btc.Transaction.fromRaw(Buffer.from(final.tx.hex, 'hex'));
  const expected = outputs.length + (final.changeVout === null ? 0 : 1);
  if (check.outputsLength !== expected) throw new Error('payout check failed: output count');
  for (let i = 0; i < outputs.length; i++) {
    const out = check.getOutput(i);
    const addr = btc.Address().encode(btc.OutScript.decode(out.script));
    if (addr !== outputs[i].address || out.amount !== BigInt(outputs[i].net)) throw new Error('payout check failed: output ' + i);
  }
  const paidOut = outputs.reduce((s, o) => s + o.net, 0) + (final.changeVout === null ? 0 : change);
  if (have - paidOut < fee || have - paidOut > fee + DUST) throw new Error('payout check failed: fee');

  return {
    ok: true,
    hex: final.tx.hex,
    txid: final.tx.id,
    vsize: final.tx.vsize,
    fee: have - paidOut,
    inputs,
    outputs,
    change: final.changeVout === null ? null : { vout: final.changeVout, sats: change },
  };
}

module.exports = { loadKey, planPayout, DUST };
