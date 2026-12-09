// Connections that hold resources without doing anything (found by fuzzing): a silent connection is closed, a cap keeps open files
// for drops and the journal; an owner's long wait and kept-alive connections are not affected.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import { startPeer, makeOwner, call } from './helpers.mjs';

const conns = (h) => new Promise((r) => h.peer.server.getConnections((e, n) => r(n)));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('a connection that sends nothing is closed after the first-byte limit', { timeout: 10000 }, async () => {
  const h = await startPeer({ peerOpts: { firstByteMs: 300 } });
  const t0 = Date.now(); const c = net.connect(h.sock); c.on('error', () => {});
  const closedAfter = await new Promise((r) => c.on('close', () => r(Date.now() - t0)));
  assert.ok(closedAfter >= 250 && closedAfter < 3000, `closed after ${closedAfter} ms`);
  await h.stop();
});
test('an owner\'s long wait without data, and a kept-alive connection between requests, are not cut by it', { timeout: 15000 }, async () => {
  const h = await startPeer({ peerOpts: { firstByteMs: 300 }, waitMax: 1 }); const o = await makeOwner(h);
  const agent = new http.Agent({ keepAlive: true });
  const post = (path, body) => new Promise((ok) => { const d = Buffer.from(JSON.stringify(body)); const r = http.request({ socketPath: h.sock, method: 'POST', path, agent, headers: { ...o.headers, 'content-length': d.length } }, (res) => { res.resume(); res.on('end', () => ok({ status: res.statusCode, reused: r.reusedSocket })); }); r.on('error', (e) => ok({ status: e.code })); r.end(d); });
  const t0 = Date.now(); const w = await post('/swarm/v1/wait', {});
  assert.equal(w.status, 200); assert.ok(Date.now() - t0 >= 900, 'the wait ended early');
  await wait(800);                                    // idle longer than the first-byte limit
  const again = await post('/swarm/v1/info', {});
  assert.equal(again.status, 200); assert.equal(again.reused, true, 'the kept-alive connection was closed');
  agent.destroy(); await h.stop();
});
test('connections are capped; once the silent ones are closed the peer answers again', { timeout: 15000 }, async () => {
  const h = await startPeer({ peerOpts: { firstByteMs: 400, maxConnections: 20 } });
  const silent = []; for (let i = 0; i < 40; i++) { const c = net.connect(h.sock); c.on('error', () => {}); silent.push(c); }
  await wait(150); const peak = await conns(h);
  assert.ok(peak <= 20, `${peak} connections open, cap 20`);
  await wait(900);
  const r = await call(h, 'GET', '/swarm/v1/hello'); assert.equal(r.status, 200);
  for (const c of silent) c.destroy(); await h.stop();
});
