"use strict";
/* seqrChat — шифрование на клиенте.
 *
 * В защищённом контексте (http://127.0.0.1, https://...) используется WebCrypto:
 * AES-GCM-256 и SHA-256. В обычном http:// по LAN-адресу браузер не даёт crypto.subtle,
 * поэтому там включается совместимая реализация AES-256-GCM и SHA-256 на чистом JS.
 * Формат результата одинаковый: iv(12 байт) || ciphertext || tag(16 байт).
 */
(function (global) {
  const cryptoObj = global.crypto;
  const subtle = cryptoObj && cryptoObj.subtle ? cryptoObj.subtle : null;

  // ---------- вспомогательное ----------
  function writeU32BE(buf, off, v) {
    buf[off] = (v >>> 24) & 0xff;
    buf[off + 1] = (v >>> 16) & 0xff;
    buf[off + 2] = (v >>> 8) & 0xff;
    buf[off + 3] = v & 0xff;
  }

  function writeU64BE(buf, off, v) {
    const hi = Math.floor(v / 0x100000000);
    writeU32BE(buf, off, hi >>> 0);
    writeU32BE(buf, off + 4, v >>> 0);
  }

  function bytesEqual(a, b) {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
  }

  function randomBytes(n) {
    const out = new Uint8Array(n);
    cryptoObj.getRandomValues(out);
    return out;
  }

  // ---------- SHA-256 (pure JS) ----------
  const SHA_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);

  function rotr(x, n) {
    return (x >>> n) | (x << (32 - n));
  }

  function sha256Pure(data) {
    const l = data.length;
    const paddedLen = ((l + 9 + 63) >> 6) << 6;
    const m = new Uint8Array(paddedLen);
    m.set(data);
    m[l] = 0x80;
    writeU64BE(m, paddedLen - 8, l * 8);

    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    const w = new Uint32Array(64);
    for (let off = 0; off < paddedLen; off += 64) {
      for (let i = 0; i < 16; i++) {
        const j = off + i * 4;
        w[i] = ((m[j] << 24) | (m[j + 1] << 16) | (m[j + 2] << 8) | m[j + 3]) >>> 0;
      }
      for (let i = 16; i < 64; i++) {
        const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (let i = 0; i < 64; i++) {
        const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + SHA_K[i] + w[i]) >>> 0;
        const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }
    const out = new Uint8Array(32);
    writeU32BE(out, 0, h0); writeU32BE(out, 4, h1); writeU32BE(out, 8, h2); writeU32BE(out, 12, h3);
    writeU32BE(out, 16, h4); writeU32BE(out, 20, h5); writeU32BE(out, 24, h6); writeU32BE(out, 28, h7);
    return out;
  }

  // ---------- AES-256 (pure JS) ----------
  const SBOX = new Uint8Array(256);
  (function buildSbox() {
    function mul(a, b) {
      let r = 0;
      for (let i = 0; i < 8; i++) {
        if (b & 1) r ^= a;
        const hi = a & 0x80;
        a = (a << 1) & 0xff;
        if (hi) a ^= 0x1b;
        b >>= 1;
      }
      return r;
    }
    function inv(a) {
      if (a === 0) return 0;
      let r = 1, base = a, e = 254;
      while (e) {
        if (e & 1) r = mul(r, base);
        base = mul(base, base);
        e >>= 1;
      }
      return r;
    }
    function rotl8(x, n) {
      return ((x << n) | (x >>> (8 - n))) & 0xff;
    }
    for (let i = 0; i < 256; i++) {
      const t = inv(i);
      SBOX[i] = (t ^ rotl8(t, 1) ^ rotl8(t, 2) ^ rotl8(t, 3) ^ rotl8(t, 4) ^ 0x63) & 0xff;
    }
  })();

  function xtime(x) {
    return ((x << 1) ^ (x & 0x80 ? 0x1b : 0)) & 0xff;
  }

  function expandKey256(key) {
    if (key.length !== 32) throw new Error("bad key size");
    const w = new Uint32Array(60);
    for (let i = 0; i < 8; i++) {
      w[i] = ((key[4 * i] << 24) | (key[4 * i + 1] << 16) | (key[4 * i + 2] << 8) | key[4 * i + 3]) >>> 0;
    }
    const RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40];
    for (let i = 8; i < 60; i++) {
      let t = w[i - 1];
      if (i % 8 === 0) {
        t = ((t << 8) | (t >>> 24)) >>> 0;
        t = ((SBOX[(t >>> 24) & 0xff] << 24) | (SBOX[(t >>> 16) & 0xff] << 16) |
             (SBOX[(t >>> 8) & 0xff] << 8) | SBOX[t & 0xff]) >>> 0;
        t = (t ^ (RCON[i / 8 - 1] << 24)) >>> 0;
      } else if (i % 8 === 4) {
        t = ((SBOX[(t >>> 24) & 0xff] << 24) | (SBOX[(t >>> 16) & 0xff] << 16) |
             (SBOX[(t >>> 8) & 0xff] << 8) | SBOX[t & 0xff]) >>> 0;
      }
      w[i] = (w[i - 8] ^ t) >>> 0;
    }
    return w;
  }

  function addRoundKey(s, w, round) {
    for (let c = 0; c < 4; c++) {
      const v = w[round * 4 + c];
      s[4 * c] ^= (v >>> 24) & 0xff;
      s[4 * c + 1] ^= (v >>> 16) & 0xff;
      s[4 * c + 2] ^= (v >>> 8) & 0xff;
      s[4 * c + 3] ^= v & 0xff;
    }
  }

  function aes256EncryptBlock(block, w) {
    const s = new Uint8Array(16);
    s.set(block);
    addRoundKey(s, w, 0);
    for (let round = 1; round <= 14; round++) {
      for (let i = 0; i < 16; i++) s[i] = SBOX[s[i]];
      // ShiftRows (column-major)
      let t = s[1]; s[1] = s[5]; s[5] = s[9]; s[9] = s[13]; s[13] = t;
      t = s[2]; s[2] = s[10]; s[10] = t; t = s[6]; s[6] = s[14]; s[14] = t;
      t = s[15]; s[15] = s[11]; s[11] = s[7]; s[7] = s[3]; s[3] = t;
      if (round < 14) {
        for (let c = 0; c < 4; c++) {
          const i = 4 * c;
          const a0 = s[i], a1 = s[i + 1], a2 = s[i + 2], a3 = s[i + 3];
          s[i] = xtime(a0) ^ (xtime(a1) ^ a1) ^ a2 ^ a3;
          s[i + 1] = a0 ^ xtime(a1) ^ (xtime(a2) ^ a2) ^ a3;
          s[i + 2] = a0 ^ a1 ^ xtime(a2) ^ (xtime(a3) ^ a3);
          s[i + 3] = (xtime(a0) ^ a0) ^ a1 ^ a2 ^ xtime(a3);
        }
      }
      addRoundKey(s, w, round);
    }
    return s;
  }

  // ---------- GCM (pure JS) ----------
  function ghashMul(x, h) {
    const z = new Uint32Array(4);
    const v = new Uint32Array(4);
    v.set(h);
    for (let i = 0; i < 128; i++) {
      const bit = (x[i >> 5] >>> (31 - (i & 31))) & 1;
      if (bit) {
        z[0] ^= v[0]; z[1] ^= v[1]; z[2] ^= v[2]; z[3] ^= v[3];
      }
      const lsb = v[3] & 1;
      v[3] = (v[3] >>> 1) | (v[2] << 31);
      v[2] = (v[2] >>> 1) | (v[1] << 31);
      v[1] = (v[1] >>> 1) | (v[0] << 31);
      v[0] = v[0] >>> 1;
      if (lsb) v[0] ^= 0xe1000000;
    }
    return z;
  }

  function ghashBlocks(h, data) {
    let y = new Uint32Array(4);
    for (let off = 0; off < data.length; off += 16) {
      y[0] = (y[0] ^ ((data[off] << 24) | (data[off + 1] << 16) | (data[off + 2] << 8) | data[off + 3])) >>> 0;
      y[1] = (y[1] ^ ((data[off + 4] << 24) | (data[off + 5] << 16) | (data[off + 6] << 8) | data[off + 7])) >>> 0;
      y[2] = (y[2] ^ ((data[off + 8] << 24) | (data[off + 9] << 16) | (data[off + 10] << 8) | data[off + 11])) >>> 0;
      y[3] = (y[3] ^ ((data[off + 12] << 24) | (data[off + 13] << 16) | (data[off + 14] << 8) | data[off + 15])) >>> 0;
      y = ghashMul(y, h);
    }
    return y;
  }

  function wordsFromBlock(block) {
    return new Uint32Array([
      ((block[0] << 24) | (block[1] << 16) | (block[2] << 8) | block[3]) >>> 0,
      ((block[4] << 24) | (block[5] << 16) | (block[6] << 8) | block[7]) >>> 0,
      ((block[8] << 24) | (block[9] << 16) | (block[10] << 8) | block[11]) >>> 0,
      ((block[12] << 24) | (block[13] << 16) | (block[14] << 8) | block[15]) >>> 0,
    ]);
  }

  function gcmTag(w, h, iv, c) {
    const padded = (c.length + 15) & ~15;
    const data = new Uint8Array(padded + 16);
    data.set(c);
    writeU64BE(data, padded, 0);
    writeU64BE(data, padded + 8, c.length * 8);
    const s = ghashBlocks(h, data);
    const j0 = new Uint8Array(16);
    j0.set(iv);
    writeU32BE(j0, 12, 1);
    const ej0 = aes256EncryptBlock(j0, w);
    const tag = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
      tag[i] = ej0[i] ^ ((s[i >> 2] >>> (24 - 8 * (i & 3))) & 0xff);
    }
    return tag;
  }

  function gcmCrypt(w, iv, input) {
    const out = new Uint8Array(input.length);
    const cb = new Uint8Array(16);
    let ctr = 2;
    for (let off = 0; off < input.length; off += 16) {
      cb.set(iv);
      writeU32BE(cb, 12, ctr);
      const ks = aes256EncryptBlock(cb, w);
      const n = Math.min(16, input.length - off);
      for (let i = 0; i < n; i++) out[off + i] = input[off + i] ^ ks[i];
      ctr = (ctr + 1) >>> 0;
    }
    return out;
  }

  function gcmEncryptPure(key, plaintext, ivOpt) {
    const iv = ivOpt ? (ivOpt instanceof Uint8Array ? ivOpt : new Uint8Array(ivOpt)) : randomBytes(12);
    if (iv.length !== 12) throw new Error("bad iv");
    const w = expandKey256(key);
    const h = wordsFromBlock(aes256EncryptBlock(new Uint8Array(16), w));
    const c = gcmCrypt(w, iv, plaintext);
    const tag = gcmTag(w, h, iv, c);
    const out = new Uint8Array(12 + c.length + 16);
    out.set(iv, 0);
    out.set(c, 12);
    out.set(tag, 12 + c.length);
    return out;
  }

  function gcmDecryptPure(key, packed) {
    if (packed.length < 12 + 16) throw new Error("bad payload");
    const iv = packed.subarray(0, 12);
    const c = packed.subarray(12, packed.length - 16);
    const tag = packed.subarray(packed.length - 16);
    const w = expandKey256(key);
    const h = wordsFromBlock(aes256EncryptBlock(new Uint8Array(16), w));
    const expected = gcmTag(w, h, iv, c);
    if (!bytesEqual(expected, tag)) throw new Error("authentication failed");
    return gcmCrypt(w, iv, c);
  }

  // ---------- WebCrypto ----------
  let cachedRaw = null;
  let cachedKey = null;

  async function getKey(raw) {
    if (cachedRaw && cachedRaw.length === raw.length && bytesEqual(cachedRaw, raw)) return cachedKey;
    const k = await subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    cachedRaw = raw.slice();
    cachedKey = k;
    return k;
  }

  async function encrypt(key, plaintext) {
    if (subtle) {
      const iv = randomBytes(12);
      const k = await getKey(key);
      const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv }, k, plaintext));
      const out = new Uint8Array(12 + ct.length);
      out.set(iv, 0);
      out.set(ct, 12);
      return out;
    }
    return gcmEncryptPure(key, plaintext);
  }

  async function decrypt(key, packed) {
    if (packed.length < 12 + 16) throw new Error("bad payload");
    if (subtle) {
      const iv = packed.subarray(0, 12);
      const ct = packed.subarray(12);
      const k = await getKey(key);
      return new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv }, k, ct));
    }
    return gcmDecryptPure(key, packed);
  }

  async function sha256(data) {
    if (subtle) return new Uint8Array(await subtle.digest("SHA-256", data));
    return sha256Pure(data);
  }

  global.SeqrCrypto = {
    hasSubtle: !!subtle,
    sha256,
    encrypt,
    decrypt,
    pure: Object.freeze({ sha256: sha256Pure, encrypt: gcmEncryptPure, decrypt: gcmDecryptPure }),
  };
})(window);
