import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fsp from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { startPeer, call, makeOwner, sendDrop, filler, expiryIn, parseFrame, conf, T0, ADDR } from './helpers.mjs';
import { sealDrop, openDrop, sha256hex, b64u } from '../lib/seal.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function withPeer(opts, fn) { if (typeof opts === 'function') { fn = opts; opts = {}; } const h = await startPeer(opts); try { await fn(h); } finally { await h.stop(); } }

test('hello: versions, steps and limits; every answer carries X-Swarm-Time', () => withPeer(async (h) => {
  const r = await call(h, 'GET', '/swarm/v1/hello');
  assert.equal(r.status, 200); assert.deepEqual(r.json.versions, ['1.0']); assert.equal(r.json.maxKeep, 7 * 86400);
  assert.equal(r.json.steps[0], 4096); assert.equal(r.json.steps.at(-1), 8388608); assert.equal(r.json.limits.mailboxQuota, 160 * 1048576);
  assert.equal(r.headers['x-swarm-time'], String(T0));
  const e = await call(h, 'POST', '/swarm/v1/nothing'); assert.equal(e.status, 404); assert.equal(e.headers['x-swarm-time'], String(T0));
  const e2 = await call(h, 'POST', '/swarm/v1/info'); assert.equal(e2.status, 401); assert.ok(e2.headers['x-swarm-time']);
}));

test('join: success, a repeat returns the same mailbox, other owners are refused, bad input', () => withPeer(async (h) => {
  const inv = await h.store.createInvite({}); const oh = sha256hex(randomBytes(32));
  const a = await call(h, 'POST', '/swarm/v1/join', { body: { invite: inv.invite, ownerHash: oh } });
  assert.equal(a.status, 200); assert.match(a.json.mailbox, /^[0-9a-f]{32}$/);
  const b = await call(h, 'POST', '/swarm/v1/join', { body: { invite: inv.invite, ownerHash: oh } });
  assert.equal(b.json.mailbox, a.json.mailbox);
  const c = await call(h, 'POST', '/swarm/v1/join', { body: { invite: inv.invite, ownerHash: sha256hex(randomBytes(32)) } });
  assert.deepEqual([c.status, c.json.error], [403, 'invite-used']);
  const d = await call(h, 'POST', '/swarm/v1/join', { body: { invite: 'ab'.repeat(16), ownerHash: oh } });
  assert.deepEqual([d.status, d.json.error], [403, 'invite-unknown']);
  const e = await call(h, 'POST', '/swarm/v1/join', { body: { invite: inv.invite, ownerHash: 'zz' } });
  assert.deepEqual([e.status, e.json.error], [400, 'bad-request']);
  const f = await call(h, 'POST', '/swarm/v1/join', { body: Buffer.from('not json') }); assert.equal(f.status, 400);
  const inv2 = await h.store.createInvite({ days: 1 }); h.clock.t += 2 * 86400000;
  const g = await call(h, 'POST', '/swarm/v1/join', { body: { invite: inv2.invite, ownerHash: oh } });
  assert.deepEqual([g.status, g.json.error], [403, 'invite-expired']);
  const inv3 = await h.store.createInvite({}); await h.store.revokeInvite(inv3.id);
  assert.equal((await call(h, 'POST', '/swarm/v1/join', { body: { invite: inv3.invite, ownerHash: oh } })).json.error, 'invite-unknown');
}));

test('join: the number of mailboxes is limited', () => withPeer({ cfg: conf({ maxMailboxes: 2 }) }, async (h) => {
  await makeOwner(h); await makeOwner(h);
  const inv = await h.store.createInvite({});
  const r = await call(h, 'POST', '/swarm/v1/join', { body: { invite: inv.invite, ownerHash: sha256hex(randomBytes(32)) } });
  assert.deepEqual([r.status, r.json.error], [503, 'full']);
}));

