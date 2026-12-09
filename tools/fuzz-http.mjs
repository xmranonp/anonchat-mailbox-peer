// Fuzzing the peer's HTTP interface. A real peer (same code as in production) runs in this process on a unix socket; the
// fuzzer sends a seeded mix of malformed, mutated, oversized, cut-off and concurrent requests, and after every batch checks:
//   - no answer 500 (an unexpected exception inside the peer) and no uncaught exception or unhandled rejection;
//   - the store's invariants (quotas, budget, files against records: test/helpers.mjs checkInvariants);
//   - the peer still answers hello within 1 s; open files, live waits, timers and memory don't keep growing.
// Usage: node tools/fuzz-http.mjs [--seed N] [--rounds N] [--batch N]       (a failure prints the seed and the request that caused it)
import net from 'node:net';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { startPeer, call, makeOwner, sendDrop, expiryIn, filler, checkInvariants, conf } from '../test/helpers.mjs';
import { STEPS } from '../lib/seal.mjs';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? Number(process.argv[i + 1]) : d; };
const SEED = arg('--seed', Date.now() % 1e9), ROUNDS = arg('--rounds', 40), BATCH = arg('--batch', 250);
let s = SEED >>> 0; const rnd = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = (a) => a[Math.floor(rnd() * a.length)], int = (n) => Math.floor(rnd() * n);
const problems = []; const fail = (what, ctx) => { problems.push({ what, ctx }); console.log('PROBLEM', what, JSON.stringify(ctx).slice(0, 400)); };
process.on('uncaughtException', (e) => fail('uncaught exception: ' + (e.stack || e).toString().split('\n').slice(0, 3).join(' | '), {}));
process.on('unhandledRejection', (e) => fail('unhandled rejection: ' + (e && e.stack || e).toString().split('\n').slice(0, 3).join(' | '), {}));

// ---- values that break parsers ----
const weird = () => pick([undefined, null, true, false, 0, -1, 1.5, NaN, 1e308, -1e308, 2 ** 53 + 1, '', ' ', '0', '-1', '1e3', '0x10', 'NaN', 'Infinity',
  'a'.repeat(int(5000)), '\u0000', '\ud800', '💥'.repeat(int(50)), '../../etc/passwd', '%00', '<script>', [], [1, 2], {}, { a: 1 }, { __proto__: { x: 1 } },
  JSON.parse('{"__proto__":{"polluted":1}}'), { constructor: { prototype: { polluted: 1 } } }, 'f'.repeat(32), 'f'.repeat(64), 'F'.repeat(64), 'g'.repeat(64),
  randomBytes(int(40)).toString('hex'), randomBytes(int(40)).toString('base64url'), Array(int(3000)).fill('a'.repeat(64)), Array(int(1200)).fill({ id: 'f'.repeat(32), result: 'stored' })]);
const mutate = (obj) => { const o = JSON.parse(JSON.stringify(obj ?? {})); const keys = Object.keys(o); const n = 1 + int(3);
  for (let i = 0; i < n; i++) { const r = rnd(); if (r < 0.4 && keys.length) o[pick(keys)] = weird(); else if (r < 0.6 && keys.length) delete o[pick(keys)]; else o[pick(['ids', 'acks', 'cursor', 'wait', 'since', 'add', 'delete', 'replace', 'kids', 'invite', 'ownerHash', '__proto__', 'x'])] = weird(); }
  return o; };
const paths = ['/swarm/v1/hello', '/swarm/v1/join', '/swarm/v1/tokens', '/swarm/v1/info', '/swarm/v1/drop', '/swarm/v1/status', '/swarm/v1/wait', '/swarm/v1/collect', '/swarm/v1/ack', '/swarm/v1/leave'];

