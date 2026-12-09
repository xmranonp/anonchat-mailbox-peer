// Real-network test of the peer, as an owner and a sender. Over anon:
//   node tools/realnet.mjs --host ADDR.anyone --socks 127.0.0.1:9150 --invite HEX [--state realnet-state.json] [--lib ../mailbox-peer/lib] [--leave]
// Locally (no network):   node tools/realnet.mjs --unix /path/peer.sock --invite HEX
// Needs `socks-proxy-agent` for the network mode (it is in the netcheck folder: run from there, or npm install it here).
import http from 'node:http';
import fs from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const arg = (k, d = null) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const host = arg('--host'), socks = arg('--socks', '127.0.0.1:9150'), unix = arg('--unix'), invite = arg('--invite'), stateFile = arg('--state', 'realnet-state.json');
const LIB = resolve(arg('--lib', resolve(dirname(fileURLToPath(import.meta.url)), '../lib')));
if ((!host && !unix) || !invite) { console.error('usage: --host ADDR.anyone --socks HOST:PORT --invite HEX   (or --unix SOCKET)'); process.exit(2); }
const L = (f) => import(pathToFileURL(resolve(LIB, f)).href);
const { generateKeyPair } = await L('hpke.mjs');
const { sealDrop, openDrop, kidOf, sha256hex, b64u } = await L('seal.mjs');
let SocksProxyAgent; if (!unix) ({ SocksProxyAgent } = await import('socks-proxy-agent'));
const peerAddress = (host || 'p'.repeat(56) + '.anyone').toLowerCase(), run = randomBytes(3).toString('hex');
const agents = {}; const ag = (purpose) => unix ? undefined : (agents[purpose] ||= new SocksProxyAgent(`socks5h://${purpose}-${run}:x@${socks}`, { keepAlive: true, timeout: 0 }));

const rq = (purpose, method, path, { headers = {}, body, timeout = 120000 } = {}) => new Promise((ok, bad) => {
  const data = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)); const t0 = Date.now();
  const r = http.request({ ...(unix ? { socketPath: unix } : { host, port: 80 }), method, path: '/swarm/v1' + path, agent: ag(purpose), timeout, headers: { ...(data ? { 'content-length': data.length } : {}), ...headers } }, (res) => {
    const c = []; res.on('data', (x) => c.push(x));
    res.on('end', () => { const buf = Buffer.concat(c); let json = null; if ((res.headers['content-type'] || '').startsWith('application/json')) { try { json = JSON.parse(buf.toString()); } catch { /* */ } } ok({ status: res.statusCode, json, buf, headers: res.headers, ms: Date.now() - t0 }); });
  });
  r.on('timeout', () => r.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }))); r.on('error', (e) => bad(Object.assign(e, { ms: Date.now() - t0 }))); r.end(data);
});
const results = []; const timings = [];
const step = async (name, fn) => {
  const t0 = Date.now();
  try { const d = await fn(); const ms = Date.now() - t0; results.push(true); timings.push([name, ms]); console.log(`PASS  ${name}  (${ms} ms${d ? ', ' + d : ''})`); }
  catch (e) { results.push(false); console.log(`FAIL  ${name}  (${e.message}${e.code ? ' ' + e.code : ''})`); }
};
const ok = (c, m) => { if (!c) throw new Error(m); };
const parseFrame = (buf) => { const n = buf.readUInt32BE(0), head = JSON.parse(buf.subarray(4, 4 + n)); return { head, body: (e) => buf.subarray(4 + n + e.offset, 4 + n + e.offset + e.size) }; };

