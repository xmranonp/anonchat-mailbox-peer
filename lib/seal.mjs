// The sealed drop: HPKE seal of today's envelope, padded to a size step.
import { createHash, randomBytes } from 'node:crypto';
import { seal, open, KEM_P256 } from './hpke.mjs';

export const SEAL_INFO = Buffer.from('anonchat swarm seal v1');
export const STEPS = [4096, 65536, ...Array.from({ length: 16 }, (_, i) => (i + 1) * 524288)]; // 4 KiB, 64 KiB, then 512 KiB .. 8 MiB
export const MAX_DROP = STEPS[STEPS.length - 1];
export const isStep = (n) => STEPS.includes(n);
const OVERHEAD = 65 + 16; // enc + tag

export const lp = (x) => { const b = Buffer.isBuffer(x) ? x : Buffer.from(x, 'utf8'); const h = Buffer.alloc(4); h.writeUInt32BE(b.length); return Buffer.concat([h, b]); };
export const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; };
export const kidOf = (peerAddress, pk) => createHash('sha256').update(Buffer.concat([lp('anonchat swarm kid'), lp(peerAddress), lp(pk)])).digest().subarray(0, 8).toString('hex');
export const sealAad = (peerAddress, kid, expiry, size) => Buffer.concat([lp('anonchat swarm v1'), lp(peerAddress), lp(kid), u64(expiry), u64(size)]);
export const stepFor = (jsonLen) => { const need = OVERHEAD + 4 + jsonLen; const s = STEPS.find((x) => x >= need); if (!s) throw new Error('too-big'); return s; };

// env: the envelope object. Returns {body, kid, size}; body.length === size, a size step.
export function sealDrop({ env, peerAddress, pk, expiry, minStep = 0, skE }) {
  const json = Buffer.from(JSON.stringify({ v: 1, env }), 'utf8');
  const size = Math.max(stepFor(json.length), STEPS.find((x) => x >= minStep) || 0);
  const pt = Buffer.alloc(size - OVERHEAD); pt.writeUInt32BE(json.length, 0); json.copy(pt, 4);
  const kid = kidOf(peerAddress, pk);
  const { enc, ct } = seal(pk, SEAL_INFO, sealAad(peerAddress, kid, expiry, size), pt, { skE });
  const body = Buffer.concat([enc, ct]);
  if (body.length !== size) throw new Error('seal: size mismatch');
  return { body, kid, size };
}
// Returns the envelope. Throws on any damage, wrong key, wrong label or wrong size.
export function openDrop({ body, peerAddress, sk, pk, expiry }) {
  if (!isStep(body.length)) throw new Error('bad-size');
  const kid = kidOf(peerAddress, pk);
  const pt = open(sk, body.subarray(0, 65), SEAL_INFO, sealAad(peerAddress, kid, expiry, body.length), body.subarray(65));
  const n = pt.readUInt32BE(0);
  if (n > pt.length - 4) throw new Error('bad-length');
  for (let i = 4 + n; i < pt.length; i++) if (pt[i] !== 0) throw new Error('bad-padding');
  const j = JSON.parse(pt.subarray(4, 4 + n).toString('utf8'));
  if (j.v !== 1) throw new Error('bad-version');
  return j.env;
}
export const b64u = (b) => Buffer.from(b).toString('base64url');
export const fromB64u = (s) => Buffer.from(s, 'base64url');
export const sha256hex = (b) => createHash('sha256').update(b).digest('hex');
export const newToken = () => randomBytes(32);
