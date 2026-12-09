import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { encap, keySchedule, seal, open, generateKeyPair, AEAD_AES128, AEAD_AES256, publicKeyOf } from '../lib/hpke.mjs';
import { sealDrop, openDrop, kidOf, STEPS, SEAL_INFO, sealAad } from '../lib/seal.mjs';

const H = (s) => Buffer.from(s.replace(/\s+/g, ''), 'hex');
// RFC 9180 Appendix A.3.1: DHKEM(P-256, HKDF-SHA256), HKDF-SHA256, AES-128-GCM, base mode
const A3 = {
  info: H('4f6465206f6e2061204772656369616e2055726e'),
  skRm: H('f3ce7fdae57e1a310d87f1ebbde6f328be0a99cdbcadf4d6589cf29de4b8ffd2'),
  skEm: H('4995788ef4b9d6132b249ce59a77281493eb39af373d236a1fe415cb0c2d7beb'),
  pkRm: H('04fe8c19ce0905191ebc298a9245792531f26f0cece2460639e8bc39cb7f706a826a779b4cf969b8a0e539c7f62fb3d30ad6aa8f80e30f1d128aafd68a2ce72ea0'),
  enc: H('04a92719c6195d5085104f469a8b9814d5838ff72b60501e2c4466e5e67b325ac98536d7b61a1af4b78e5b7f951c0900be863c403ce65c9bfcb9382657222d18c4'),
  shared: H('c0d26aeab536609a572b07695d933b589dcf363ff9d93c93adea537aeabb8cb8'),
  ctx: H('00b88d4e6d91759e65e87c470e8b9141113e9ad5f0c8ceefc1e088c82e6980500798e486f9c9c09c9b5c753ac72d6005de254c607d1b534ed11d493ae1c1d9ac85'),
  secret: H('2eb7b6bf138f6b5aff857414a058a3f1750054a9ba1f72c2cf0684a6f20b10e1'),
  key: H('868c066ef58aae6dc589b6cfdd18f97e'),
  nonce: H('4e0bc5018beba4bf004cca59'),
  pt: H('4265617574792069732074727574682c20747275746820626561757479'),
  aad: H('436f756e742d30'),
  ct: H('5ad590bb8baa577f8619db35a36311226a896e7342a6d836d8b7bcd2f20b6c7f9076ac232e3ab2523f39513434'),
};

test('RFC 9180 A.3.1: public keys, enc, shared secret, key schedule and the first ciphertext', () => {
  assert.deepEqual(publicKeyOf(A3.skRm), A3.pkRm);
  const e = encap(A3.pkRm, A3.skEm);
  assert.deepEqual(e.enc, A3.enc);
  assert.deepEqual(e.shared, A3.shared);
  const ks = keySchedule(AEAD_AES128, e.shared, A3.info);
  assert.deepEqual(ks.ctx, A3.ctx); assert.deepEqual(ks.secret, A3.secret);
  assert.deepEqual(ks.key, A3.key); assert.deepEqual(ks.nonce, A3.nonce);
  const s = seal(A3.pkRm, A3.info, A3.aad, A3.pt, { aeadId: AEAD_AES128, skE: A3.skEm });
  assert.deepEqual(s.ct, A3.ct);
  assert.deepEqual(open(A3.skRm, s.enc, A3.info, A3.aad, s.ct, { aeadId: AEAD_AES128 }), A3.pt);
});