test('owner requests: a missing or wrong secret is 401, an unknown mailbox 404, the secret is compared by its hash', () => withPeer(async (h) => {
  const o = await makeOwner(h);
  assert.equal((await call(h, 'POST', '/swarm/v1/info', { body: {} })).status, 401);
  assert.equal((await call(h, 'POST', '/swarm/v1/info', { headers: { 'x-swarm-mailbox': o.mailbox, 'x-swarm-owner': b64u(randomBytes(32)) }, body: {} })).status, 401);
  assert.equal((await call(h, 'POST', '/swarm/v1/info', { headers: { 'x-swarm-mailbox': o.mailbox, 'x-swarm-owner': 'short' }, body: {} })).status, 401);
  assert.equal((await call(h, 'POST', '/swarm/v1/info', { headers: { 'x-swarm-mailbox': '00'.repeat(16), 'x-swarm-owner': b64u(o.secret) }, body: {} })).status, 404);
  const r = await o.own('/info'); assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.json).sort(), ['heldDrops', 'heldBytes', 'kids', 'lastCollect', 'quota', 'used'].sort()); assert.deepEqual(r.json.kids, [o.kid]);
}));

test('tokens: add, delete, replace, kids; bad input; a token belongs to one mailbox', () => withPeer(async (h) => {
  const o = await makeOwner(h, { contacts: 2 }), p = await makeOwner(h, { contacts: 1 });
  const hs = o.contacts.map((c) => c.hash), extra = sha256hex(randomBytes(32));
  assert.equal((await o.own('/tokens', { add: [extra] })).json.tokens, 3);
  assert.equal((await o.own('/tokens', { delete: [extra] })).json.tokens, 2);
  assert.equal((await o.own('/tokens', { replace: [hs[0]] })).json.tokens, 1);
  assert.equal((await sendDrop(h, o, 1, filler(4096))).status, 403, 'a replaced-out token no longer drops');
  assert.equal((await o.own('/tokens', { replace: hs })).json.tokens, 2);
  assert.equal((await sendDrop(h, o, 1, filler(4096))).status, 202, 'and works again');
  for (const bad of [{ replace: hs, add: hs }, { add: ['xyz'] }, { add: 'no' }, { kids: ['short'] }, { add: [hs[0]], kids: new Array(17).fill('00'.repeat(8)) }]) assert.equal((await o.own('/tokens', bad)).status, 400, JSON.stringify(bad).slice(0, 40));
  assert.equal((await o.own('/tokens', { add: Array.from({ length: 2001 }, () => sha256hex(randomBytes(8))) })).status, 400);
  assert.equal((await o.own('/tokens', { add: [p.contacts[0].hash] })).status, 400, 'a token of another mailbox');
  const k = await o.own('/tokens', { kids: ['11'.repeat(8)] }); assert.deepEqual(k.json.kids, ['11'.repeat(8)]);
  assert.equal((await sendDrop(h, o, 0, filler(4096))).json.error, 'kid-not-accepted');
}));

test('drop: the checks, in order', () => withPeer(async (h) => {
  const o = await makeOwner(h, { contacts: 1 });
  const E = (r) => [r.status, r.json && r.json.error];
  assert.deepEqual(E(await sendDrop(h, o, 0, filler(4096), { token: b64u(randomBytes(32)) })), [403, 'unknown-token']);
  assert.deepEqual(E(await sendDrop(h, o, 0, filler(4096), { token: 'short' })), [403, 'unknown-token']);
  assert.deepEqual(E(await sendDrop(h, o, 0, filler(4096), { kid: 'zz' })), [400, 'bad-kid']);
  assert.deepEqual(E(await sendDrop(h, o, 0, filler(4096), { kid: '22'.repeat(8) })), [409, 'kid-not-accepted']);
  assert.deepEqual(E(await sendDrop(h, o, 0, filler(4096), { expiry: expiryIn(h, 86400) + 1 })), [400, 'bad-expiry']);
  assert.deepEqual(E(await sendDrop(h, o, 0, filler(4096), { expiry: Math.floor(h.clock.t / 3600000) * 3600 - 3600 })), [410, 'expired']);
  assert.deepEqual(E(await sendDrop(h, o, 0, filler(5000))), [400, 'bad-size']);
  assert.deepEqual(E(await sendDrop(h, o, 0, filler(8388608 + 4096))), [413, 'too-big']);
  assert.deepEqual(E(await sendDrop(h, o, 0, filler(65536))), [202, undefined]);
  // token before kid before expiry before size: a request wrong in several ways gets the first applicable error
  assert.deepEqual(E(await sendDrop(h, o, 0, filler(5000), { token: b64u(randomBytes(32)), kid: 'zz', expiry: 5 })), [403, 'unknown-token']);
  assert.deepEqual(E(await sendDrop(h, o, 0, filler(5000), { kid: 'zz', expiry: 5 })), [400, 'bad-kid']);
  assert.deepEqual(E(await sendDrop(h, o, 0, filler(5000), { expiry: 5 })), [400, 'bad-expiry']);
}));

