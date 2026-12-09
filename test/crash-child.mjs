// Child process for the kill -9 test: makes drops in a loop and prints "ACK <id> <index>" after each one is answered 202.
import { Store } from '../lib/store.mjs';
import { conf, storeDrop } from './helpers.mjs';
import { sha256hex } from '../lib/seal.mjs';
import { createHash } from 'node:crypto';
const [dir, mid, tokHash, kid, expiry] = process.argv.slice(2);
const store = await Store.open(dir, conf());
const mb = store.mbs.get(mid);
console.log('READY');
for (let i = 0; ; i++) {
  const body = Buffer.alloc(4096 + (i % 3 ? 0 : 61440), i % 251); body.writeUInt32BE(i, 0);
  const r = await storeDrop(store, mb, tokHash, kid, Number(expiry), body);
  console.log(`ACK ${r.id} ${i}`);
  if (i % 7 === 3) { const held = store.heldAfter(mb, 0); if (held.length) { await store.ack(mb, held[0].id, 'stored'); console.log(`ACKED ${held[0].id}`); } }
}
