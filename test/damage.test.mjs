// Damaged files on disk (found by fuzzing, tools/fuzz-disk.mjs): a crash can only tear the last line of a journal or leave one body
// without its record; anything else is refused at start-up with the files left as they were, and a damaged body is never served.
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { startPeer, makeOwner, sendDrop, filler, conf, checkInvariants } from './helpers.mjs';
import { Store } from '../lib/store.mjs';

const sha = (b) => createHash('sha256').update(b).digest('hex');
async function files(root) { const out = {}; async function walk(p) { for (const e of await fsp.readdir(p, { withFileTypes: true })) { const q = join(p, e.name); if (e.isDirectory()) await walk(q); else out[q.slice(root.length)] = sha(await fsp.readFile(q)); } } await walk(root); return out; }
async function built({ snapshot = false } = {}) {
  const h = await startPeer(); const o = await makeOwner(h, { contacts: 1 });
  for (let i = 0; i < 4; i++) await sendDrop(h, o, 0, filler(4096, i + 1));
  const mb = h.store.mbs.get(o.mailbox);
  if (snapshot) { await h.store.compact(mb); for (let i = 0; i < 3; i++) await sendDrop(h, o, 0, filler(4096, 50 + i)); }
  const data = join(h.dir, 'data'); await h.stop();
  return { data, mbDir: join(data, 'mbx', o.mailbox), dropsDir: join(data, 'drops', o.mailbox), mailbox: o.mailbox };
}
const refusedUnchanged = async (data, re) => { const before = await files(data); await assert.rejects(Store.open(data, conf()), (e) => e.code === 'EJOURNAL' && re.test(e.message)); assert.deepEqual(await files(data), before, 'a refused start changed files'); };
const held = async (data) => { const st = await Store.open(data, conf()); const n = [...st.mbs.values()].reduce((k, mb) => k + mb.heldCount, 0); const inv = await checkInvariants(st, data); await st.close(); return { n, inv }; };

