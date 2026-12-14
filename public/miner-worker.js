/* SATFORGE mining worker: double SHA-256 over (32-byte job prefix + 8-byte nonce). */
'use strict';

const K = new Int32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const W = new Int32Array(64);
const H = new Int32Array(8);

// Compresses one block whose first 16 words are already in W. Result lands in H.
function compress() {
  for (let i = 16; i < 64; i++) {
    const x = W[i - 15], y = W[i - 2];
    W[i] = (W[i - 16] + ((x >>> 7 | x << 25) ^ (x >>> 18 | x << 14) ^ (x >>> 3)) +
      W[i - 7] + ((y >>> 17 | y << 15) ^ (y >>> 19 | y << 13) ^ (y >>> 10))) | 0;
  }
  let a = 0x6a09e667, b = 0xbb67ae85 | 0, c = 0x3c6ef372, d = 0xa54ff53a | 0;
  let e = 0x510e527f, f = 0x9b05688c | 0, g = 0x1f83d9ab, h = 0x5be0cd19;
  for (let i = 0; i < 64; i++) {
    const t1 = (h + ((e >>> 6 | e << 26) ^ (e >>> 11 | e << 21) ^ (e >>> 25 | e << 7)) +
      ((e & f) ^ (~e & g)) + K[i] + W[i]) | 0;
    const t2 = (((a >>> 2 | a << 30) ^ (a >>> 13 | a << 19) ^ (a >>> 22 | a << 10)) +
      ((a & b) ^ (a & c) ^ (b & c))) | 0;
    h = g; g = f; f = e; e = (d + t1) | 0;
    d = c; c = b; b = a; a = (t1 + t2) | 0;
  }
  H[0] = (0x6a09e667 + a) | 0; H[1] = (0xbb67ae85 + b) | 0;
  H[2] = (0x3c6ef372 + c) | 0; H[3] = (0xa54ff53a + d) | 0;
  H[4] = (0x510e527f + e) | 0; H[5] = (0x9b05688c + f) | 0;
  H[6] = (0x1f83d9ab + g) | 0; H[7] = (0x5be0cd19 + h) | 0;
}

// Double SHA-256 of prefix(8 words) + nonce(2 words). Leaves the final hash in H.
function hash(prefix, nHi, nLo) {
  W[0] = prefix[0]; W[1] = prefix[1]; W[2] = prefix[2]; W[3] = prefix[3];
  W[4] = prefix[4]; W[5] = prefix[5]; W[6] = prefix[6]; W[7] = prefix[7];
  W[8] = nHi; W[9] = nLo; W[10] = 0x80000000 | 0;
  W[11] = 0; W[12] = 0; W[13] = 0; W[14] = 0; W[15] = 320;
  compress();
  W[0] = H[0]; W[1] = H[1]; W[2] = H[2]; W[3] = H[3];
  W[4] = H[4]; W[5] = H[5]; W[6] = H[6]; W[7] = H[7];
  W[8] = 0x80000000 | 0;
  W[9] = 0; W[10] = 0; W[11] = 0; W[12] = 0; W[13] = 0; W[14] = 0; W[15] = 256;
  compress();
}

const hex8 = (n) => (n >>> 0).toString(16).padStart(8, '0');

function parsePrefix(hex) {
  const out = new Int32Array(8);
  for (let i = 0; i < 8; i++) out[i] = parseInt(hex.slice(i * 8, i * 8 + 8), 16) | 0;
  return out;
}

if (typeof module !== 'undefined' && module.exports) {
  // Node self-test hook
  module.exports = { hash, H, parsePrefix, hex8 };
} else {
  let job = null;
  let prefix = null;
  let running = false;
  let generation = 0;
  let nHi = 0, nLo = 0;
  let batch = 20000;

  const randomWord = () => crypto.getRandomValues(new Uint32Array(1))[0] | 0;

  function setJob(j) {
    job = j;
    prefix = parsePrefix(j.prefix);
    nHi = randomWord();
    nLo = 0;
  }

  async function loop(myGen) {
    while (running && myGen === generation) {
      const j = job, p = prefix;
      const tHi = j.tHi >>> 0, tLo = j.tLo >>> 0;
      const t0 = performance.now();
      let done = 0;
      for (; done < batch; done++) {
        hash(p, nHi, nLo);
        const h0 = H[0] >>> 0;
        if (h0 < tHi || (h0 === tHi && (H[1] >>> 0) < tLo)) {
          let hashHex = '';
          for (let i = 0; i < 8; i++) hashHex += hex8(H[i]);
          postMessage({ type: 'share', slot: j.slot, diff: j.diff, nonce: hex8(nHi) + hex8(nLo), hash: hashHex });
        }
        nLo = (nLo + 1) | 0;
        if (nLo === 0) nHi = randomWord();
      }
      const dt = performance.now() - t0;
      postMessage({ type: 'hashes', n: done });
      // keep each batch near 120 ms so new jobs and stop requests are picked up quickly
      if (dt > 0) batch = Math.max(2000, Math.min(2000000, Math.round(batch * (120 / dt))));
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  onmessage = (ev) => {
    const m = ev.data;
    if (m.type === 'job') {
      setJob(m.job);
      if (!running) {
        running = true;
        loop(++generation);
      }
    } else if (m.type === 'stop') {
      running = false;
      generation++;
    }
  };
}
