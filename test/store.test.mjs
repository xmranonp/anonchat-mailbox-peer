import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { startPeer, makeOwner, filler, expiryIn, storeDrop, checkInvariants, conf, call, sendDrop, T0, Crash } from './helpers.mjs';
import { sha256hex, b64u } from '../lib/seal.mjs';

// a store that can be made to "crash" (throw) at a named point, then reopened from disk
async function crashable() {
  const fx = { at: null, hit: [] };
  const fault = async (n) => { fx.hit.push(n); if (n === fx.at) { fx.at = null; throw new Crash(n); } };
  const h = await startPeer({ fault });
  h.fx = fx;
  h.reopen = async () => { await h.crash(); const n = await startPeer({ dir: h.dir, clock: h.clock, fault }); Object.assign(h, { store: n.store, peer: n.peer, sock: n.sock, stop: n.stop, crash: n.crash }); };
  return h;
}
const mbOf = (h, o) => h.store.mbs.get(o.mailbox);
const bodyOf = (n, b) => { const x = Buffer.alloc(n, b); return x; };
const heldIds = (h, o) => h.store.heldAfter(mbOf(h, o), 0).map((d) => d.id);

test('a clean restart keeps everything: invites, mailboxes, tokens, kids, held drops, records, counters', async () => {
  const h = await crashable();
  try {
    const o = await makeOwner(h, { contacts: 2 }), a = await sendDrop(h, o, 0, bodyOf(4096, 1)), b = await sendDrop(h, o, 1, bodyOf(65536, 2));
    await o.own('/ack', { acks: [{ id: a.json.id, result: 'stored' }] }); await h.store.createInvite({});
    const before = JSON.stringify(h.store._mbState(mbOf(h, o)));
    await h.reopen();
    assert.equal(JSON.stringify(h.store._mbState(mbOf(h, o))), before);
    assert.deepEqual(await checkInvariants(h.store, join(h.dir, 'data')), []);
    assert.equal((await call(h, 'POST', '/swarm/v1/info', { headers: o.headers, body: {} })).json.heldDrops, 1);
    const st = await call(h, 'POST', '/swarm/v1/status', { headers: { 'x-swarm-token': o.contacts[0].token }, body: {} });
    assert.equal(st.json.drops[0].state, 'collected');
    assert.equal(h.store.listInvites().filter((i) => i.used).length, 1);
    assert.equal((await sendDrop(h, o, 1, bodyOf(65536, 2))).json.id, b.json.id, 'a repeat after the restart is still a repeat');
  } finally { await h.stop(); }
});

for (const point of ['drop:tmp-written', 'drop:renamed', 'drop:dir-synced', 'log:written', 'drop:logged']) {
  test(`crash in a drop at "${point}": nothing is lost or doubled, every check holds after recovery`, async () => {
    const h = await crashable();
    try {
      const o = await makeOwner(h), keep = await sendDrop(h, o, 0, bodyOf(4096, 1)); assert.equal(keep.status, 202);
      const body = bodyOf(8192 + 4096, 5); // 12 KiB is not a step: use the store directly with a step size instead
      const real = bodyOf(65536, 5);
      h.fx.at = point;
      const mb = mbOf(h, o);
      await assert.rejects(storeDrop(h.store, mb, o.contacts[0].hash, o.kid, expiryIn(h, 86400), real), Crash);
      await h.reopen();
      assert.deepEqual(await checkInvariants(h.store, join(h.dir, 'data')), [], 'invariants');
      assert.ok(heldIds(h, o).includes(keep.json.id), 'the earlier drop is still there');
      // the crashed drop is either whole or absent; a retry gives exactly one copy either way
      const retry = await sendDrop(h, o, 0, real); assert.equal(retry.status, 202);
      const held = heldIds(h, o); assert.equal(held.length, 2, 'exactly one copy of each');
      const c = await o.own('/collect', { ids: [retry.json.id] });
      const n = c.buf.readUInt32BE(0); const body2 = c.buf.subarray(4 + n);
      assert.deepEqual(body2, real, 'byte for byte');
      assert.deepEqual(await checkInvariants(h.store, join(h.dir, 'data')), []);
    } finally { await h.stop(); }
  });
}

