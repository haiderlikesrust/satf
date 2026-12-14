'use strict';
// Bitcoin mainnet address validation: P2PKH (1...), P2SH (3...), bech32 (bc1q...), bech32m (bc1p...).
const crypto = require('node:crypto');

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const B32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest();
}

function base58Decode(str) {
  let n = 0n;
  for (const ch of str) {
    const i = B58.indexOf(ch);
    if (i < 0) return null;
    n = n * 58n + BigInt(i);
  }
  let hex = n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  let bytes = n === 0n ? Buffer.alloc(0) : Buffer.from(hex, 'hex');
  let zeros = 0;
  while (zeros < str.length && str[zeros] === '1') zeros++;
  return Buffer.concat([Buffer.alloc(zeros), bytes]);
}

function validBase58(addr) {
  const raw = base58Decode(addr);
  if (!raw || raw.length !== 25) return false;
  const body = raw.subarray(0, 21);
  const check = raw.subarray(21);
  if (!sha256(sha256(body)).subarray(0, 4).equals(check)) return false;
  return body[0] === 0x00 || body[0] === 0x05;
}

function polymod(values) {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i];
  }
  return chk >>> 0;
}

function convertBits(data, from, to) {
  let acc = 0, bits = 0;
  const out = [];
  const maxv = (1 << to) - 1;
  const maxAcc = (1 << (from + to - 1)) - 1;
  for (const v of data) {
    acc = ((acc << from) | v) & maxAcc;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >>> bits) & maxv);
    }
  }
  // strict: leftover padding must be zero and shorter than `from` bits
  if (bits >= from || ((acc << (to - bits)) & maxv)) return null;
  return out;
}

function validBech32(addr) {
  if (addr !== addr.toLowerCase() && addr !== addr.toUpperCase()) return false;
  const a = addr.toLowerCase();
  if (!a.startsWith('bc1') || a.length < 14 || a.length > 74) return false;
  const data = [];
  for (const ch of a.slice(3)) {
    const i = B32.indexOf(ch);
    if (i < 0) return false;
    data.push(i);
  }
  const hrp = [3, 3, 0, 2, 3]; // hrp-expand("bc")
  const pm = polymod(hrp.concat(data));
  const version = data[0];
  const prog = convertBits(data.slice(1, -6), 5, 8);
  if (!prog || prog.length < 2 || prog.length > 40) return false;
  if (version === 0) {
    return pm === 1 && (prog.length === 20 || prog.length === 32);
  }
  if (version >= 1 && version <= 16) {
    return pm === 0x2bc830a3;
  }
  return false;
}

/** Returns the normalised address, or null when it is not a valid mainnet address. */
function normalizeAddress(input) {
  if (typeof input !== 'string') return null;
  const addr = input.trim();
  if (addr.length < 14 || addr.length > 74) return null;
  if (/^bc1/i.test(addr)) return validBech32(addr) ? addr.toLowerCase() : null;
  if (/^[13]/.test(addr)) return validBase58(addr) ? addr : null;
  return null;
}

module.exports = { normalizeAddress };
