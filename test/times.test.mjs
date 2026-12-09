// Times on disk are hours only, except a held drop's arrival, which goes with the drop.
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import { join } from 'node:path';
import { startPeer, makeOwner, sendDrop, filler, parseFrame, T0 } from './helpers.mjs';

const HOUR = 3600000;
// every number on disk that looks like a time in ms (after 2020), with where it was found
async function timesOnDisk(dir) {
  const out = [];
  const walk = async (d) => {
    for (const e of await fsp.readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.name === 'log' || e.name === 'snap.json') {
        for (const line of (await fsp.readFile(p, 'utf8')).split('\n')) {
          const j = line.indexOf('{'); if (j < 0) continue;
          let o; try { o = JSON.parse(line.slice(j)); } catch { continue; }
          const scan = (v, k, ctx) => {
            if (typeof v === 'number' && v > 1.5e12 && v < 4e12) out.push({ file: p.slice(dir.length), key: k, v, ctx });
            else if (v && typeof v === 'object') for (const [kk, vv] of Object.entries(v)) scan(vv, kk, ctx || (v.t ? v : null) || (v.st ? v : null));
          };
          scan(o, '', null);
        }
      }
    }
  };
  await walk(dir); return out;
}

test('times written to disk are whole hours; a held drop keeps its arrival time only until it is collected', { timeout: 60000 }, async () => {
  const clock = { t: T0 + 37 * 60000 + 12345 };          // 12:37:12.345
  const h = await startPeer({ clock });
  try {
    const o = await makeOwner(h, { contacts: 2 });
    clock.t += 5 * 60000; const d1 = (await sendDrop(h, o, 0, filler(4096))).json.id;
    clock.t += 7 * 60000; const d2 = (await sendDrop(h, o, 1, filler(4096, 2))).json.id;
    clock.t += 61000; const c = parseFrame((await o.own('/collect', {})).buf);
    assert.equal(c.head.drops.length, 2);
    assert.ok(c.head.drops.every((d) => d.receivedAt % HOUR !== 0), 'the owner still gets the exact arrival time');
    clock.t += 3 * HOUR + 1234; const tc = clock.t; await o.own('/collect', {});          // a later collection: lastCollect again
    await o.own('/tokens', { del: [o.contacts[1].hash] });
    await o.own('/ack', { acks: [{ id: d1, result: 'stored' }] });
    const inv = await h.store.createInvite({ days: 3 }); assert.equal(inv.expires % 3600, 0, 'invite expiry to the hour');

    let odd = (await timesOnDisk(h.store.dir)).filter((x) => x.v % HOUR !== 0);
    // left: only the 'drop' lines' arrival times (d1's in the log until the next compaction, d2's while it is held)
    assert.ok(odd.every((x) => x.key === 'ms' && x.ctx && x.ctx.t === 'drop'), JSON.stringify(odd.filter((x) => !(x.ctx && x.ctx.t === 'drop'))));

    await h.store.compact(h.store.mbs.get(o.mailbox));
    odd = (await timesOnDisk(h.store.dir)).filter((x) => x.v % HOUR !== 0);
    assert.deepEqual([...new Set(odd.map((x) => x.ctx && x.ctx.id))], [d2], 'after compaction only the drop still held has an exact time');

    await o.own('/ack', { acks: [{ id: d2, result: 'stored' }] }); await h.store.compact(h.store.mbs.get(o.mailbox));
    assert.deepEqual((await timesOnDisk(h.store.dir)).filter((x) => x.v % HOUR !== 0), [], 'nothing exact left once all is collected');
    const st = await o.own('/info', {}); assert.equal(st.json.lastCollect, tc, 'in memory, the exact last collection');
  } finally { await h.stop(); }
  // after a restart, the hour is what is known
  const h2 = await startPeer({ clock, dir: h.dir });
  try { const mb = [...h2.store.mbs.values()][0]; assert.equal(mb.lastCollect % HOUR, 0); } finally { await h2.stop(); await fsp.rm(h.dir, { recursive: true, force: true }); }
});