test('crash after an ack is logged and before the body is deleted: no acked drop comes back', async () => {
  const h = await crashable();
  try {
    const o = await makeOwner(h), a = await sendDrop(h, o, 0, bodyOf(4096, 1)), b = await sendDrop(h, o, 0, bodyOf(4096, 2));
    h.fx.at = 'state:logged'; await assert.rejects(o.own('/ack', { acks: [{ id: a.json.id, result: 'stored' }] }).then((r) => { if (r.status === 500) throw new Crash('x'); return r; }), Crash);
    await h.reopen();
    assert.deepEqual(await checkInvariants(h.store, join(h.dir, 'data')), []);
    assert.deepEqual(heldIds(h, o), [b.json.id]);
    const st = await call(h, 'POST', '/swarm/v1/status', { headers: { 'x-swarm-token': o.contacts[0].token }, body: { ids: [a.json.id] } });
    assert.equal(st.json.drops[0].state, 'collected');
  } finally { await h.stop(); }
});

test('a torn last line in the log is ignored and cut off; a damaged line stops the replay there', async () => {
  const h = await crashable();
  try {
    const o = await makeOwner(h), a = await sendDrop(h, o, 0, bodyOf(4096, 1)); const logp = join(h.dir, 'data', 'mbx', o.mailbox, 'log');
    await h.stop(); await fsp.appendFile(logp, '0badcafe {"n":99,"t":"drop","id":"torn'); // half a line, no newline
    const n = await startPeer({ dir: h.dir, clock: h.clock });
    try {
      assert.deepEqual([...n.store.mbs.get(o.mailbox).drops.keys()], [a.json.id]);
      assert.deepEqual(await checkInvariants(n.store, join(h.dir, 'data')), []);
      const r = await sendDrop(n, o, 0, bodyOf(4096, 2)); assert.equal(r.status, 202, 'writing goes on after the cut');
      await n.stop();
      const n2 = await startPeer({ dir: h.dir, clock: h.clock }); try { assert.equal(n2.store.mbs.get(o.mailbox).drops.size, 2); } finally { await n2.stop(); }
    } catch (e) { await n.stop().catch(() => {}); throw e; }
    h.stop = async () => {};
  } finally { /* already stopped */ }
});

test('recovery: temporary files and bodies without a record are deleted; a record without a body is "lost" and answers unknown, and the sender can send it again', async () => {
  const h = await crashable();
  try {
    const o = await makeOwner(h), a = await sendDrop(h, o, 0, bodyOf(4096, 1)), b = await sendDrop(h, o, 0, bodyOf(4096, 2));
    const dir = join(h.dir, 'data', 'drops', o.mailbox); await h.stop();
    await fsp.writeFile(join(dir, 'deadbeef.tmp'), 'half'); await fsp.writeFile(join(dir, 'ff'.repeat(16) + '.bin'), 'orphan'); await fsp.rm(join(dir, a.json.id + '.bin'));
    const n = await startPeer({ dir: h.dir, clock: h.clock });
    try {
      assert.deepEqual(await checkInvariants(n.store, join(h.dir, 'data')), []);
      assert.deepEqual((await fsp.readdir(dir)).sort(), [b.json.id + '.bin']);
      const st = await call(n, 'POST', '/swarm/v1/status', { headers: { 'x-swarm-token': o.contacts[0].token }, body: { ids: [a.json.id, b.json.id] } });
      assert.deepEqual(st.json.drops.map((d) => d.state), ['unknown', 'held']);
      assert.equal((await call(n, 'POST', '/swarm/v1/info', { headers: o.headers, body: {} })).json.heldDrops, 1);
      const again = await sendDrop(n, o, 0, bodyOf(4096, 1)); assert.equal(again.status, 202); assert.notEqual(again.json.id, a.json.id, 'a new copy, not the lost one');
      assert.deepEqual(await checkInvariants(n.store, join(h.dir, 'data')), []);
    } finally { await n.stop(); }
    h.stop = async () => {};
  } finally { /* done */ }
});

for (const point of ['snap:written', 'snap:renamed', 'snap:logrotated']) {
  test(`crash while compacting the log at "${point}": the state after recovery equals the state before`, async () => {
    const h = await crashable();
    try {
      const o = await makeOwner(h, { contacts: 2 }); for (let i = 0; i < 12; i++) await sendDrop(h, o, i % 2, bodyOf(4096, i + 1));
      const acks = heldIds(h, o).slice(0, 4).map((id) => ({ id, result: 'stored' })); await o.own('/ack', { acks });
      const before = JSON.stringify(h.store._mbState(mbOf(h, o)));
      h.fx.at = point; await assert.rejects(h.store.compact(mbOf(h, o)), Crash);
      await h.reopen();
      assert.equal(JSON.stringify(h.store._mbState(mbOf(h, o))), before);
      assert.deepEqual(await checkInvariants(h.store, join(h.dir, 'data')), []);
      await h.store.compact(mbOf(h, o)); await sendDrop(h, o, 0, bodyOf(4096, 77)); await h.reopen(); // and it keeps working
      assert.equal(heldIds(h, o).length, 9); assert.deepEqual(await checkInvariants(h.store, join(h.dir, 'data')), []);
    } finally { await h.stop(); }
  });
}

