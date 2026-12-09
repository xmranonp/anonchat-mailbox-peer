// Soak test of the mailbox peer: a sender and an owner run for hours, the owner goes offline at random, every drop must come out
// exactly once, byte for byte. Resumable (state file). Over anon:
//   node tools/soak.mjs --host ADDR.anyone --socks 127.0.0.1:9150 --invite HEX --lib ~/Downloads/mailbox-peer/lib [--hours 72] [--rate 2]
// Locally:   node tools/soak.mjs --unix /path/peer.sock --invite HEX
// Other knobs: --state soak-state.json --log soak.log --offline-every 60 --offline-min 10 --offline-max 40 (minutes)
//   --overdue-min 10 --verify-min 5 --sweep-min 60 --report-min 60 --max-inflight 6
// Run it where the machine does not sleep:  systemd-inhibit --what=sleep:idle node soak.mjs ...
import http from 'node:http';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const arg = (k, d = null) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const host = arg('--host'), socks = arg('--socks', '127.0.0.1:9150'), unix = arg('--unix'), invite = arg('--invite'), stateFile = arg('--state', 'soak-state.json'), logFile = arg('--log', 'soak.log');
const HOURS = Number(arg('--hours', 72)), RATE = Number(arg('--rate', 2)), OFF_EVERY = Number(arg('--offline-every', 60)), OFF_MIN = Number(arg('--offline-min', 10)), OFF_MAX = Number(arg('--offline-max', 40));
const OVERDUE = Number(arg('--overdue-min', 10)) * 60000, VERIFY = Number(arg('--verify-min', 5)) * 60000, SWEEP = Number(arg('--sweep-min', 60)) * 60000, REPORT = Number(arg('--report-min', 60)) * 60000, MAX_INFLIGHT = Number(arg('--max-inflight', 6));
const LIB = resolve(arg('--lib', resolve(dirname(fileURLToPath(import.meta.url)), '../lib')));
if ((!host && !unix) || !invite) { console.error('usage: --host ADDR.anyone --socks HOST:PORT --invite HEX --lib DIR   (or --unix SOCKET)'); process.exit(2); }
const L = (f) => import(pathToFileURL(resolve(LIB, f)).href);
const { generateKeyPair } = await L('hpke.mjs');
const { sealDrop, openDrop, kidOf, sha256hex, b64u } = await L('seal.mjs');
let SocksProxyAgent; if (!unix) ({ SocksProxyAgent } = await import('socks-proxy-agent'));
const peerAddress = (host || 'p'.repeat(56) + '.anyone').toLowerCase();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), expo = (mean) => -Math.log(1 - Math.random()) * mean, rnd = (a, b) => a + Math.random() * (b - a);
const pct = (a, p) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const log = (m) => { const l = `${stamp()}  ${m}`; console.log(l); try { fs.appendFileSync(logFile, l + '\n'); } catch { /* */ } };

// ---- state --------------------------------------------------------------------------------------------------------------------
let st = {}; try { st = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* new */ }
if (!st.invite) { const k = generateKeyPair(); st = { invite, startedAt: Date.now(), secret: randomBytes(32).toString('hex'), sk: k.sk.toString('hex'), pk: k.pk.toString('hex'), tokens: [randomBytes(32).toString('hex'), randomBytes(32).toString('hex')], n: 0, cursor: '0', reg: {}, c: {}, lat: [], elapsedMs: 0 }; }
else if (st.invite !== invite) { console.error(`the state file belongs to another invite (${st.invite}); use a new --state file or the same invite`); process.exit(2); }
const C = st.c; for (const k of ['sentOk', 'sentFail', 'retries', 'collected', 'dup', 'redeliv', 'mismatch', 'unexpected', 'openFail', 'overdue', 'statusBad', 'confirmed', 'windows', 'idMismatch', 'late']) C[k] ||= 0; C.err ||= {};
const save = () => { try { fs.writeFileSync(stateFile + '.tmp', JSON.stringify(st), { mode: 0o600 }); fs.renameSync(stateFile + '.tmp', stateFile); } catch (e) { log('cannot save state: ' + e.message); } };
const secret = Buffer.from(st.secret, 'hex'), sk = Buffer.from(st.sk, 'hex'), pk = Buffer.from(st.pk, 'hex'), kid = kidOf(peerAddress, pk);
const tokens = st.tokens.map((h) => { const raw = Buffer.from(h, 'hex'); return { token: b64u(raw), hash: sha256hex(raw) }; });
const countErr = (k) => { C.err[k] = (C.err[k] || 0) + 1; };