test('the exact suite (AES-256-GCM): round trip, and every kind of damage fails', () => {
  const { sk, pk } = generateKeyPair();
  const pt = Buffer.from('hello swarm'), aad = Buffer.from('aad'), info = Buffer.from('info');
  const { enc, ct } = seal(pk, info, aad, pt);
  assert.deepEqual(open(sk, enc, info, aad, ct), pt);
  const flip = (b, i) => { const c = Buffer.from(b); c[i] ^= 1; return c; };
  assert.throws(() => open(sk, enc, info, aad, flip(ct, 0)));
  assert.throws(() => open(sk, enc, info, aad, flip(ct, ct.length - 1)));
  assert.throws(() => open(sk, flip(enc, 5), info, aad, ct));
  assert.throws(() => open(sk, enc, Buffer.from('other'), aad, ct));
  assert.throws(() => open(sk, enc, info, Buffer.from('other'), ct));
  assert.throws(() => open(generateKeyPair().sk, enc, info, aad, ct));
  assert.throws(() => open(sk, enc, info, aad, ct.subarray(0, 10)));
  assert.throws(() => open(sk, Buffer.alloc(65, 4), info, aad, ct)); // a point that is not on the curve
  assert.throws(() => seal(Buffer.alloc(65, 4), info, aad, pt));
});

test('a second implementation (python cryptography) opens our seal and we open its seal, both directions', { skip: (() => { try { execFileSync('python3', ['-c', 'from cryptography.hazmat.primitives import hpke']); return false; } catch { return 'python cryptography with HPKE not installed'; } })() }, () => {
  const py = (code, input) => execFileSync('python3', ['-I', '-c', code], { input: JSON.stringify(input), encoding: 'utf8' });
  const PRE = 'import sys,json;from cryptography.hazmat.primitives import hpke;from cryptography.hazmat.primitives.asymmetric import ec;from cryptography.hazmat.primitives.serialization import Encoding,PublicFormat;d=json.load(sys.stdin);S=hpke.Suite(hpke.KEM.P256,hpke.KDF.HKDF_SHA256,hpke.AEAD.AES_256_GCM);';
  for (const n of [0, 1, 100, 5000]) {
    const pt = Buffer.alloc(n, 7), info = Buffer.from('anonchat cross check');
    // ours -> python (python's API has no aad, so aad is empty on both sides here; aad is covered by the RFC vector above)
    const a = generateKeyPair();
    const { enc, ct } = seal(a.pk, info, Buffer.alloc(0), pt);
    const out = py(PRE + 'k=ec.derive_private_key(int(d["sk"],16),ec.SECP256R1());print(S.decrypt(bytes.fromhex(d["ct"]),k,info=bytes.fromhex(d["info"])).hex())',
      { sk: a.sk.toString('hex'), ct: Buffer.concat([enc, ct]).toString('hex'), info: info.toString('hex') });
    assert.equal(out.trim(), pt.toString('hex'));
    // python -> ours
    const b = generateKeyPair();
    const out2 = py(PRE + 'p=ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(),bytes.fromhex(d["pk"]));print(S.encrypt(bytes.fromhex(d["pt"]),p,info=bytes.fromhex(d["info"])).hex())',
      { pk: b.pk.toString('hex'), pt: pt.toString('hex'), info: info.toString('hex') });
    const raw = Buffer.from(out2.trim(), 'hex');
    assert.deepEqual(open(b.sk, raw.subarray(0, 65), info, Buffer.alloc(0), raw.subarray(65)), pt);
  }
});

