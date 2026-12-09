// The operator's tool (bin/mailbox-peer.mjs) against a running peer's admin socket: every command, its output, its exit codes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import fsp from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { startPeer, makeOwner, sendDrop, filler, conf } from './helpers.mjs';
import { createAdmin } from '../lib/admin.mjs';

const TOOL = fileURLToPath(new URL('../bin/mailbox-peer.mjs', import.meta.url));
const run = (sock, ...args) => new Promise((ok) => execFile(process.execPath, [TOOL, ...(sock ? ['--admin-socket', sock] : []), ...args], { timeout: 20000 },
  (err, stdout, stderr) => ok({ code: err ? (err.code ?? 1) : 0, out: stdout, err: stderr })));

async function withTool(fn, cfgOver = { mode: "invite" }) {
  const h = await startPeer({ cfg: conf(cfgOver), clock: { t: Date.now() } });
  const admin = createAdmin({ store: h.store, cfg: h.cfg, counters: h.peer.counters });
  const sock = join(h.dir, 'admin.sock');
  await new Promise((ok) => admin.listen(sock, ok));
  try { await fn(h, sock); } finally { admin.close(); await h.stop(); await fsp.rm(h.dir, { recursive: true, force: true }); }
}

test('status and stats: readable text, and --json gives the counters', { timeout: 60000 }, () => withTool(async (h, sock) => {
  const o = await makeOwner(h); await sendDrop(h, o, 0, filler(4096));
  let r = await run(sock, 'status');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /mode\s+invite/); assert.match(r.out, /mailboxes\s+1/); assert.match(r.out, /held drops\s+1 /); assert.match(r.out, /file slots free/);
  r = await run(sock, 'status', '--json');
  const j = JSON.parse(r.out); assert.equal(j.mailboxes, 1); assert.equal(j.heldDrops, 1); assert.ok(j.space.freeFileSlots > 0); assert.equal(typeof j.requests, 'number');
  r = await run(sock, 'stats');
  assert.equal(r.code, 0); assert.match(r.out, new RegExp(o.mailbox.slice(0, 8) + '\\s+1 held'));
  assert.ok(!r.out.includes(o.mailbox), 'only the first 8 characters of a mailbox ID are shown');
  r = await run(sock, '--json', 'stats'); assert.equal(JSON.parse(r.out).mailboxList.length, 1, 'a flag before the command is fine');
}));

test('invites: create (with label and days), list, revoke; a revoked invite no longer joins', { timeout: 60000 }, () => withTool(async (h, sock) => {
  let r = await run(sock, 'invite', 'create', '--label', 'for Ana', '--days', '3', '--json');
  assert.equal(r.code, 0, r.err);
  const inv = JSON.parse(r.out); assert.match(inv.invite, /^[0-9a-f]{32}$/); assert.match(inv.id, /^[0-9a-f]{8}$/);
  const days = (inv.expires * 1000 - Date.now()) / 86400000; assert.ok(days > 2.9 && days < 3.1, `expires in ${days} days`);
  r = await run(sock, 'invite', 'create'); assert.equal(r.code, 0); assert.match(r.out, /^invite\s+[0-9a-f]{32}$/m); assert.match(r.out, /works once/);
  r = await run(sock, 'invite', 'list');
  assert.equal(r.code, 0); assert.match(r.out, new RegExp(`${inv.id}\\s+open\\s+expires .*for Ana`)); assert.equal(r.out.trim().split('\n').length, 2);
  r = await run(sock, 'invite', 'revoke', inv.id); assert.equal(r.code, 0); assert.equal(r.out.trim(), 'done');
  r = await run(sock, 'invite', 'list', '--json'); assert.ok(!JSON.parse(r.out).invites.some((i) => i.id === inv.id));
  await assert.rejects(h.store.join(inv.invite, 'a'.repeat(64)), (e) => e.code === 'invite-unknown');
  r = await run(sock, 'invite', 'revoke', inv.id); assert.equal(r.code, 1); assert.match(r.err, /no invite with that ID/);
  r = await run(sock, 'invite', 'revoke', 'ab'); assert.equal(r.code, 1, 'fewer than 4 characters never match');
}));