test('a damaged line in the middle of a journal: refused, nothing changed (used to cut everything after it and delete those drops)', async () => {
  const b = await built(); const f = join(b.mbDir, 'log'); const buf = await fsp.readFile(f); const lines = buf.toString().split('\n');
  buf[lines[0].length + 1 + 20] ^= 0x20; await fsp.writeFile(f, buf);
  await refusedUnchanged(b.data, /good lines after it/);
});
test('a torn last line (what a crash leaves): starts, only that entry is lost, and the line is cut', async () => {
  const b = await built(); const f = join(b.mbDir, 'log'); const t = (await fsp.readFile(f)).toString(); const last = t.lastIndexOf('\n', t.length - 2);
  await fsp.writeFile(f, t.slice(0, last + 10));
  const r = await held(b.data); assert.equal(r.n, 3); assert.deepEqual(r.inv, []);
  assert.ok((await fsp.readFile(f)).toString().endsWith('\n'), 'the torn line was not cut');
});
test('a missing snapshot, an emptied log, or a checksum that does not match: refused, nothing changed', async () => {
  let b = await built({ snapshot: true }); await fsp.rm(join(b.mbDir, 'snap.json')); await refusedUnchanged(b.data, /missing|no beginning|no record/);
  b = await built({ snapshot: true }); await fsp.writeFile(join(b.mbDir, 'log'), ''); await refusedUnchanged(b.data, /no record/);
  b = await built({ snapshot: true }); const sp = join(b.mbDir, 'snap.json'); const s = JSON.parse(await fsp.readFile(sp, 'utf8')); s.state.seq += 1; await fsp.writeFile(sp, JSON.stringify(s));
  await refusedUnchanged(b.data, /checksum/);
});
test('an emptied log without a snapshot, while drops exist: refused (used to delete the whole mailbox as an unfinished join)', async () => {
  const b = await built(); await fsp.writeFile(join(b.mbDir, 'log'), ''); await refusedUnchanged(b.data, /no beginning/);
});
test('a join that really never finished (torn first line, no drops, invite not used) is still cleaned up', async () => {
  const b = await built(); const id = 'a'.repeat(32);
  await fsp.mkdir(join(b.data, 'mbx', id)); await fsp.writeFile(join(b.data, 'mbx', id, 'log'), '1234abcd {"n":1,"t":"mb'); await fsp.mkdir(join(b.data, 'drops', id));
  const st = await Store.open(b.data, conf()); assert.equal(st.mbs.has(id), false); await st.close();
  await assert.rejects(fsp.stat(join(b.data, 'mbx', id)));
});
test('one body without a record (a crash before the record) is removed; two or more mean lost records: refused', async () => {
  let b = await built(); await fsp.writeFile(join(b.dropsDir, 'f'.repeat(32) + '.bin'), filler(4096));
  const r = await held(b.data); assert.equal(r.n, 4); assert.deepEqual(r.inv, []);
  b = await built(); await fsp.writeFile(join(b.dropsDir, 'e'.repeat(32) + '.bin'), filler(4096)); await fsp.writeFile(join(b.dropsDir, 'f'.repeat(32) + '.bin'), filler(4096));
  await refusedUnchanged(b.data, /2 drop bodies have no record/);
});
test('a body changed or cut short on disk is never served: it counts as lost and its file is removed', async () => {
  const b = await built(); const names = (await fsp.readdir(b.dropsDir)).filter((f) => f.endsWith('.bin'));
  const changed = join(b.dropsDir, names[0]); const buf = await fsp.readFile(changed); buf[10] ^= 1; await fsp.writeFile(changed, buf);
  const cut = join(b.dropsDir, names[1]); await fsp.writeFile(cut, (await fsp.readFile(cut)).subarray(0, 100));
  const st = await Store.open(b.data, conf()); const mb = st.mbs.get(b.mailbox);
  assert.equal(mb.heldCount, 3, 'the shortened body is found at start-up');
  const d = mb.drops.get(names[0].slice(0, -4)); assert.equal(await st.readBody(mb, d), null, 'a changed body was served');
  assert.equal(d.st, 'lost'); await assert.rejects(fsp.stat(changed)); assert.deepEqual(await checkInvariants(st, b.data), []); await st.close();
});
test('snapshots from before the checksum still load', async () => {
  const b = await built({ snapshot: true }); const sp = join(b.mbDir, 'snap.json'); const s = JSON.parse(await fsp.readFile(sp, 'utf8')); delete s.sum; await fsp.writeFile(sp, JSON.stringify(s));
  const r = await held(b.data); assert.equal(r.n, 7); assert.deepEqual(r.inv, []);
});
test('a whole entry missing from the middle (a clean gap in the numbering): refused', async () => {
  const b = await built(); const f = join(b.mbDir, 'log'); const lines = (await fsp.readFile(f)).toString().split('\n');
  lines.splice(2, 1); await fsp.writeFile(f, lines.join('\n'));
  await refusedUnchanged(b.data, /entry \d+ is missing/);
});
test('a refused start leaves even the torn last line of another journal as it was', async () => {
  const b = await built(); const pf = join(b.data, 'peer', 'log'); await fsp.appendFile(pf, '0000beef {"n":9');          // torn tail in the peer journal (read first)
  const f = join(b.mbDir, 'log'); const buf = await fsp.readFile(f); const lines = buf.toString().split('\n'); buf[lines[0].length + 1 + 20] ^= 0x20; await fsp.writeFile(f, buf);
  await refusedUnchanged(b.data, /good lines after it/);
});
test('revoking an invite needs at least 4 characters of its id (one letter that matched one invite used to revoke it)', async () => {
  const h = await startPeer(); const inv = await h.store.createInvite({});
  await assert.rejects(h.store.revokeInvite(inv.id.slice(0, 1)), /invite-unknown/);
  await assert.rejects(h.store.revokeInvite(inv.id.slice(0, 3)), /invite-unknown/);
  assert.equal(await h.store.revokeInvite(inv.id.slice(0, 4)), true); await h.stop();
});