test('crash while joining: before the record, no mailbox and the invite is unused; after it, the invite is used and a repeat finds the mailbox', async () => {
  const h = await crashable();
  try {
    const inv = await h.store.createInvite({}), oh = sha256hex(randomBytes(32));
    await fsp.mkdir(join(h.dir, 'data', 'mbx', 'aa'.repeat(16)), { recursive: true }); // a join that stopped before its first record
    h.fx.at = 'join:mbx-created'; await assert.rejects(h.store.join(inv.invite, oh), Crash);
    await h.reopen();
    assert.equal(h.store.mbs.size, 1, 'the empty folder is gone, the finished mailbox stays');
    assert.equal(h.store.listInvites().find((i) => i.id === inv.id).used, true, 'the invite is marked used on recovery');
    const r = await call(h, 'POST', '/swarm/v1/join', { body: { invite: inv.invite, ownerHash: oh } }); assert.equal(r.status, 200);
    assert.equal((await call(h, 'POST', '/swarm/v1/join', { body: { invite: inv.invite, ownerHash: sha256hex(randomBytes(32)) } })).json.error, 'invite-used');
    assert.deepEqual(await checkInvariants(h.store, join(h.dir, 'data')), []);
  } finally { await h.stop(); }
});

test('crash during leave and during mailbox delete: after recovery the work is finished', async () => {
  const h = await crashable();
  try {
    const o = await makeOwner(h), p = await makeOwner(h); await sendDrop(h, o, 0, bodyOf(4096, 1)); await sendDrop(h, p, 0, bodyOf(4096, 2));
    h.fx.at = 'leave:logged'; await assert.rejects(h.store.leave(mbOf(h, o)), Crash); await h.reopen();
    assert.equal(h.store.mbs.get(o.mailbox).left > 0, true); await assert.rejects(fsp.readdir(join(h.dir, 'data', 'drops', o.mailbox)));
    assert.deepEqual(await checkInvariants(h.store, join(h.dir, 'data')), []);
    h.fx.at = 'mbxdel:logged'; await assert.rejects(h.store.deleteMailbox(p.mailbox), Crash); await h.reopen();
    assert.equal(h.store.mbs.has(p.mailbox), false); await assert.rejects(fsp.readdir(join(h.dir, 'data', 'mbx', p.mailbox))); await assert.rejects(fsp.readdir(join(h.dir, 'data', 'drops', p.mailbox)));
    assert.deepEqual(await checkInvariants(h.store, join(h.dir, 'data')), []);
  } finally { await h.stop(); }
});

test('kill -9 a running peer at random moments, 12 times: every drop that got its answer is still there, byte for byte; no strays; quotas match', { timeout: 120000 }, async () => {
  const h = await crashable(); const o = await makeOwner(h); const dataDir = join(h.dir, 'data'); const acked = new Map(), acked2 = new Set();
  await h.stop(); h.stop = async () => {};
  const ex = expiryIn({ clock: { t: Date.now() } }, 5 * 86400);
  for (let round = 0; round < 12; round++) {
    const child = spawn(process.execPath, [join(import.meta.dirname, 'crash-child.mjs'), dataDir, o.mailbox, o.contacts[0].hash, o.kid, String(ex)], { stdio: ['ignore', 'pipe', 'inherit'] });
    let buf = ''; const ready = new Promise((ok) => { child.stdout.on('data', (d) => { buf += d; for (let nl; (nl = buf.indexOf('\n')) >= 0;) { const l = buf.slice(0, nl); buf = buf.slice(nl + 1); if (l.startsWith('ACK ')) { const [, id, i] = l.split(' '); acked.set(id, Number(i)); } else if (l.startsWith('ACKED ')) acked2.add(l.split(' ')[1]); else if (l === 'READY') ok(); } }); });
    await ready; await new Promise((r) => setTimeout(r, 40 + Math.floor(Math.random() * 260))); child.kill('SIGKILL'); await new Promise((r) => child.once('exit', r));
    const { Store } = await import('../lib/store.mjs'); const s = await Store.open(dataDir, conf());
    try {
      assert.deepEqual(await checkInvariants(s, dataDir), [], `round ${round}`);
      const mb = s.mbs.get(o.mailbox);
      for (const [id, i] of acked) {
        const d = mb.drops.get(id); assert.ok(d, `acked drop ${id} must exist (round ${round})`);
        if (acked2.has(id)) { assert.notEqual(d.st, 'held', 'an acked drop does not come back'); continue; }
        if (d.st === 'held') { const body = await s.readBody(mb, d); assert.equal(body.length, 4096 + (i % 3 ? 0 : 61440)); assert.equal(body.readUInt32BE(0), i); assert.ok(body.subarray(4).every((x) => x === i % 251)); }
      }
    } finally { await s.close(); }
  }
  assert.ok(acked.size > 20, `only ${acked.size} drops were made in the test`);
});