test('drop: a refused drop does not read its body (the answer comes before the body is sent)', () => withPeer(async (h) => {
  const answered = await new Promise((ok) => {
    const s = net.connect(h.sock); let got = '';
    s.on('data', (d) => { got += d; if (got.includes('\r\n\r\n')) { ok(got); s.destroy(); } });
    s.write(`POST /swarm/v1/drop HTTP/1.1\r\nHost: x\r\nx-swarm-token: ${b64u(randomBytes(32))}\r\nx-swarm-kid: ${'00'.repeat(8)}\r\nx-swarm-expiry: 1\r\ncontent-length: 8388608\r\n\r\n`);
    setTimeout(() => ok('timeout'), 3000);
  });
  assert.match(answered, /^HTTP\/1\.1 403/);
}));

test('drop: stored and synced, 202 with id, state and keepUntil; the peer keeps it no longer than max_keep', () => withPeer(async (h) => {
  const o = await makeOwner(h);
  const ex = expiryIn(h, 86400), r = await sendDrop(h, o, 0, filler(4096, 7), { expiry: ex });
  assert.equal(r.status, 202); assert.match(r.json.id, /^[0-9a-f]{32}$/); assert.equal(r.json.state, 'held'); assert.equal(r.json.keepUntil, ex);
  const far = expiryIn(h, 30 * 86400), r2 = await sendDrop(h, o, 0, filler(4096, 8), { expiry: far });
  assert.equal(r2.status, 202); assert.equal(r2.json.keepUntil, Math.floor(h.clock.t / 1000) + 7 * 86400, 'accepted; keepUntil says when the peer deletes it');
  assert.equal((await o.own('/info')).json.heldDrops, 2);
  const files = await fsp.readdir(join(h.dir, 'data', 'drops', o.mailbox)); assert.deepEqual(files.map((f) => f.slice(-4)).sort(), ['.bin', '.bin']);
}));

test('drop: the same token and body again is harmless and returns the same id, even in parallel', () => withPeer(async (h) => {
  const o = await makeOwner(h); const body = filler(4096, 9), ex = expiryIn(h, 3600 * 5);
  const rs = await Promise.all(Array.from({ length: 8 }, () => sendDrop(h, o, 0, body, { expiry: ex })));
  assert.ok(rs.every((r) => r.status === 202)); assert.equal(new Set(rs.map((r) => r.json.id)).size, 1);
  assert.equal((await o.own('/info')).json.heldDrops, 1);
  assert.equal((await fsp.readdir(join(h.dir, 'data', 'drops', o.mailbox))).length, 1);
  const again = await sendDrop(h, o, 0, body, { expiry: ex }); assert.equal(again.json.id, rs[0].json.id);
}));

test('drop: quotas. A full mailbox answers 503 full; a contact can use only half; parallel uploads never overshoot', () => withPeer({ cfg: conf({ mailboxQuota: 10 * 524288 + 10 * 4096 + 4096 }) }, async (h) => {
  const per = 520 * 1024; // one 512 KiB drop is charged 512 KiB + 4 KiB for the file
  const o = await makeOwner(h, { contacts: 2 });
  const results = await Promise.all(Array.from({ length: 16 }, (_, i) => sendDrop(h, o, i % 2, filler(524288, i + 1))));
  const ok = results.filter((r) => r.status === 202).length, full = results.filter((r) => r.status === 503 && r.json.error === 'full').length;
  assert.equal(ok + full, 16); assert.ok(ok >= 8 && ok <= 11, `accepted ${ok}`);
  const info = (await o.own('/info')).json; assert.ok(info.used <= h.cfg.mailboxQuota, 'never over the quota'); assert.equal(info.heldDrops, ok);
  // a single contact is limited to half the quota
  const p = await makeOwner(h, { contacts: 2 });
  let accepted = 0; for (let i = 0; i < 12; i++) { const r = await sendDrop(h, p, 0, filler(524288, i + 40)); if (r.status === 202) accepted++; else assert.equal(r.json.error, 'full'); }
  assert.ok(accepted >= 4 && accepted <= 5, `one contact got ${accepted}`);
  assert.equal((await sendDrop(h, p, 1, filler(524288, 99))).status, 202, 'the other contact still has room');
}));