test('at start, scrub() takes the exact times an older version wrote off the disk', { timeout: 60000 }, async () => {
  const clock = { t: T0 + 13 * 60000 + 777 }; let held;
  const h = await startPeer({ clock });
  try {
    const o = await makeOwner(h); const mb = h.store.mbs.get(o.mailbox);
    held = (await sendDrop(h, o, 0, filler(4096))).json.id;
    // what 0.2.0 and before wrote: exact times
    await mb.j.append({ t: 'lc', ms: clock.t + 5 }); await mb.j.append({ t: 'tok', ms: clock.t + 9, a: ['ab'.repeat(32)] });
    await h.store.peerJ.append({ t: 'inv', h: 'cd'.repeat(32), exp: Math.floor(clock.t / 1000) + 86400, label: '' });
  } finally { await h.stop(); }
  const h2 = await startPeer({ clock, dir: h.dir });
  try {
    await h2.store.scrub();
    const odd = (await timesOnDisk(h2.store.dir)).filter((x) => x.v % HOUR !== 0);
    assert.deepEqual([...new Set(odd.map((x) => x.ctx && x.ctx.id))], [held], JSON.stringify(odd));
    const exps = JSON.parse((await fsp.readFile(join(h2.store.dir, 'peer', 'snap.json'), 'utf8')));
    assert.ok(Object.values(exps.state.invites).every((i) => i.exp % 3600 === 0), 'invite expiries to the hour');
  } finally { await h2.stop(); }
  const h3 = await startPeer({ clock, dir: h.dir });          // and it still opens, with the drop held
  try { assert.equal(h3.store.stats().heldDrops, 1); } finally { await h3.stop(); await fsp.rm(h.dir, { recursive: true, force: true }); }
});

test('a collected drop\'s exact arrival time leaves the disk within about an hour (the sweep compacts)', { timeout: 60000 }, async () => {
  const clock = { t: T0 + 21 * 60000 + 5 };
  const h = await startPeer({ clock });
  try {
    const o = await makeOwner(h); const id = (await sendDrop(h, o, 0, filler(4096))).json.id;
    await o.own('/ack', { acks: [{ id, result: 'stored' }] });
    const exact = async () => (await timesOnDisk(h.store.dir)).filter((x) => x.v % HOUR !== 0).length;
    assert.ok(await exact() > 0, 'still in the log right after');
    clock.t += 30 * 60000; await h.store.sweep(); assert.ok(await exact() > 0, 'not compacted after 30 minutes');
    clock.t += 31 * 60000; await h.store.sweep(); assert.equal(await exact(), 0, 'gone after an hour');
  } finally { await h.stop(); await fsp.rm(h.dir, { recursive: true, force: true }); }
});

test('records an older version kept in a snapshot (exact arrival) and left mailboxes are scrubbed too', { timeout: 60000 }, async () => {
  const clock = { t: T0 + 44 * 60000 + 321 }; let mbId, keepId;
  const h = await startPeer({ clock });
  try {
    const o = await makeOwner(h, { contacts: 2 }); mbId = o.mailbox; const mb = h.store.mbs.get(mbId);
    const id = (await sendDrop(h, o, 0, filler(4096))).json.id; await o.own('/ack', { acks: [{ id, result: 'stored' }] });
    // what 0.2.0 wrote: a snapshot whose record still has the exact arrival time
    const st = h.store._mbState(mb); st.drops = st.drops.map((d) => ({ ...d, rcv: T0 + 44 * 60000 + 321 })); await mb.j.snapshot(st);
    // and a second owner who left, with a record
    const o2 = await makeOwner(h); const id2 = (await sendDrop(h, o2, 0, filler(4096))).json.id; await o2.own('/ack', { acks: [{ id: id2, result: 'stored' }] });
    await o2.own('/leave', {}); keepId = o2.mailbox;
  } finally { await h.stop(); }
  const h2 = await startPeer({ clock, dir: h.dir });
  try {
    assert.ok(h2.store.mbs.get(keepId).left, 'the second mailbox has left');
    assert.ok((await timesOnDisk(h2.store.dir)).some((x) => x.v % HOUR !== 0), 'exact times there before');
    await h2.store.scrub();
    assert.deepEqual((await timesOnDisk(h2.store.dir)).filter((x) => x.v % HOUR !== 0), []);
  } finally { await h2.stop(); await fsp.rm(h.dir, { recursive: true, force: true }); }
});
