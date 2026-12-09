import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { parseConf } from '../lib/config.mjs';
import { Store, charge } from '../lib/store.mjs';
import { createPeer } from '../lib/peer.mjs';
import { generateKeyPair } from '../lib/hpke.mjs';
import { kidOf, sha256hex, b64u } from '../lib/seal.mjs';

export const T0 = Date.parse('2026-11-12T12:00:00Z');
export const ADDR = 'p'.repeat(56) + '.anyone';
export class Crash extends Error {}

export function conf(over = {}) {
  const c = parseConf('disk_budget=5GiB\nmailbox_quota=160MiB\nmax_mailboxes=25\nfloor_free=0\nfloor_free_pct=1%\nfloor_inodes_pct=1%\nstranger_rate=1000\nstranger_burst=1000\n');
  return Object.assign(c, over);
}
export async function startPeer({ cfg = conf(), dir, clock = { t: T0 }, fault, waitMax = 50, peerOpts = {} } = {}) {
  dir = dir || (await fsp.mkdtemp(join(os.tmpdir(), 'peer-')));
  const now = () => clock.t;
  const store = await Store.open(join(dir, 'data'), cfg, { now, fault });
  const peer = createPeer({ store, cfg, now, waitMax, ...peerOpts });
  const sock = join(dir, 'p.sock'); await fsp.rm(sock, { force: true });
  await new Promise((ok) => peer.server.listen(sock, ok));
  const h = { dir, cfg, clock, store, peer, sock,
    async stop() { peer.close(); await new Promise((ok) => { peer.server.close(ok); peer.server.closeAllConnections(); }); await store.close(); },
    async crash() { peer.close(); peer.server.closeAllConnections(); await new Promise((ok) => peer.server.close(ok)); await store.close().catch(() => {}); } };
  return h;
}
export function call(h, method, path, { headers = {}, body } = {}) {
  return new Promise((ok, bad) => {
    const data = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const r = http.request({ socketPath: h.sock, method, path, headers: { ...(data ? { 'content-length': data.length } : {}), ...headers }, agent: false }, (res) => {
      const c = []; res.on('data', (x) => c.push(x)); res.on('end', () => {
        const buf = Buffer.concat(c); let json = null; if ((res.headers['content-type'] || '').startsWith('application/json')) { try { json = JSON.parse(buf.toString()); } catch { /* */ } }
        ok({ status: res.statusCode, headers: res.headers, json, buf });
      });
    });
    r.on('error', bad); r.end(data);
  });
}
export const parseFrame = (buf) => {
  const n = buf.readUInt32BE(0), head = JSON.parse(buf.subarray(4, 4 + n).toString()), base = 4 + n;
  return { head, body: (e) => buf.subarray(base + e.offset, base + e.offset + e.size) };
};

// An owner with a mailbox, a seal key and tokens for some contacts.
export async function makeOwner(h, { contacts = 1, kids = true } = {}) {
  const inv = await h.store.createInvite({});
  const secret = randomBytes(32), ownerHash = sha256hex(secret);
  const j = await call(h, 'POST', '/swarm/v1/join', { body: { invite: inv.invite, ownerHash } });
  if (j.status !== 200) throw new Error('join failed ' + JSON.stringify(j.json));
  const mailbox = j.json.mailbox, keys = generateKeyPair(), kid = kidOf(ADDR, keys.pk);
  const o = { mailbox, secret, ownerHash, keys, kid, contacts: [], headers: { 'x-swarm-mailbox': mailbox, 'x-swarm-owner': b64u(secret) }, inv };
  const add = [];
  for (let i = 0; i < contacts; i++) { const t = randomBytes(32); o.contacts.push({ token: b64u(t), hash: sha256hex(t) }); add.push(sha256hex(t)); }
  const r = await call(h, 'POST', '/swarm/v1/tokens', { headers: o.headers, body: { add, ...(kids ? { kids: [kid] } : {}) } });
  if (r.status !== 200) throw new Error('tokens failed ' + JSON.stringify(r.json));
  o.own = (path, body = {}) => call(h, 'POST', '/swarm/v1' + path, { headers: o.headers, body });
  return o;
}
export const expiryIn = (h, sec) => Math.ceil((h.clock.t / 1000 + sec) / 3600) * 3600;
export const filler = (size, b = 1) => Buffer.alloc(size, b);
export function sendDrop(h, o, ci, body, { expiry, kid, token } = {}) {
  return call(h, 'POST', '/swarm/v1/drop', { headers: { 'x-swarm-token': token ?? o.contacts[ci].token, 'x-swarm-kid': kid ?? o.kid, 'x-swarm-expiry': String(expiry ?? expiryIn(h, 86400)) }, body });
}
// What the HTTP handler does, for crash tests that call the store directly.
export async function storeDrop(store, mb, tok, kid, expiry, body) {
  const r = store.reserve(mb, tok, body.length), tmp = store.tmpPath(mb);
  const fh = await fsp.open(tmp, 'w'); await fh.write(body); await fh.sync(); await fh.close();
  return store.commitDrop(r, { kid, expiry, size: body.length, bodyHash: createHash('sha256').update(body).digest('hex'), tmp });
}
export async function checkInvariants(store, dir) {
  const fails = [];
  let all = 0;
  for (const mb of store.mbs.values()) {
    let used = 0, held = 0, bytes = 0; const per = new Map(); const keys = new Set();
    for (const d of mb.drops.values()) if (d.st === 'held') { used += charge(d.sz); held++; bytes += d.sz; per.set(d.tok, (per.get(d.tok) || 0) + charge(d.sz)); }
    all += used;
    if (mb.used !== used) fails.push(`quota of ${mb.id}: ${mb.used} != ${used}`);
    if (mb.heldCount !== held || mb.heldBytes !== bytes) fails.push('held counters');
    for (const [t, v] of per) if (mb.tokUsed.get(t) !== v) fails.push('token quota');
    for (const d of mb.drops.values()) { if (d.st === 'lost') continue; const k = `${d.tok}:${d.bh}`; if (keys.has(k)) fails.push('duplicate copy ' + k); keys.add(k); }
    const p = join(dir, 'drops', mb.id);
    let files = []; try { files = await fsp.readdir(p); } catch { /* */ }
    if (mb.left) { if (files.length) fails.push('left mailbox has files'); continue; }
    const want = new Set([...mb.drops.values()].filter((d) => d.st === 'held').map((d) => d.id + '.bin'));
    for (const f of files) if (!want.has(f)) fails.push('stray file ' + f);
    for (const w of want) if (!files.includes(w)) fails.push('held without body ' + w);
  }
  if (store.usedAll !== all) fails.push(`budget: ${store.usedAll} != ${all}`);
  const top = await fsp.readdir(join(dir, 'drops')); for (const n of top) if (!store.mbs.has(n)) fails.push('drops folder without mailbox ' + n);
  return fails;
}