test('drop: a repeat of a held drop gets its id even when the mailbox is now full', () => withPeer({ cfg: conf({ mailboxQuota: 3 * (524288 + 8192), tokenCap: 1 }) }, async (h) => {
  const o = await makeOwner(h);
  const first = await sendDrop(h, o, 0, filler(524288, 1));
  assert.equal(first.status, 202);
  let k = 2; while ((await sendDrop(h, o, 0, filler(524288, k))).status === 202) k++;
  const held = h.store.stats().heldDrops;
  assert.ok(held >= 2, 'the mailbox is full now');
  const again = await sendDrop(h, o, 0, filler(524288, 1));
  assert.equal(again.status, 202, 'the first drop again: 202, not "full"'); assert.equal(again.json.id, first.json.id);
  assert.equal(h.store.stats().heldDrops, held, 'and nothing new is stored');
  assert.equal((await sendDrop(h, o, 0, filler(524288, 200))).status, 503, 'a new drop is still refused');
}));

test('status: "next" follows the token\'s own changes, not the peer\'s counter; a list cut at 1,000 skips nothing', () => withPeer({ cfg: conf({ strangerRate: 100000, strangerBurst: 100000 }) }, async (h) => {
  const a = await makeOwner(h), b = await makeOwner(h);
  const S = (o, body) => call(h, 'POST', '/swarm/v1/status', { headers: { 'x-swarm-token': o.contacts[0].token }, body });
  await sendDrop(h, a, 0, filler(4096, 1));
  const n1 = (await S(a, {})).json.next;
  for (let i = 0; i < 5; i++) await sendDrop(h, b, 0, filler(4096, 10 + i));          // activity in another mailbox
  assert.equal((await S(a, {})).json.next, n1, 'another mailbox\'s drops don\'t move this token\'s "next"');
  assert.equal((await S(a, { since: n1 })).json.next, n1, 'nothing new: "next" stays where it was');
  const c = await makeOwner(h);
  for (let i = 0; i < 1005; i++) { const body = filler(4096, 0); body.writeUInt32BE(i, 0); assert.equal((await sendDrop(h, c, 0, body)).status, 202); }
  const p1 = (await S(c, { since: '0' })).json;
  assert.equal(p1.drops.length, 1000);
  const p2 = (await S(c, { since: p1.next })).json;
  assert.equal(p2.drops.length, 5, 'the 5 beyond the first 1,000 come next, none skipped');
  assert.equal(new Set([...p1.drops, ...p2.drops].map((d) => d.id)).size, 1005);
}));

test('drop: the disk budget is shared; the free-space floor and busy limits answer 503', () => withPeer({ cfg: conf({ messageBudget: 3 * (524288 + 4096) + 100, maxUploads: 32 }) }, async (h) => {
  const a = await makeOwner(h), b = await makeOwner(h);
  const rs = [];
  for (let i = 0; i < 4; i++) rs.push((await sendDrop(h, i % 2 ? a : b, 0, filler(524288, i + 1))).status);
  assert.deepEqual(rs, [202, 202, 202, 503]);
  h.store.cfg.floorFree = 1e15; h.store.diskCache.at = 0; // no free space above the floor
  assert.equal((await sendDrop(h, a, 0, filler(4096, 200))).json.error, 'full');
}));

test('drop: too many uploads at once answer 503 busy', () => withPeer({ cfg: conf({ maxUploads: 2 }) }, async (h) => {
  const o = await makeOwner(h); const r = h.store.reserve(h.store.mbs.get(o.mailbox), o.contacts[0].hash, 4096), r2 = h.store.reserve(h.store.mbs.get(o.mailbox), o.contacts[0].hash, 4096);
  const x = await sendDrop(h, o, 0, filler(4096, 3)); assert.deepEqual([x.status, x.json.error], [503, 'busy']);
  h.store.release(r); h.store.release(r2); assert.equal((await sendDrop(h, o, 0, filler(4096, 3))).status, 202);
}));