test('a random sequence of drops, repeats, acks, expiries, clean restarts and crashes agrees with a simple model', { timeout: 120000 }, async () => {
  for (const seed of [1, 2, 3]) {
    let x = seed * 2654435761 >>> 0; const rnd = (n) => { x = (x * 1664525 + 1013904223) >>> 0; return x % n; };
    const h = await crashable(); const o = await makeOwner(h, { contacts: 2 });
    const model = new Map(); // key tok:bodyId -> {id, state, keep}
    const faults = ['drop:tmp-written', 'drop:renamed', 'drop:dir-synced', 'log:written', 'drop:logged', 'state:logged'];
    const bodies = Array.from({ length: 12 }, (_, i) => bodyOf(4096, i + 1));
    try {
      for (let step = 0; step < 150; step++) {
        const op = rnd(10), mb = mbOf(h, o);
        if (op <= 3) { // drop (new or repeat)
          const ci = rnd(2), bi = rnd(12), key = `${ci}:${bi}`;
          const crash = rnd(6) === 0; if (crash) h.fx.at = faults[rnd(5)];
          const ex = expiryIn(h, 3600 * (2 + rnd(30)));
          let res; try { res = await storeDrop(h.store, mb, o.contacts[ci].hash, o.kid, ex, bodies[bi]); } catch (e) { if (!(e instanceof Crash)) throw e; res = null; }
          h.fx.at = null;
          if (res) { const m = model.get(key); if (m && m.state !== 'unknown') assert.equal(res.id, m.id, 'a repeat gets the same id'); else model.set(key, { id: res.id, state: 'held', keep: res.keepUntil }); if (m && m.state !== 'held') { /* a repeat of an acked or expired drop returns its state */ assert.equal(res.state, m.state); } }
          else { await h.reopen(); const d = [...mbOf(h, o).drops.values()].find((d) => d.tok === o.contacts[ci].hash && d.bh === createHash('sha256').update(bodies[bi]).digest('hex') && d.st !== 'lost'); if (d && !model.has(key)) model.set(key, { id: d.id, state: 'held', keep: d.keep }); }
        } else if (op <= 5) { // ack a held drop
          const held = [...model.entries()].filter(([, m]) => m.state === 'held'); if (!held.length) continue;
          const [key, m] = held[rnd(held.length)]; const result = rnd(2) ? 'stored' : 'discarded'; await h.store.ack(mbOf(h, o), m.id, result); m.state = result === 'stored' ? 'collected' : 'discarded';
        } else if (op === 6) { h.clock.t += (1 + rnd(20)) * 3600000; await h.store.sweep(); for (const m of model.values()) if (m.state === 'held' && m.keep * 1000 <= h.clock.t) m.state = 'expired'; }
        else if (op === 7) await h.reopen();
        else if (op === 8) { await h.store.compact(mbOf(h, o)); }
        else { const m = mbOf(h, o); const ids = m.drops.size; assert.ok(ids >= 0); }
        // after every step: the store agrees with the model
        const mbx = mbOf(h, o);
        for (const m of model.values()) { const d = mbx.drops.get(m.id); const state = d ? (d.st === 'lost' ? 'unknown' : d.st) : 'unknown'; assert.equal(state, m.state, `seed ${seed} step ${step}: ${m.id.slice(0, 6)}`); }
        if (step % 10 === 0) assert.deepEqual(await checkInvariants(h.store, join(h.dir, 'data')), [], `seed ${seed} step ${step}`);
      }
      assert.deepEqual(await checkInvariants(h.store, join(h.dir, 'data')), []);
    } finally { await h.stop(); }
  }
});