// ---- http ---------------------------------------------------------------------------------------------------------------------
const agents = {}, fails = {}, gen = {}; const inflightReqs = new Set(); let stopping = false;
const ag = (p) => unix ? undefined : (agents[p] ||= new SocksProxyAgent(`socks5h://${p}-${st.startedAt.toString(36)}-${gen[p] || 0}:x@${socks}`, { keepAlive: true, timeout: 120000 }));
const rotate = (p) => { if (unix) return; try { agents[p]?.destroy(); } catch { /* */ } delete agents[p]; gen[p] = (gen[p] || 0) + 1; };
const rq = (purpose, method, path, { headers = {}, body, timeout = 130000 } = {}) => new Promise((ok, bad) => {
  // Every way a request can end settles the promise exactly once. Two of them used to be missing and hung the owner for hours without an
  // error: an answer cut off in the middle of its body (the connection drops while 1.5 MB comes through the proxy; the request then
  // reports nothing at all) and a connection that never gets set up. So: the answer's own errors and its early close are handled, and the
  // deadline settles the promise itself instead of hoping the request reports an error.
  let hard = null, done = false;
  const fin = (f, v, failed) => { if (done) return; done = true; clearTimeout(hard); inflightReqs.delete(r); if (failed) { fails[purpose] = (fails[purpose] || 0) + 1; if (fails[purpose] >= 4) { fails[purpose] = 0; rotate(purpose); } } else fails[purpose] = 0; f(v); };
  const data = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  const r = http.request({ ...(unix ? { socketPath: unix } : { host, port: 80 }), method, path: '/swarm/v1' + path, agent: ag(purpose), timeout, headers: { ...(data ? { 'content-length': data.length } : {}), ...headers } }, (res) => {
    const c = []; res.on('data', (x) => c.push(x));
    res.on('end', () => { const buf = Buffer.concat(c); let json = null; if ((res.headers['content-type'] || '').startsWith('application/json')) { try { json = JSON.parse(buf.toString()); } catch { /* */ } } fin(ok, { status: res.statusCode, json, buf, headers: res.headers }); });
    res.on('error', (e) => fin(bad, e, true));
    res.on('close', () => { if (!res.complete) fin(bad, Object.assign(new Error('answer cut off'), { code: 'ECUT' }), true); });
  });
  inflightReqs.add(r);
  hard = setTimeout(() => { const e = Object.assign(new Error('no answer within the deadline'), { code: 'EDEADLINE' }); rotate(purpose); try { r.destroy(); } catch { /* */ } fin(bad, e, true); }, timeout + 30000);
  r.on('timeout', () => r.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
  r.on('error', (e) => fin(bad, e, true));
  r.end(data);
});
const errKey = (e) => e.code || e.message || 'error';
const ownerH = () => ({ 'x-swarm-mailbox': st.mailbox, 'x-swarm-owner': b64u(secret) });
const owner = (purpose, path, body = {}, timeout) => rq(purpose, 'POST', path, { headers: ownerH(), body, timeout });
const parseFrame = (buf) => { const n = buf.readUInt32BE(0), head = JSON.parse(buf.subarray(4, 4 + n)); return { head, body: (e) => buf.subarray(4 + n + e.offset, 4 + n + e.offset + e.size) }; };

// ---- setup --------------------------------------------------------------------------------------------------------------------
log(`soak start: peer ${peerAddress} ${unix ? '(local socket)' : 'via ' + socks}; ${HOURS} h at ${RATE} messages/min; owner offline about every ${OFF_EVERY} min for ${OFF_MIN}-${OFF_MAX} min`);
for (let i = 0; ; i++) {
  try {
    if (!st.mailbox) { const r = await rq('soak-setup', 'POST', '/join', { body: { invite, ownerHash: sha256hex(secret) } }); if (r.status !== 200) { log(`join refused: ${r.status} ${JSON.stringify(r.json)}`); process.exit(1); } st.mailbox = r.json.mailbox; save(); }
    const r = await owner('soak-setup', '/tokens', { replace: tokens.map((t) => t.hash), kids: [kid] }); if (r.status !== 200) { log(`tokens refused: ${r.status} ${JSON.stringify(r.json)}`); process.exit(1); }
    break;
  } catch (e) { log(`setup attempt ${i + 1} failed: ${errKey(e)}`); if (i >= 8) process.exit(3); /* 3, not 1: a setup that keeps failing is worth a restart; 1 means "finished, with problems" */ await sleep(15000); }
}
log(`mailbox ready (${st.mailbox.slice(0, 8)}…); registry has ${Object.keys(st.reg).length} drops from earlier runs`);

// ---- sender -------------------------------------------------------------------------------------------------------------------
let ownerOffline = false, epoch = 0, onlineSince = Date.now(), inflight = 0, skipped = 0; const runStart = Date.now(), baseElapsed = st.elapsedMs, endAt = runStart + Math.max(0, HOURS * 3600000 - baseElapsed);
const mkEnv = (n) => { const r = Math.random(); if (r < .8) return { type: 'soak', n, t: Date.now(), text: 'x'.repeat(Math.floor(rnd(20, 300))) }; if (r < .95) return { type: 'soak', n, t: Date.now(), data: randomBytes(30000).toString('base64') }; return { type: 'soak', n, t: Date.now(), data: randomBytes(1100000).toString('base64') }; };
async function sendOne() {
  const n = ++st.n, env = mkEnv(n), ti = n % 2, ex = Math.ceil((Date.now() / 1000 + 86400) / 3600) * 3600, d = sealDrop({ env, peerAddress, pk, expiry: ex });
  const reg = st.reg[n] = { h: sha256hex(JSON.stringify(env)), size: d.size, ti, s: 'attempting', t: Date.now() };
  const delays = [5000, 15000, 45000, 90000, 180000];
  for (let a = 0; a <= delays.length && !stopping; a++) {
    try {
      const r = await rq('soak-send', 'POST', '/drop', { headers: { 'x-swarm-token': tokens[ti].token, 'x-swarm-kid': d.kid, 'x-swarm-expiry': String(ex) }, body: d.body });
      if (r.status === 202) { reg.s = 'accepted'; reg.id = r.json.id; reg.tAccept = Date.now(); reg.live = !ownerOffline; reg.epoch = epoch; C.sentOk++; return; }
      countErr('drop-' + r.status + (r.json?.error ? ':' + r.json.error : ''));
      if ([400, 403, 409, 410, 413].includes(r.status)) { reg.s = 'refused'; C.sentFail++; log(`drop ${n} refused: ${r.status} ${JSON.stringify(r.json)}`); return; }
      C.retries++; await sleep(Math.max(delays[a] || 180000, (Number(r.headers['retry-after']) || 0) * 1000));
    } catch (e) { countErr('drop-' + errKey(e)); C.retries++; await sleep(delays[a] || 180000); }
  }
  if (reg.s === 'attempting') { reg.s = 'failed'; C.sentFail++; log(`drop ${n}: no answer after all tries (it may still arrive; that is counted as a late arrival)`); }
}
async function senderLoop() { while (!stopping && Date.now() < endAt) { await sleep(expo(60000 / RATE)); if (stopping || Date.now() >= endAt) break; if (inflight >= MAX_INFLIGHT) { skipped++; continue; } inflight++; sendOne().catch((e) => log('sender bug: ' + e.message)).finally(() => { inflight--; }); } }

// ---- owner --------------------------------------------------------------------------------------------------------------------
let acks = [], pendingIds = new Set(), nextOffline = Date.now() + expo(OFF_EVERY * 60000), offlineUntil = 0, lastBacklog = null;
function processDrop(e, body, fromSweep = false) {
  let env; try { env = openDrop({ body, peerAddress, sk, pk, expiry: e.expiry }); } catch (x) { C.openFail++; log(`cannot open drop ${e.id.slice(0, 8)}: ${x.message}`); return; }
  const reg = st.reg[env.n]; if (!reg) { C.unexpected++; log(`unexpected drop ${e.id.slice(0, 8)} (n=${env.n}) that this run never sent`); return; }
  if (reg.h !== sha256hex(JSON.stringify(env))) { C.mismatch++; log(`MISMATCH drop n=${env.n}: the bytes differ from what was sent`); }
  if (reg.id && reg.id !== e.id) { C.idMismatch++; log(`drop n=${env.n}: id ${e.id.slice(0, 8)} differs from the one at send time ${reg.id.slice(0, 8)}`); }
  if (reg.collectedAt) { if (reg.acked) { C.dup++; log(`DUPLICATE drop n=${env.n} came again after it was acknowledged`); } else if (!fromSweep) C.redeliv++; return; }          // a sweep may see a drop whose acknowledgement is still on its way: not a redelivery
  reg.collectedAt = Date.now(); reg.id ||= e.id; C.collected++;
  if (reg.s === 'failed' || reg.s === 'attempting') { C.late++; reg.s = 'late'; }
  if (reg.live && reg.epoch === epoch && !ownerOffline) { st.lat.push(reg.collectedAt - reg.tAccept); if (st.lat.length > 20000) st.lat.splice(0, 5000); }
  acks.push({ id: e.id, result: 'stored', n: env.n });
}
async function fetchIds() {
  for (let round = 0; round < 8 && pendingIds.size && !stopping; round++) {
    const ids = [...pendingIds].slice(0, 256), r = await owner('soak-owner', '/collect', { ids });
    if (r.status !== 200) { countErr('collect-' + r.status); throw new Error('collect ' + r.status); }
    const f = parseFrame(r.buf), got = new Set();
    for (const e of f.head.drops) { got.add(e.id); if (e.inline) processDrop(e, f.body(e)); }
    for (const id of ids) if (!got.has(id) && !f.head.more) pendingIds.delete(id); // gone from the peer (acked elsewhere or expired)
    for (const id of got) pendingIds.delete(id);
  }
}
function handleFrame(f) { for (const e of f.head.drops) { if (e.inline) processDrop(e, f.body(e)); else pendingIds.add(e.id); } }
async function ownerLoop() {
  while (!stopping) {
    const now = Date.now();
    if (!ownerOffline && now >= nextOffline && !(endAt - now < Math.min(5 * 60000, HOURS * 3600000 * 0.05))) { ownerOffline = true; epoch++; C.windows++; offlineUntil = now + rnd(OFF_MIN, OFF_MAX) * 60000; log(`owner goes offline until ${stamp().slice(11)} (${((offlineUntil - now) / 60000).toFixed(1)} min)`); }
    if (ownerOffline) { if (now < offlineUntil) { await sleep(Math.min(2000, offlineUntil - now)); continue; } ownerOffline = false; onlineSince = now; nextOffline = now + expo(OFF_EVERY * 60000); lastBacklog = { t0: now, held: Object.values(st.reg).filter((x) => x.s !== 'refused' && !x.collectedAt && x.tAccept).length }; log(`owner back online; ${lastBacklog.held} drops waiting`); }
    try {
      const sent = acks.slice();
      const r = await owner('soak-wait', '/wait', { cursor: st.cursor, acks: sent.map(({ id, result }) => ({ id, result })) }, 130000);
      if (r.status !== 200) { countErr('wait-' + r.status + (r.json?.error ? ':' + r.json.error : '')); await sleep(Math.max(5000, (Number(r.headers['retry-after']) || 0) * 1000)); continue; }
      for (const a of sent) { const g = st.reg[a.n]; if (g) g.acked = true; } acks = acks.filter((a) => !sent.includes(a));
      if (r.json) { await sleep(1000); continue; } // "superseded"
      const f = parseFrame(r.buf); handleFrame(f); st.cursor = f.head.cursor ?? st.cursor; await fetchIds();
      if (lastBacklog && lastBacklog.t0 && !pendingIds.size) { const left = Object.values(st.reg).filter((x) => x.tAccept && !x.collectedAt && x.epoch !== epoch).length; if (!left) { log(`backlog drained in ${Math.round((Date.now() - lastBacklog.t0) / 1000)} s (${lastBacklog.held} drops)`); lastBacklog = null; } }
    } catch (e) { countErr('wait-' + errKey(e)); await sleep(10000); }
  }
}

// ---- checks -------------------------------------------------------------------------------------------------------------------
async function sweep() { // everything the peer still holds, from the start: catches anything the cursor logic skipped
  try { const r = await owner('soak-owner', '/collect', { cursor: '0' }); if (r.status !== 200) { countErr('sweep-' + r.status); return; } const f = parseFrame(r.buf); let n = 0; for (const e of f.head.drops) { n++; if (e.inline) processDrop(e, f.body(e), true); } log(`sweep: the peer holds ${n} drops${f.head.more ? ' (more than one frame)' : ''}`); }
  catch (e) { countErr('sweep-' + errKey(e)); }
}
async function verify() { // the sender's view: collected drops must read "collected"
  const todo = Object.entries(st.reg).filter(([, x]) => x.acked && x.id && !x.confirmed && x.s !== 'refused').sort((a, b) => a[1].collectedAt - b[1].collectedAt);
  if (!todo.length) return; const ti = todo[0][1].ti, batch = todo.filter(([, x]) => x.ti === ti).slice(0, 64);
  try {
    const r = await rq('soak-status', 'POST', '/status', { headers: { 'x-swarm-token': tokens[ti].token }, body: { ids: batch.map(([, x]) => x.id) } });
    if (r.status !== 200) { countErr('status-' + r.status); return; }
    for (const d of r.json.drops) { const hit = batch.find(([, x]) => x.id === d.id); if (!hit) continue; if (d.state === 'collected') { hit[1].confirmed = true; C.confirmed++; } else { C.statusBad++; hit[1].confirmed = true; log(`status of drop n=${hit[0]} is "${d.state}" after the owner collected it`); } }
  } catch (e) { countErr('status-' + errKey(e)); }
}
function overdueCheck() {
  if (ownerOffline) return; const now = Date.now();
  for (const [n, x] of Object.entries(st.reg)) if (x.tAccept && !x.collectedAt && !x.overdue && now - Math.max(x.tAccept, onlineSince) > OVERDUE) { x.overdue = true; C.overdue++; log(`OVERDUE: drop n=${n} (${x.size} bytes, accepted ${Math.round((now - x.tAccept) / 60000)} min ago) has not been collected although the owner is online`); }
}
function report(final = false) {
  const inPeer = Object.values(st.reg).filter((x) => x.tAccept && !x.collectedAt).length, lat = st.lat, el = (baseElapsed + (Date.now() - runStart)) / 3600000;
  log(`${final ? 'FINAL ' : ''}${el.toFixed(2)} h  sent ${C.sentOk} (failed ${C.sentFail}, retries ${C.retries}, skipped ${skipped})  collected ${C.collected}  waiting ${inPeer}  confirmed ${C.confirmed}  | dup ${C.dup}  mismatch ${C.mismatch}  unexpected ${C.unexpected}  openFail ${C.openFail}  overdue ${C.overdue}  idMismatch ${C.idMismatch}  statusBad ${C.statusBad}  late ${C.late}  redelivered ${C.redeliv}  | offline windows ${C.windows}`);
  log(`   live latency (drop accepted to owner has it), ${lat.length} samples: median ${pct(lat, .5)} ms  p90 ${pct(lat, .9)} ms  p99 ${pct(lat, .99)} ms  max ${lat.length ? Math.max(...lat) : 0} ms   errors: ${JSON.stringify(C.err)}`);
}
const timers = [setInterval(() => { st.elapsedMs = baseElapsed + (Date.now() - runStart); save(); }, 30000), setInterval(overdueCheck, 60000), setInterval(verify, VERIFY), setInterval(sweep, SWEEP), setInterval(() => report(), REPORT)];
let finishing = false;
async function finish(why) {
  if (finishing) return; finishing = true; log(why); stopping = true; for (const t of timers) clearInterval(t); for (const r of inflightReqs) r.destroy();
  st.elapsedMs = baseElapsed + (Date.now() - runStart); save(); report(true);
  const bad = C.dup + C.mismatch + C.unexpected + C.openFail + C.overdue + C.idMismatch + C.statusBad + Object.values(st.reg).filter((x) => x.tAccept && !x.collectedAt).length;
  const unconf = Object.values(st.reg).filter((x) => x.collectedAt && !x.confirmed && x.s !== 'refused').length;
  log(bad ? `RESULT: ${bad} problem(s), see the lines above` : `RESULT: every accepted drop came out exactly once, byte for byte${unconf ? `; ${unconf} not yet confirmed by the sender's status check at the end (the last acknowledgements were still on their way)` : ', and the sender saw "collected" for all of them'}`); process.exit(bad ? 1 : 0);
}
process.on('SIGINT', () => finish('interrupted (state saved; run the same command to continue)')); process.on('SIGTERM', () => finish('terminated (state saved; run the same command to continue)'));
senderLoop(); const ownerDone = ownerLoop();
while (!stopping && Date.now() < endAt) await sleep(1000);
if (!stopping) { // drain: stop sending, bring the owner online, wait for the rest
  log('time is up: draining'); const t0 = Date.now(); nextOffline = Infinity; ownerOffline = false; offlineUntil = 0;
  while (!stopping && Date.now() - t0 < 15 * 60000 && (inflight || Object.values(st.reg).some((x) => x.tAccept && !x.collectedAt))) await sleep(2000);
  await sweep(); for (let i = 0; i < 30 && Object.values(st.reg).some((x) => x.acked && x.id && !x.confirmed && x.s !== 'refused'); i++) { await verify(); await sleep(500); }
  await finish('finished');
}