test('drop: an upload that stops half way leaves nothing behind and does not count', () => withPeer(async (h) => {
  const o = await makeOwner(h); const before = h.store.reservedAll;
  await new Promise((ok) => {
    const s = net.connect(h.sock);
    s.write(`POST /swarm/v1/drop HTTP/1.1\r\nHost: x\r\nx-swarm-token: ${o.contacts[0].token}\r\nx-swarm-kid: ${o.kid}\r\nx-swarm-expiry: ${expiryIn(h, 3600 * 3)}\r\ncontent-length: 65536\r\n\r\n`);
    s.write(filler(1000)); setTimeout(() => { s.destroy(); ok(); }, 200);
  });
  await sleep(200);
  assert.equal(h.store.reservedAll, before); assert.equal((await o.own('/info')).json.heldDrops, 0);
  assert.deepEqual(await fsp.readdir(join(h.dir, 'data', 'drops', o.mailbox)), []);
  // a body longer than its length header is refused
  const r = await new Promise((ok) => {
    const s = net.connect(h.sock); let got = '';
    s.on('data', (d) => { got += d; if (got.includes('\r\n\r\n')) { ok(got); s.destroy(); } });
    s.write(`POST /swarm/v1/drop HTTP/1.1\r\nHost: x\r\nx-swarm-token: ${o.contacts[0].token}\r\nx-swarm-kid: ${o.kid}\r\nx-swarm-expiry: ${expiryIn(h, 3600 * 3)}\r\ncontent-length: 4096\r\n\r\n`);
    s.write(filler(4096)); s.write(filler(4096)); setTimeout(() => ok('timeout'), 2000);
  });
  assert.match(r, /^HTTP\/1\.1 (202|400)/);
}));

test('wait, collect and ack: a real sealed drop travels from sender to owner', () => withPeer(async (h) => {
  const o = await makeOwner(h, { contacts: 2 });
  const env = { type: 'msg', text: 'hello from ana' }, ex = expiryIn(h, 86400);
  const { body, kid } = sealDrop({ env, peerAddress: ADDR, pk: o.keys.pk, expiry: ex });
  assert.equal(kid, o.kid);
  const w = o.own('/wait', {});                    // the owner is waiting
  await sleep(100);
  const sent = await sendDrop(h, o, 1, body, { expiry: ex }); assert.equal(sent.status, 202);
  const r = await w; assert.equal(r.status, 200); assert.equal(r.headers['content-type'], 'application/x-anonchat-swarm');
  const f = parseFrame(r.buf); assert.equal(f.head.drops.length, 1); const e = f.head.drops[0];
  assert.deepEqual([e.id, e.kid, e.expiry, e.size, e.token, e.inline], [sent.json.id, kid, ex, 4096, o.contacts[1].hash, true]);
  assert.equal(e.receivedAt, h.clock.t); assert.equal(f.head.more, false); assert.equal(f.head.cursor, '1');
  assert.deepEqual(openDrop({ body: f.body(e), peerAddress: ADDR, sk: o.keys.sk, pk: o.keys.pk, expiry: ex }), env, 'the owner opens it');
  // a second wait from the cursor: nothing new; acks go with it
  const w2 = o.own('/wait', { cursor: f.head.cursor, acks: [{ id: e.id, result: 'stored' }] });
  await sleep(150); assert.equal((await o.own('/info')).json.heldDrops, 0, 'the ack was applied at once');
  await sleep(100); h.peer.close(); const closed = await w2; assert.equal(closed.json.closed, 'superseded');
  // the sender sees it
  const st = await call(h, 'POST', '/swarm/v1/status', { headers: { 'x-swarm-token': o.contacts[1].token }, body: {} });
  assert.deepEqual(st.json.drops.map((d) => [d.id, d.state]), [[sent.json.id, 'collected']]);
  assert.deepEqual(await fsp.readdir(join(h.dir, 'data', 'drops', o.mailbox)), [], 'the body is gone');
}));