test('invites: a used invite is listed as used; private mode keeps no labels', { timeout: 60000 }, async () => {
  await withTool(async (h, sock) => {
    await makeOwner(h);
    const r = await run(sock, 'invite', 'list'); assert.match(r.out, /used/);
  });
  await withTool(async (h, sock) => {
    await run(sock, 'invite', 'create', '--label', 'secret name');
    const r = await run(sock, 'invite', 'list', '--json'); assert.equal(JSON.parse(r.out).invites[0].label, '');
  }, { mode: 'private' });
});

test('mailbox delete: needs --yes and says what would go; then deletes the mailbox and its drops', { timeout: 60000 }, () => withTool(async (h, sock) => {
  const o = await makeOwner(h); await sendDrop(h, o, 0, filler(4096)); await sendDrop(h, o, 0, filler(4096, 2));
  const id = o.mailbox.slice(0, 8);
  let r = await run(sock, 'mailbox', 'delete', id);
  assert.equal(r.code, 2); assert.match(r.err, new RegExp(`deletes mailbox ${id} and its 2 held drops.*--yes`));
  assert.equal(h.store.stats().mailboxes, 1, 'nothing deleted without --yes');
  r = await run(sock, 'mailbox', 'delete', 'zzzz'); assert.equal(r.code, 1); assert.match(r.err, /no mailbox with that ID/);
  r = await run(sock, 'mailbox', 'delete', id.slice(0, 3), '--yes'); assert.equal(r.code, 1, 'fewer than 4 characters never match');
  r = await run(sock, 'mailbox', 'delete', id, '--yes'); assert.equal(r.code, 0, r.err);
  assert.equal(h.store.stats().mailboxes, 0); assert.equal(h.store.stats().heldDrops, 0);
  await assert.rejects(fsp.access(join(h.store.dir, 'drops', o.mailbox)));
  r = await run(sock, 'mailbox', 'delete', id, '--yes'); assert.equal(r.code, 1);
}));

test('wrong usage exits 2 and prints the usage; an unreachable peer exits 1 with the socket path', { timeout: 60000 }, () => withTool(async (h, sock) => {
  for (const args of [[], ['nonsense'], ['invite'], ['invite', 'create', '--days', '0'], ['invite', 'create', '--days', '31'], ['invite', 'create', '--days', 'x'],
    ['invite', 'create', '--days'], ['status', 'extra'], ['status', '--bogus'], ['mailbox', 'delete']]) {
    const r = await run(sock, ...args); assert.equal(r.code, 2, args.join(' ')); assert.match(r.err, /usage: mailbox-peer/, args.join(' '));
  }
  assert.equal((await run(sock, '--help')).code, 0);
  const gone = join(h.dir, 'nothing.sock');
  const r = await run(gone, 'status'); assert.equal(r.code, 1); assert.match(r.err, new RegExp(`cannot reach the peer at ${gone.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  const e = await new Promise((ok) => execFile(process.execPath, [TOOL, 'status'], { env: { ...process.env, MAILBOX_PEER_ADMIN: sock } }, (err, out) => ok({ err, out })));
  assert.equal(e.err, null, 'MAILBOX_PEER_ADMIN is used when there is no --admin-socket'); assert.match(e.out, /mailboxes/);
}));

test('the admin socket answers unknown paths 404 and bad JSON 400, and the tool shows the error', { timeout: 60000 }, () => withTool(async (h, sock) => {
  const http = await import('node:http');
  const req = (method, path, body) => new Promise((ok) => { const r = http.request({ socketPath: sock, method, path }, (res) => { let b = ''; res.on('data', (d) => b += d); res.on('end', () => ok({ s: res.statusCode, b: JSON.parse(b) })); }); r.end(body); });
  assert.deepEqual(await req('GET', '/admin/nothing'), { s: 404, b: { error: 'not-found' } });
  assert.deepEqual(await req('POST', '/admin/invite-revoke', '{nope'), { s: 400, b: { error: 'bad-request' } });
  assert.equal((await req('GET', '/swarm/v1/hello')).s, 404, 'the admin socket serves no peer requests');
}));