test('sealed drop: size steps, padding, labels, expiry, size, address and kid are all bound', () => {
  const { sk, pk } = generateKeyPair(), addr = 'a'.repeat(56) + '.anyone', expiry = 1800000000;
  for (const [len, step] of [[10, 4096], [3989, 4096], [3990, 65536], [65429, 65536], [65430, 524288], [70000, 524288], [524288, 1048576], [8 * 1048576 - 200, 8388608]]) {
    const env = { x: 'y'.repeat(len) };
    const d = sealDrop({ env, peerAddress: addr, pk, expiry });
    assert.equal(d.size, step, `len ${len}`); assert.equal(d.body.length, step); assert.ok(STEPS.includes(d.size));
    assert.deepEqual(openDrop({ body: d.body, peerAddress: addr, sk, pk, expiry }), env);
  }
  assert.throws(() => sealDrop({ env: { x: 'y'.repeat(8 * 1048576) }, peerAddress: addr, pk, expiry }), /too-big/);
  const d = sealDrop({ env: { a: 1 }, peerAddress: addr, pk, expiry });
  const other = generateKeyPair();
  assert.throws(() => openDrop({ body: d.body, peerAddress: 'b'.repeat(56) + '.anyone', sk, pk, expiry }));
  assert.throws(() => openDrop({ body: d.body, peerAddress: addr, sk, pk, expiry: expiry + 3600 }));
  assert.throws(() => openDrop({ body: d.body.subarray(0, 4000), peerAddress: addr, sk, pk, expiry }), /bad-size/);
  assert.throws(() => openDrop({ body: d.body, peerAddress: addr, sk: other.sk, pk: other.pk, expiry }));
  const t = Buffer.from(d.body); t[100] ^= 1;
  assert.throws(() => openDrop({ body: t, peerAddress: addr, sk, pk, expiry }));
  assert.equal(d.kid, kidOf(addr, pk)); assert.match(d.kid, /^[0-9a-f]{16}$/);
  assert.notEqual(d.kid, kidOf(addr, other.pk));
  assert.notEqual(kidOf(addr, pk), kidOf('b'.repeat(56) + '.anyone', pk));
  assert.ok(sealAad(addr, d.kid, expiry, 4096).length > 0 && SEAL_INFO.toString() === 'anonchat swarm seal v1');
});

// The CFRG test vector for the exact suite the seal uses (22 November 2026): DHKEM(P-256, HKDF-SHA256), HKDF-SHA256, AES-256-GCM, base
// mode, from the CFRG's test-vectors.json (the whole entry, unchanged, in hpke-p256-aes256-vector.json). RFC 9180's printed example
// above is AES-128-GCM; this one is the suite itself, with all 257 encryptions.
test('CFRG vector for P-256, HKDF-SHA256, AES-256-GCM: keys, enc, shared secret, key schedule and all 257 encryptions', async () => {
  const { readFileSync } = await import('node:fs');
  const { createCipheriv } = await import('node:crypto');
  const C = JSON.parse(readFileSync(new URL('./hpke-p256-aes256-vector.json', import.meta.url), 'utf8'));
  const hx = (s) => Buffer.from(s, 'hex');
  assert.equal(C.mode, 0); assert.equal(C.kem_id, 16); assert.equal(C.kdf_id, 1); assert.equal(C.aead_id, 2);
  const H = await import('../lib/hpke.mjs');
  assert.ok(H.publicKeyOf(hx(C.skRm)).equals(hx(C.pkRm)));
  const e = H.encap(hx(C.pkRm), hx(C.skEm));
  assert.ok(e.enc.equals(hx(C.enc))); assert.ok(e.shared.equals(hx(C.shared_secret)));
  assert.ok(H.decap(hx(C.enc), hx(C.skRm)).equals(hx(C.shared_secret)));
  const ks = H.keySchedule(H.AEAD_AES256, e.shared, hx(C.info));
  assert.ok(ks.key.equals(hx(C.key))); assert.ok(ks.nonce.equals(hx(C.base_nonce)));
  const s0 = H.seal(hx(C.pkRm), hx(C.info), hx(C.encryptions[0].aad), hx(C.encryptions[0].pt), { skE: hx(C.skEm) });
  assert.ok(s0.ct.equals(hx(C.encryptions[0].ct)), 'the first encryption through seal()');
  C.encryptions.forEach((x, seq) => {
    const nonce = Buffer.from(ks.nonce), sb = Buffer.alloc(12); sb.writeBigUInt64BE(BigInt(seq), 4);
    for (let i = 0; i < 12; i++) nonce[i] ^= sb[i];
    const c = createCipheriv('aes-256-gcm', ks.key, nonce); c.setAAD(hx(x.aad));
    assert.ok(Buffer.concat([c.update(hx(x.pt)), c.final(), c.getAuthTag()]).equals(hx(x.ct)), `encryption ${seq}`);
  });
});