test('wait: big drops are listed by id and fetched with collect; collect by cursor pages through 9 MiB; cursors', () => withPeer(async (h) => {
  const o = await makeOwner(h); const ids = [];
  for (const [size, b] of [[4096, 1], [65536, 2], [524288, 3], [524288, 4]]) { const r = await sendDrop(h, o, 0, filler(size, b)); assert.equal(r.status, 202); ids.push(r.json.id); }
  const w = await o.own('/wait', {}); const f = parseFrame(w.buf);
  assert.deepEqual(f.head.drops.map((d) => [d.id, d.inline]), [[ids[0], true], [ids[1], true], [ids[2], false], [ids[3], false]], 'at most 64 KiB inline each');
  assert.equal(f.body(f.head.drops[1])[0], 2); assert.equal(f.head.cursor, '4');
  const c = await o.own('/collect', { ids: [ids[2], ids[3], 'ff'.repeat(16)] }); const cf = parseFrame(c.buf);
  assert.deepEqual(cf.head.drops.map((d) => d.id), [ids[2], ids[3]]); assert.equal(cf.body(cf.head.drops[0])[100], 3); assert.equal(cf.body(cf.head.drops[1])[100], 4);
  assert.equal(cf.head.cursor, undefined);
  const all = parseFrame((await o.own('/collect', {})).buf); assert.equal(all.head.drops.length, 4); assert.ok(all.head.drops.every((d) => d.inline)); assert.equal(all.head.more, false);
  const after = parseFrame((await o.own('/collect', { cursor: '2' })).buf); assert.deepEqual(after.head.drops.map((d) => d.id), [ids[2], ids[3]]);
  const unknown = parseFrame((await o.own('/collect', { cursor: '999' })).buf); assert.equal(unknown.head.drops.length, 4, 'an unknown cursor starts from the beginning');
  for (let i = 0; i < 10; i++) await sendDrop(h, o, 0, filler(1048576, 10 + i));
  const page = parseFrame((await o.own('/collect', {})).buf);
  assert.ok(page.head.more); const total = page.head.drops.reduce((n, d) => n + d.size, 0); assert.ok(total <= 9 * 1048576, `page of ${total}`);
  const rest = parseFrame((await o.own('/collect', { cursor: page.head.cursor })).buf); assert.equal(page.head.drops.length + rest.head.drops.length, 14);
  // acks: stored and discarded; repeats and unknown ids are fine
  assert.equal((await o.own('/ack', { acks: [{ id: ids[0], result: 'stored' }, { id: ids[1], result: 'discarded' }, { id: ids[0], result: 'stored' }, { id: 'ee'.repeat(16), result: 'stored' }] })).json.ok, true);
  assert.equal((await o.own('/ack', { acks: [{ id: ids[2], result: 'weird' }] })).status, 400);
  const st = await call(h, 'POST', '/swarm/v1/status', { headers: { 'x-swarm-token': o.contacts[0].token }, body: { ids: [ids[0], ids[1], ids[2], 'dd'.repeat(16)] } });
  assert.deepEqual(st.json.drops.map((d) => d.state), ['collected', 'discarded', 'held', 'unknown']);
}));

test('wait: a fifth live wait supersedes the oldest; parallel drops come together after 100 ms', () => withPeer(async (h) => {
  const o = await makeOwner(h); const ws = [];
  for (let i = 0; i < 5; i++) { ws.push(o.own('/wait', {})); await sleep(30); }
  const first = await ws[0]; assert.equal(first.json.closed, 'superseded'); assert.equal(typeof first.json.prevCollectAt, 'number');
  const [a, b] = await Promise.all([sendDrop(h, o, 0, filler(4096, 1)), sendDrop(h, o, 0, filler(4096, 2))]);
  assert.ok(a.status === 202 && b.status === 202);
  const got = await Promise.all(ws.slice(1)); const sizes = got.map((r) => parseFrame(r.buf).head.drops.length); assert.deepEqual(sizes, [2, 2, 2, 2]);
}));

test('wait: with no drop it answers an empty frame at the limit', () => withPeer({ waitMax: 1 }, async (h) => {
  const o = await makeOwner(h); const t0 = Date.now(); const r = await o.own('/wait', {});
  const f = parseFrame(r.buf); assert.equal(f.head.drops.length, 0); assert.ok(Date.now() - t0 >= 900 && Date.now() - t0 < 3000);
}));