// state: the owner's secret and key survive between runs, so a second run with the same invite also tests the idempotent join
let st = {}; try { st = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* new */ }
const me = (st[invite] ||= (() => { const k = generateKeyPair(); return { secret: randomBytes(32).toString('hex'), sk: k.sk.toString('hex'), pk: k.pk.toString('hex'), tokens: [randomBytes(32).toString('hex'), randomBytes(32).toString('hex')] }; })());
fs.writeFileSync(stateFile, JSON.stringify(st), { mode: 0o600 });
const secret = Buffer.from(me.secret, 'hex'), sk = Buffer.from(me.sk, 'hex'), pk = Buffer.from(me.pk, 'hex'), kid = kidOf(peerAddress, pk);
const tokens = me.tokens.map((h) => { const raw = Buffer.from(h, 'hex'); return { token: b64u(raw), hash: sha256hex(raw) }; });
let mailbox, ownerHeaders; const expiry = () => Math.ceil((Date.now() / 1000 + 86400) / 3600) * 3600;
const owner = (path, body = {}, purpose = 'swarm-owner') => rq(purpose, 'POST', path, { headers: ownerHeaders, body });
const drop = (ti, env, purpose = 'swarm-drop', ex = expiry()) => { const d = sealDrop({ env, peerAddress, pk, expiry: ex }); return rq(purpose, 'POST', '/drop', { headers: { 'x-swarm-token': tokens[ti].token, 'x-swarm-kid': d.kid, 'x-swarm-expiry': String(ex) }, body: d.body }).then((r) => ({ ...r, sent: env, ex, size: d.size })); };
const blob = (n) => ({ type: 'file', name: 'photo.jpg', data: randomBytes(n).toString('base64') });

console.log(`peer ${peerAddress}  ${unix ? '(local socket)' : 'via ' + socks}\n`);
await step('hello', async () => { const r = await rq('swarm-drop', 'GET', '/hello'); ok(r.status === 200 && r.json.versions.includes('1.0'), `status ${r.status}`); return `max keep ${r.json.maxKeep / 86400} d, quota ${(r.json.limits.mailboxQuota / 1048576) | 0} MiB`; });
await step('join with the invite (a repeat with the same key returns the same mailbox)', async () => {
  const r = await rq('swarm-owner', 'POST', '/join', { body: { invite, ownerHash: sha256hex(secret) } }); ok(r.status === 200, `status ${r.status} ${JSON.stringify(r.json)}`);
  mailbox = r.json.mailbox; ownerHeaders = { 'x-swarm-mailbox': mailbox, 'x-swarm-owner': b64u(secret) };
});
if (!mailbox) { console.log('\ncannot go on without a mailbox'); process.exit(1); }
await step('register two tokens and the seal key', async () => { const r = await owner('/tokens', { replace: tokens.map((t) => t.hash), kids: [kid] }); ok(r.status === 200 && r.json.tokens === 2, JSON.stringify(r.json)); });
const sent = [];
await step('sender drops a text (4 KiB step)', async () => { const r = await drop(0, { type: 'msg', text: 'hello over anon ' + run }); ok(r.status === 202 && r.json.state === 'held', `status ${r.status} ${JSON.stringify(r.json)}`); sent.push(r); return `size ${r.size}`; });
await step('sender drops 30 KB (64 KiB step)', async () => { const r = await drop(0, blob(30000)); ok(r.status === 202, `status ${r.status}`); sent.push(r); return `size ${r.size}`; });
await step('sender drops a 1.5 MB photo (1.5 MiB step)', async () => { const r = await drop(1, blob(1100000)); ok(r.status === 202, `status ${r.status}`); sent.push(r); return `size ${r.size}`; });
await step('the same drop sent again is harmless (same id)', async () => { const d = sealDrop({ env: sent[0].sent, peerAddress, pk, expiry: sent[0].ex }); /* a new seal has new randomness: a different body, so a new drop; the repeat needs the same bytes */
  const body = d.body; const h = { 'x-swarm-token': tokens[0].token, 'x-swarm-kid': d.kid, 'x-swarm-expiry': String(sent[0].ex) };
  const a = await rq('swarm-drop', 'POST', '/drop', { headers: h, body }), b = await rq('swarm-drop', 'POST', '/drop', { headers: h, body });
  ok(a.status === 202 && b.status === 202 && a.json.id === b.json.id, `${a.status} ${b.status}`); sent.push({ ...a, sent: sent[0].sent, ex: sent[0].ex }); });