// ---- more cases for the fixes above ----
test('a missing mailbox folder while its drops are still there: refused (used to delete the drops)', async () => {
  let b = await built(); await fsp.rm(b.mbDir, { recursive: true }); await refusedUnchanged(b.data, /mailbox folder is missing but 4 of its drops/);
  b = await built(); await fsp.rm(join(b.data, 'mbx'), { recursive: true }); await fsp.mkdir(join(b.data, 'mbx'));
  await refusedUnchanged(b.data, /missing/);
});
test('a used invite whose mailbox folder is gone (all drops acknowledged): refused, not silently forgotten', async () => {
  const h = await startPeer(); const o = await makeOwner(h); const data = join(h.dir, 'data'); await h.stop();
  await fsp.rm(join(data, 'mbx', o.mailbox), { recursive: true });
  await refusedUnchanged(data, /used invite is missing/);
});
test('an error reading the files (not damage) is reported as itself, not as a damaged journal', async () => {
  const b = await built(); await fsp.rm(join(b.mbDir, 'log')); await fsp.mkdir(join(b.mbDir, 'log'));
  await assert.rejects(Store.open(b.data, conf()), (e) => e.code === 'EISDIR');
});
test('a disk error while writing a drop record: the body is taken out again, the log rolled back, and the peer still starts', async () => {
  const h = await startPeer(); const o = await makeOwner(h); await sendDrop(h, o, 0, filler(4096, 1));
  const mb = h.store.mbs.get(o.mailbox), fh = mb.j.fh, write = fh.write.bind(fh), sync = fh.sync.bind(fh);
  let mode = 'write';
  fh.write = async (...a) => { if (mode === 'write') { mode = 'sync'; await write(...a.map((x, i) => (i === 0 ? String(x).slice(0, 20) : x))); throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); } return write(...a); };
  fh.sync = async () => { if (mode === 'sync2') { mode = 'ok'; throw Object.assign(new Error('io'), { code: 'EIO' }); } return sync(); };
  const r1 = await sendDrop(h, o, 0, filler(4096, 2)); assert.equal(r1.status, 500, 'a short write');
  mode = 'sync2'; const r2 = await sendDrop(h, o, 0, filler(4096, 3)); assert.equal(r2.status, 500, 'a failed sync');
  const r3 = await sendDrop(h, o, 0, filler(4096, 4)); assert.equal(r3.status, 202);
  const data = join(h.dir, 'data'); await h.stop();
  const st = await Store.open(data, conf()); assert.equal(st.mbs.get(o.mailbox).heldCount, 2); assert.deepEqual(await checkInvariants(st, data), []); await st.close();
});
test('the journal: no appends once closed (a deleted mailbox); a snapshot taken before the torn tail was cut leaves a sound log', async () => {
  const { Journal } = await import('../lib/journal.mjs');
  const dir = await fsp.mkdtemp(join((await import('node:os')).tmpdir(), 'j-'));
  let j = new Journal(dir); await j.load(() => {}, () => {}); await j.append({ t: 'x' }); await j.close();
  await assert.rejects(j.append({ t: 'y' }), (e) => e.code === 'ECLOSED');
  await fsp.appendFile(join(dir, 'log'), 'deadbeef {"n":2');                          // a torn tail
  j = new Journal(dir); await j.load(() => {}, () => {}); await j.snapshot({ a: 1 }); await j.append({ t: 'z' }); await j.close();
  j = new Journal(dir); let st = null; const seen = []; await j.load((s) => { st = s; }, (e) => seen.push(e.t)); await j.close();
  assert.deepEqual(st, { a: 1 }); assert.deepEqual(seen, ['z']);
});
test('kept-alive connections close after 75 s idle (longer than an owner\'s 50 s wait)', async () => {
  const h = await startPeer(); assert.equal(h.peer.server.keepAliveTimeout, 75000); assert.ok(h.peer.server.keepAliveTimeout > 50000); await h.stop();
});
test('a failed write on its own (a short write on a full disk): rolled back, so the next start is accepted', async () => {
  const h = await startPeer(); const o = await makeOwner(h); await sendDrop(h, o, 0, filler(4096, 1));
  const mb = h.store.mbs.get(o.mailbox), fh = mb.j.fh, write = fh.write.bind(fh); let once = true;
  fh.write = async (...a) => { if (once) { once = false; await write(String(a[0]).slice(0, 20)); throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); } return write(...a); };
  assert.equal((await sendDrop(h, o, 0, filler(4096, 2))).status, 500);
  assert.equal((await sendDrop(h, o, 0, filler(4096, 3))).status, 202);
  const data = join(h.dir, 'data'); await h.stop();
  const st = await Store.open(data, conf()); assert.equal(st.mbs.get(o.mailbox).heldCount, 2); assert.deepEqual(await checkInvariants(st, data), []); await st.close();
});
test('a record that reads fine but can\'t be used (a snapshot with a good checksum and missing fields): refused as damage', async () => {
  const zlib = await import('node:zlib');
  const b = await built({ snapshot: true }); const sp = join(b.mbDir, 'snap.json'); const s = JSON.parse(await fsp.readFile(sp, 'utf8'));
  delete s.state.tokens; s.sum = zlib.crc32(JSON.stringify(s.state)).toString(16).padStart(8, '0'); await fsp.writeFile(sp, JSON.stringify(s));
  await refusedUnchanged(b.data, /snapshot can't be used/);
});

// 0.2.5: 0.2.3 and 0.2.4 wrote a 0-numbered snapshot of the peer's journal at a new store's first start (the start-up scrub, before any
// entry), and every later start refused it as "the snapshot is incomplete", invites and mailboxes or not: a reboot stopped the peer for
// good with nothing wrong on disk.
const oldSnap = async (data) => {          // the file those releases left
  const state = { invites: {}, tomb: [], c: 0 };
  const sum = (await import('node:zlib')).crc32(JSON.stringify(state)).toString(16).padStart(8, '0');
  await fsp.writeFile(join(data, 'peer', 'snap.json'), JSON.stringify({ n: 0, state, sum })); return { state, sum };
};
test('a new store starts again and again, writing no 0-numbered snapshot; one an older release left is removed while nothing is logged', async () => {
  const data = await fsp.mkdtemp(join((await import('node:os')).tmpdir(), 'mbx-empty-'));
  try {
    for (let i = 0; i < 3; i++) { const st = await Store.open(data, conf()); await st.scrub(); await st.close(); }
    await assert.rejects(fsp.stat(join(data, 'peer', 'snap.json')), 'a snapshot was written with nothing logged');
    await oldSnap(data);
    let st = await Store.open(data, conf()); await st.scrub(); await st.close();
    await assert.rejects(fsp.stat(join(data, 'peer', 'snap.json')), 'the old 0-numbered snapshot was kept');
    st = await Store.open(data, conf()); await st.close();
  } finally { await fsp.rm(data, { recursive: true, force: true }); }
});
test('a store with that old snapshot and real entries after it (invites, a mailbox, held drops) starts with all of them, and stays fixed', async () => {
  const b = await built({ snapshot: true });
  // as those releases left it: the peer journal's snapshot numbered 0, every peer entry still in the log after it
  const peerDir = join(b.data, 'peer');
  await fsp.rm(join(peerDir, 'snap.json'), { force: true });
  let st = await Store.open(b.data, conf()); const before = { mbs: st.mbs.size, held: [...st.mbs.values()].reduce((k, mb) => k + mb.heldCount, 0) }; await st.close();
  const { state, sum } = await oldSnap(b.data);
  st = await Store.open(b.data, conf());
  assert.equal(st.mbs.size, before.mbs); assert.equal([...st.mbs.values()].reduce((k, mb) => k + mb.heldCount, 0), before.held);
  assert.deepEqual(await checkInvariants(st, b.data), []);
  await st.scrub(); await st.close();
  const snap = JSON.parse(await fsp.readFile(join(peerDir, 'snap.json'), 'utf8'));
  assert.ok(snap.n >= 1, 'the next snapshot is numbered from the entries'); assert.ok(before.held > 0);
  const r = await held(b.data); assert.equal(r.n, before.held); assert.deepEqual(r.inv, []);
  // …but a 0-numbered snapshot whose state was changed is still caught by its checksum
  await fsp.writeFile(join(peerDir, 'snap.json'), JSON.stringify({ n: 0, state: { ...state, c: 5 }, sum }));
  await refusedUnchanged(b.data, /checksum/);
});