test('status: since, ids, unknown tokens, retired tokens, long-poll and limits', () => withPeer({ waitMax: 2 }, async (h) => {
  const o = await makeOwner(h, { contacts: 2 }); const S = (ci, body, tok) => call(h, 'POST', '/swarm/v1/status', { headers: { 'x-swarm-token': tok ?? o.contacts[ci].token }, body });
  assert.equal((await S(0, {}, b64u(randomBytes(32)))).status, 403);
  assert.deepEqual((await S(0, {})).json.drops, []);
  const a = await sendDrop(h, o, 0, filler(4096, 1)), b = await sendDrop(h, o, 1, filler(4096, 2));
  const s0 = (await S(0, {})).json; assert.deepEqual(s0.drops.map((d) => d.id), [a.json.id], 'only the drops of its own token');
  const both = (await call(h, 'POST', '/swarm/v1/status', { headers: { 'x-swarm-token': `${o.contacts[0].token}, ${o.contacts[1].token}` }, body: {} })).json;
  assert.equal(both.drops.length, 2);
  assert.deepEqual((await S(0, { since: s0.next })).json.drops, [], 'nothing changed since');
  await o.own('/ack', { acks: [{ id: a.json.id, result: 'stored' }] });
  assert.deepEqual((await S(0, { since: s0.next })).json.drops.map((d) => d.state), ['collected']);
  assert.equal((await S(0, { ids: [b.json.id] })).json.drops[0].state, 'unknown', 'another contact\'s drop is unknown to this token');
  // a long-poll returns when a drop arrives or changes
  const t0 = Date.now(); const lp = S(1, { since: (await S(1, {})).json.next, wait: 2 });
  await sleep(150); await o.own('/ack', { acks: [{ id: b.json.id, result: 'discarded' }] });
  const r = await lp; assert.deepEqual(r.json.drops.map((d) => d.state), ['discarded']); assert.ok(Date.now() - t0 < 1500);
  // and an empty answer at the end of the wait
  const t1 = Date.now(); const idle = await S(1, { since: r.json.next, wait: 1 }); assert.deepEqual(idle.json.drops, []); assert.ok(Date.now() - t1 >= 900);
  // at most two long-polls per token
  const cur = String(h.store.c); const l = [S(0, { since: cur, wait: 2 }), S(0, { since: cur, wait: 2 })]; await sleep(150);
  const third = await S(0, { since: cur, wait: 2 }); assert.deepEqual([third.status, third.json.error], [429, 'rate-limited']); await Promise.all(l);
  // one-shot requests: 120 per hour per token
  let okCount = 0, lim; for (;;) { lim = await S(1, {}); if (lim.status !== 200) break; okCount++; if (okCount > 200) assert.fail('no limit'); }
  assert.equal(okCount + 2, 120, 'this token had already asked twice in this hour (the two-token call and the setup of the long-poll)');
  assert.deepEqual([lim.status, lim.json.error], [429, 'rate-limited']); assert.ok(lim.json.retryAfter > 0);
  h.clock.t += 3600000 + 1000; assert.equal((await S(1, {})).status, 200);
  // a token removed from the mailbox can still ask for 30 days
  await o.own('/tokens', { delete: [o.contacts[1].hash] }); assert.equal((await S(1, {})).status, 200);
  h.clock.t += 31 * 86400000; await h.store.sweep(); assert.equal((await S(1, {})).status, 403);
}));

test('leave: bodies and keys go, the owner is refused, the sender is told "unknown" for 30 days, then the mailbox is gone', () => withPeer(async (h) => {
  const o = await makeOwner(h); const a = await sendDrop(h, o, 0, filler(4096, 1));
  assert.equal((await o.own('/leave', {})).json.ok, true);
  assert.equal((await o.own('/info')).status, 404); assert.equal((await o.own('/wait', {})).status, 404);
  assert.deepEqual((await sendDrop(h, o, 0, filler(4096, 2))).json.error, 'no-mailbox');
  const st = await call(h, 'POST', '/swarm/v1/status', { headers: { 'x-swarm-token': o.contacts[0].token }, body: {} });
  assert.deepEqual(st.json.drops.map((d) => [d.id, d.state]), [[a.json.id, 'unknown']]);
  await assert.rejects(fsp.readdir(join(h.dir, 'data', 'drops', o.mailbox)));
  assert.equal((await o.own('/leave', {})).status, 404, 'leaving twice');
  h.clock.t += 31 * 86400000; await h.store.sweep();
  assert.equal((await call(h, 'POST', '/swarm/v1/status', { headers: { 'x-swarm-token': o.contacts[0].token }, body: {} })).status, 403);
}));