await step('sender asks for the status of its drops', async () => { const r = await rq('swarm-status', 'POST', '/status', { headers: { 'x-swarm-token': tokens[0].token }, body: {} }); const mine = r.json.drops.filter((d) => sent.some((x) => x.json.id === d.id)); ok(r.status === 200 && mine.length >= 2 && mine.every((d) => d.state === 'held'), JSON.stringify(r.json)); return `${mine.length} held`; });
await step('owner info: 4 drops held', async () => { const r = await owner('/info'); ok(r.status === 200 && r.json.heldDrops === 4, JSON.stringify(r.json)); return `${r.json.heldBytes} bytes`; });
await step('wait 15 s (the owner is offline)', async () => { await new Promise((r) => setTimeout(r, 15000)); });
let cursor;
await step('owner comes online and collects everything, opens every drop', async () => {
  const r = await owner('/collect', {}); ok(r.status === 200, `status ${r.status}`); const f = parseFrame(r.buf); ok(f.head.drops.length === 4, `${f.head.drops.length} drops`); ok(!f.head.more, 'more');
  for (const e of f.head.drops) { const env = openDrop({ body: f.body(e), peerAddress, sk, pk, expiry: e.expiry }); const s = sent.find((x) => x.json.id === e.id); ok(s && JSON.stringify(env) === JSON.stringify(s.sent), 'envelope differs for ' + e.id.slice(0, 6)); }
  cursor = f.head.cursor; globalThis.collected = f.head.drops.map((d) => d.id); return `${(r.buf.length / 1048576).toFixed(2)} MiB`;
});
await step('owner acknowledges them; nothing is held; the sender sees "collected"', async () => {
  const a = await owner('/ack', { acks: globalThis.collected.map((id) => ({ id, result: 'stored' })) }); ok(a.status === 200, `ack ${a.status}`);
  const i = await owner('/info'); ok(i.json.heldDrops === 0, `held ${i.json.heldDrops}`);
  const s = await rq('swarm-status', 'POST', '/status', { headers: { 'x-swarm-token': tokens[0].token }, body: {} }); ok(s.json.drops.filter((d) => globalThis.collected.includes(d.id)).every((d) => d.state === 'collected'), JSON.stringify(s.json.drops.map((d) => d.state)));
});
await step('live path: the owner waits, a drop arrives, the wait answers at once', async () => {
  const w = owner('/wait', { cursor }, 'swarm-wait'); await new Promise((r) => setTimeout(r, 3000));
  const t0 = Date.now(); const d = await drop(0, { type: 'msg', text: 'live ' + run }); ok(d.status === 202, `drop ${d.status}`); const dropMs = Date.now() - t0;
  const r = await w; const f = parseFrame(r.buf); ok(f.head.drops.length === 1, `${f.head.drops.length} drops`);
  const env = openDrop({ body: f.body(f.head.drops[0]), peerAddress, sk, pk, expiry: f.head.drops[0].expiry }); ok(env.text === 'live ' + run, 'wrong text');
  await owner('/ack', { acks: [{ id: f.head.drops[0].id, result: 'stored' }] });
  return `sender saw 202 after ${dropMs} ms; owner got it ${Date.now() - t0} ms after the drop started`;
});
await step('refusals over the network: unknown token 403, unknown kid 409, expired 410, bad size 400', async () => {
  const d = sealDrop({ env: { a: 1 }, peerAddress, pk, expiry: expiry() }), h = { 'x-swarm-token': tokens[0].token, 'x-swarm-kid': d.kid, 'x-swarm-expiry': String(expiry()) };
  const s = [(await rq('swarm-drop', 'POST', '/drop', { headers: { ...h, 'x-swarm-token': b64u(randomBytes(32)) }, body: d.body })).status,
    (await rq('swarm-drop', 'POST', '/drop', { headers: { ...h, 'x-swarm-kid': '00'.repeat(8) }, body: d.body })).status,
    (await rq('swarm-drop', 'POST', '/drop', { headers: { ...h, 'x-swarm-expiry': String(Math.floor(Date.now() / 3600000) * 3600 - 7200) }, body: d.body })).status,
    (await rq('swarm-drop', 'POST', '/drop', { headers: h, body: Buffer.alloc(5000) })).status];
  ok(JSON.stringify(s) === '[403,409,410,400]', JSON.stringify(s)); return s.join(' ');
});
if (process.argv.includes('--leave')) await step('leave: the mailbox is removed', async () => { const r = await owner('/leave'); ok(r.status === 200, `status ${r.status}`); const i = await owner('/info'); ok(i.status === 404, `info after leave ${i.status}`); delete st[invite]; fs.writeFileSync(stateFile, JSON.stringify(st), { mode: 0o600 }); });
for (const a of Object.values(agents)) a.destroy();
const bad = results.filter((x) => !x).length; console.log(`\n${results.length - bad} passed, ${bad} failed`); process.exit(bad ? 1 : 0);