// ---- raw requests (malformed HTTP, cut-off bodies, slow senders) ----
function raw(sock, text, { closeAfter = 300 } = {}) {
  return new Promise((ok) => { const c = net.connect(sock); let got = ''; c.on('data', (d) => { got += d.toString('latin1'); }); c.on('error', () => {}); c.on('close', () => ok(got));
    c.on('connect', () => { c.write(text); setTimeout(() => c.destroy(), closeAfter); }); });
}

async function main() {
  const h = await startPeer({ cfg: conf({ mailboxQuota: 8 * 1024 * 1024, diskBudget: 64 * 1024 * 1024, maxMailboxes: 6, strangerRate: 1e6, strangerBurst: 1e6 }), waitMax: 1 });
  const owners = [await makeOwner(h, { contacts: 3 }), await makeOwner(h, { contacts: 2 })];
  const fds0 = fs.readdirSync('/proc/self/fd').length, rss0 = process.memoryUsage().rss;
  const sizes = STEPS.filter((x) => x <= 2 * 1024 * 1024);
  const kinds = {
    async valid() { const o = pick(owners); const r = await sendDrop(h, o, int(o.contacts.length), filler(pick(sizes), int(256))); return { r, ctx: { kind: 'valid drop', status: r.status } }; },
    async ownerMutated() { const o = pick(owners), p = pick(['/tokens', '/info', '/wait', '/collect', '/ack', '/status']); const body = mutate(pick([{ cursor: '0' }, { ids: ['f'.repeat(32)] }, { acks: [{ id: 'f'.repeat(32), result: 'stored' }] }, { add: [] }, { kids: [o.kid] }, { wait: 0 }]));
      const headers = rnd() < 0.8 ? o.headers : mutate(o.headers);
      const r = await call(h, 'POST', '/swarm/v1' + p, { headers: Object.fromEntries(Object.entries(headers).filter(([, v]) => typeof v === 'string' || typeof v === 'number').map(([k, v]) => [k, String(v).replace(/[^\x20-\x7e]/g, '')])), body }).catch((e) => ({ status: 'neterr', e: e.code }));
      return { r, ctx: { kind: 'owner mutated', p, body: JSON.stringify(body).slice(0, 200) } }; },
    async strangerMutated() { const p = pick(paths); const body = rnd() < 0.3 ? Buffer.from(randomBytes(int(2000))) : mutate({ invite: 'f'.repeat(32), ownerHash: 'f'.repeat(64) });
      const headers = {}; for (const k of ['x-swarm-token', 'x-swarm-kid', 'x-swarm-expiry', 'x-swarm-mailbox', 'x-swarm-owner']) if (rnd() < 0.4) headers[k] = String(weird() ?? '').replace(/[^\x20-\x7e]/g, '').slice(0, 2000);
      const r = await call(h, pick(['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'HEAD']), p + pick(['', '?x=1', '/', '%2e%2e', '#a']), { headers, body }).catch((e) => ({ status: 'neterr', e: e.code }));
      return { r, ctx: { kind: 'stranger mutated', p, headers } }; },
    async dropMutated() { const o = pick(owners), ci = int(o.contacts.length); const size = pick([...sizes, 0, 1, 4095, 4097, 3 * 1024 * 1024]);
      const hd = { 'x-swarm-token': o.contacts[ci].token, 'x-swarm-kid': o.kid, 'x-swarm-expiry': String(expiryIn(h, 86400)) }; const k = pick(Object.keys(hd)); if (rnd() < 0.7) hd[k] = String(weird() ?? '').replace(/[^\x20-\x7e]/g, '').slice(0, 300);
      const r = await call(h, 'POST', '/swarm/v1/drop', { headers: hd, body: filler(size) }).catch((e) => ({ status: 'neterr', e: e.code })); return { r, ctx: { kind: 'drop mutated', k, v: hd[k], size } }; },
    async rawHttp() { const o = pick(owners), tok = o.contacts[0].token;
      const text = pick([
        `POST /swarm/v1/drop HTTP/1.1\r\nHost: x\r\nx-swarm-token: ${tok}\r\nx-swarm-kid: ${o.kid}\r\nx-swarm-expiry: ${expiryIn(h, 86400)}\r\nContent-Length: 65536\r\n\r\n` + 'a'.repeat(int(60000)),   // body cut off
        `POST /swarm/v1/drop HTTP/1.1\r\nHost: x\r\nx-swarm-token: ${tok}\r\nx-swarm-kid: ${o.kid}\r\nx-swarm-expiry: ${expiryIn(h, 86400)}\r\nTransfer-Encoding: chunked\r\n\r\n10\r\n0123456789abcdef\r\n0\r\n\r\n`,
        `POST /swarm/v1/drop HTTP/1.1\r\nHost: x\r\nx-swarm-token: ${tok}\r\nx-swarm-token: ${owners[1].contacts[0].token}\r\nx-swarm-kid: ${o.kid}\r\nx-swarm-expiry: ${expiryIn(h, 86400)}\r\nContent-Length: 4096\r\n\r\n` + 'b'.repeat(4096),   // two tokens
        `POST /swarm/v1/drop HTTP/1.1\r\nHost: x\r\nx-swarm-token: ${tok}\r\nx-swarm-kid: ${o.kid}\r\nx-swarm-expiry: ${expiryIn(h, 86400)}\r\nContent-Length: 4096\r\nContent-Length: 8192\r\n\r\n` + 'c'.repeat(4096),
        `POST /swarm/v1/wait HTTP/1.1\r\nHost: x\r\nx-swarm-mailbox: ${o.mailbox}\r\nx-swarm-owner: ${o.headers['x-swarm-owner']}\r\nContent-Length: 50\r\n\r\n{"cursor":`,   // JSON cut off
        `POST /swarm/v1/collect HTTP/1.1\r\nHost: x\r\nx-swarm-mailbox: ${o.mailbox}\r\nx-swarm-owner: ${o.headers['x-swarm-owner']}\r\nContent-Length: 2000000\r\n\r\n{"ids":[` + '"x",'.repeat(int(20000)),
        'GET / HTTP/1.1\r\n' + 'X: ' + 'a'.repeat(int(20000)) + '\r\n\r\n',
        randomBytes(int(4000)).toString('latin1'),
        'GET /swarm/v1/hello HTTP/1.1\r\nHost: x\r\n\r\n'.repeat(1 + int(60)),                       // pipelined
        `POST /swarm/v1/status HTTP/1.1\r\nHost: x\r\nx-swarm-token: ${Array(20).fill(tok).join(',')}\r\nContent-Length: 2\r\n\r\n{}`,
        `POST /swarm/v1/status HTTP/1.1\r\nHost: x\r\nx-swarm-token: ${tok}\r\nContent-Length: 30\r\n\r\n{"wait":50}`,               // long poll, then gone
      ]);
      const got = await raw(h.sock, text, { closeAfter: int(400) }); const m = got.match(/^HTTP\/1\.1 (\d{3})/m); return { r: { status: m ? Number(m[1]) : 'none' }, ctx: { kind: 'raw', text: text.slice(0, 160) } }; },
    async concurrentQuota() { const o = pick(owners); const big = pick(sizes.filter((x) => x >= 256 * 1024)); const n = 4 + int(12);
      const rs = await Promise.all(Array.from({ length: n }, () => sendDrop(h, o, int(o.contacts.length), filler(big, int(256))).catch((e) => ({ status: 'neterr' }))));
      return { r: { status: rs.find((x) => x.status === 500)?.status ?? 200 }, ctx: { kind: 'concurrent', n, big } }; },
    async drain() { const o = pick(owners); const c = await o.own('/collect', {}); if (c.status !== 200) return { r: c, ctx: { kind: 'drain' } };
      const n = c.buf.readUInt32BE(0), head = JSON.parse(c.buf.subarray(4, 4 + n).toString()); const acks = head.drops.map((d) => ({ id: d.id, result: pick(['stored', 'discarded']) }));
      const r = await o.own('/ack', { acks: acks.slice(0, 1000) }); return { r, ctx: { kind: 'drain', n: acks.length } }; },
    async clockJump() { h.clock.t += pick([1000, 3600e3, 86400e3, 7 * 86400e3]); return { r: { status: 200 }, ctx: { kind: 'clock' } }; },
  };
  const weights = [['valid', 12], ['ownerMutated', 20], ['strangerMutated', 20], ['dropMutated', 15], ['rawHttp', 15], ['concurrentQuota', 3], ['drain', 8], ['clockJump', 1]];
  const bag = weights.flatMap(([k, w]) => Array(w).fill(k));
  const seen = {}, codes = {}, heaps = []; let total = 0;
  for (let round = 1; round <= ROUNDS; round++) {
    const jobs = [];
    for (let i = 0; i < BATCH; i++) { const k = pick(bag); jobs.push(kinds[k]().then(({ r, ctx }) => { total++; const st = r && r.status; seen[st] = (seen[st] || 0) + 1; if (r && r.json && r.json.error && st >= 500) codes[r.json.error] = (codes[r.json.error] || 0) + 1; if (st === 500) fail('answer 500', ctx); }).catch((e) => fail('fuzzer step threw: ' + e.message, { k }))); if (jobs.length >= 24) await Promise.all(jobs.splice(0)); }
    await Promise.all(jobs);
    await new Promise((r) => setTimeout(r, 1300));                      // let long polls (1 s here) and cut connections settle
    const inv = await checkInvariants(h.store, h.dir + '/data'); if (inv.length) fail('invariants', { round, inv: inv.slice(0, 5) });
    const t0 = Date.now(), hello = await call(h, 'GET', '/swarm/v1/hello'); if (hello.status !== 200 || Date.now() - t0 > 1000) fail('hello slow or failed', { status: hello.status, ms: Date.now() - t0 });
    if (h.peer.counters.errors) fail('peer counted internal errors', { errors: h.peer.counters.errors });
    if (h.store.reservedAll !== 0 || h.store.uploads < 0) fail('reservations left after the batch', { reservedAll: h.store.reservedAll, uploads: h.store.uploads });
    const fds = fs.readdirSync('/proc/self/fd').length, waits = [...h.peer.waits.values()].reduce((n, l) => n + l.length, 0);
    global.gc?.(); const heap = process.memoryUsage().heapUsed; heaps.push(heap);
    if (round % 5 === 0 || round === ROUNDS) console.log(`round ${round}/${ROUNDS}: ${total} requests, answers ${JSON.stringify(seen)}, codes ${JSON.stringify(codes)}, fds ${fds} (start ${fds0}), live waits ${waits}, heap ${Math.round(heap / 1e6)} MB, handles ${process._getActiveHandles().length}`);
    if (fds > fds0 + 60) fail('open files keep growing', { fds, fds0 });
    if (waits > 8) fail('live waits left over', { waits });
  }
  // the live heap after a collection must level off: compare the last quarter of the rounds with the second quarter
  if (heaps.length >= 8 && global.gc) { const q = Math.floor(heaps.length / 4), avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
    const early = avg(heaps.slice(q, 2 * q)), late = avg(heaps.slice(-q)); console.log(`heap after collection: ${Math.round(early / 1e6)} MB (2nd quarter) -> ${Math.round(late / 1e6)} MB (last quarter)`);
    if (late > early * 1.25 + 5e6) fail('heap keeps growing', { early, late }); }
  global.gc?.(); const rss = process.memoryUsage().rss;
  console.log(`\nseed ${SEED}: ${total} requests, ${problems.length} problem(s); memory ${Math.round(rss0 / 1e6)} -> ${Math.round(rss / 1e6)} MB`);
  await h.stop(); process.exit(problems.length ? 1 : 0);
}
main().catch((e) => { console.log('fuzzer crashed:', e.stack); process.exit(2); });