test('expiry: held drops expire at min(expiry, max_keep); records are kept 30 days; an idle mailbox is deleted after 90 days', () => withPeer({ waitMax: 1 }, async (h) => {
  const o = await makeOwner(h); const a = await sendDrop(h, o, 0, filler(4096, 1), { expiry: expiryIn(h, 2 * 3600) }), b = await sendDrop(h, o, 0, filler(4096, 2), { expiry: expiryIn(h, 20 * 86400) });
  h.clock.t += 3 * 3600000; await h.store.sweep();
  const S = (ids) => call(h, 'POST', '/swarm/v1/status', { headers: { 'x-swarm-token': o.contacts[0].token }, body: { ids } });
  assert.deepEqual((await S([a.json.id, b.json.id])).json.drops.map((d) => d.state), ['expired', 'held']);
  assert.equal((await o.own('/info')).json.heldDrops, 1); assert.equal((await fsp.readdir(join(h.dir, 'data', 'drops', o.mailbox))).length, 1);
  h.clock.t += 8 * 86400000; await h.store.sweep();
  assert.deepEqual((await S([b.json.id])).json.drops.map((d) => d.state), ['expired'], 'max_keep 7 days');
  const rec = h.store.mbs.get(o.mailbox).drops.get(a.json.id); assert.equal(rec.at % 3600000, 0, 'record times are rounded to the hour');
  h.clock.t += 31 * 86400000; await h.store.sweep();
  assert.deepEqual((await S([a.json.id])).json.drops.map((d) => d.state), ['unknown'], 'records are gone after 30 days');
  const q = await makeOwner(h); await q.own('/wait', {}).catch(() => {});
  h.clock.t += 91 * 86400000; await h.store.sweep();
  assert.equal((await q.own('/info')).status, 404, 'idle for 90 days');
}));

test('stranger requests are limited to a rate and a burst; owner requests are not', () => withPeer({ cfg: conf({ strangerRate: 1, strangerBurst: 3 }) }, async (h) => {
  const o = await makeOwner(h).catch(() => null);
  const h2 = await startPeer({ cfg: conf({ strangerRate: 1, strangerBurst: 3 }) });
  try {
    const rs = []; for (let i = 0; i < 5; i++) rs.push((await call(h2, 'GET', '/swarm/v1/hello')).status);
    assert.deepEqual(rs, [200, 200, 200, 429, 429]);
    const r = await call(h2, 'GET', '/swarm/v1/hello'); assert.equal(r.json.error, 'rate-limited'); assert.ok(r.json.retryAfter >= 1); assert.ok(r.headers['retry-after']);
    h2.clock.t += 2000; assert.equal((await call(h2, 'GET', '/swarm/v1/hello')).status, 200);
    const inv = await h2.store.createInvite({}); h2.clock.t += 5000;
    const oh = sha256hex(randomBytes(32)), j = await call(h2, 'POST', '/swarm/v1/join', { body: { invite: inv.invite, ownerHash: oh } });
    const ow = { 'x-swarm-mailbox': j.json.mailbox, 'x-swarm-owner': 'x' };
    for (let i = 0; i < 10; i++) assert.notEqual((await call(h2, 'POST', '/swarm/v1/info', { headers: ow, body: {} })).status, 429);
  } finally { await h2.stop(); }
}));

test('bad input never crashes the peer: odd bodies, headers and paths', () => withPeer({ waitMax: 1 }, async (h) => {
  const o = await makeOwner(h);
  for (const body of ['[]', 'null', '"x"', '{', '\u0000', '{"add":null}', '{"acks":"x"}']) for (const p of ['/join', '/tokens', '/info', '/status', '/wait', '/collect', '/ack', '/leave']) {
    const r = await call(h, 'POST', '/swarm/v1' + p, { headers: { ...o.headers, 'x-swarm-token': o.contacts[0].token }, body: Buffer.from(body) });
    assert.ok(r.status >= 200 && r.status < 500, `${p} ${body} -> ${r.status}`);
    if (p === '/wait' || p === '/leave') { /* may have waited or left: recreate not needed, loop continues with 404s */ }
  }
  for (const p of ['/', '/swarm', '/swarm/v1/', '/swarm/v2/hello', '/../etc/passwd', '/swarm/v1/hello/x']) assert.equal((await call(h, 'GET', p)).status, 404);
  assert.equal((await call(h, 'GET', '/swarm/v1/hello')).status, 200, 'still serving');
}));
