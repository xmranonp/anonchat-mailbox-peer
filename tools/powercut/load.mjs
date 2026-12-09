// Power-cut test, load side. Keeps the peer busy with drops (4 KiB to 1.5 MiB), collects and acknowledges some, and writes a ledger of
// everything the peer confirmed: "S <mailbox> <id> <sha256>" after a 202 for a drop, "A <mailbox> <id>" after a 200 for its ack. Each
// ledger line is flushed to disk (fsync) before the next one, so after a power cut the ledger lists only confirmed things; something the
// peer confirmed just before the cut may be missing from the ledger, which is fine (the checker only checks what the ledger lists).
//   node load.mjs --init  --sock S --admin A --state F       (once: an invite, a mailbox, two contacts; saved to F)
//   node load.mjs --run   --sock S --state F --ledger L      (until killed by the power cut)
import http from 'node:http';
import fs from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const SOCK = arg('--sock'), STATE = arg('--state');
const sha = (b) => createHash('sha256').update(b).digest('hex'), b64u = (b) => Buffer.from(b).toString('base64url');
const call = (sock, method, path, { headers = {}, body } = {}) => new Promise((ok, bad) => {
  const data = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  const r = http.request({ socketPath: sock, method, path, agent: false, headers: { ...(data ? { 'content-length': data.length } : {}), ...headers } }, (res) => {
    const c = []; res.on('data', (x) => c.push(x)); res.on('end', () => { const buf = Buffer.concat(c); let json = null; try { json = JSON.parse(buf.toString()); } catch { /* frame */ } ok({ status: res.statusCode, json, buf }); });
    res.on('error', bad); res.on('close', () => { if (!res.complete) bad(new Error('cut off')); });
  });
  r.setTimeout(120000, () => r.destroy(new Error('timeout'))); r.on('error', bad); r.end(data);
});
const writeSynced = (f, text) => { const fd = fs.openSync(f + '.tmp', 'w'); fs.writeSync(fd, text); fs.fsyncSync(fd); fs.closeSync(fd); fs.renameSync(f + '.tmp', f); };

if (process.argv.includes('--init')) {
  const inv = await call(arg('--admin'), 'POST', '/admin/invite-create', { body: { label: 'powercut', days: 30 } });
  if (inv.status !== 200) throw new Error('invite: ' + inv.buf.toString());
  const secret = randomBytes(32), ownerHash = sha(secret);
  const j = await call(SOCK, 'POST', '/swarm/v1/join', { body: { invite: inv.json.invite || inv.json.code, ownerHash } });
  if (j.status !== 200) throw new Error('join: ' + j.buf.toString());
  const headers = { 'x-swarm-mailbox': j.json.mailbox, 'x-swarm-owner': b64u(secret) }, kid = randomBytes(8).toString('hex');
  const tokens = [randomBytes(32), randomBytes(32)];
  const t = await call(SOCK, 'POST', '/swarm/v1/tokens', { headers, body: { add: tokens.map(sha), kids: [kid] } });
  if (t.status !== 200) throw new Error('tokens: ' + t.buf.toString());
  writeSynced(STATE, JSON.stringify({ mailbox: j.json.mailbox, headers, kid, tokens: tokens.map(b64u) }));
  console.log('mailbox', j.json.mailbox.slice(0, 8), 'ready'); process.exit(0);
}

const st = JSON.parse(fs.readFileSync(STATE, 'utf8'));
const ledger = fs.openSync(arg('--ledger'), 'a'); let lq = Promise.resolve();
const note = (line) => (lq = lq.then(() => { fs.writeSync(ledger, line + '\n'); fs.fsyncSync(ledger); }));
const own = (path, body) => call(SOCK, 'POST', '/swarm/v1' + path, { headers: st.headers, body });
const sizes = [4096, 4096, 4096, 16384, 65536, 65536, 262144, 1572864];
const expiry = () => Math.ceil((Date.now() / 1000 + 2 * 86400) / 3600) * 3600;
let sent = 0, acked = 0, refused = 0;
async function sender(k) {
  for (;;) {
    const body = randomBytes(sizes[Math.floor(Math.random() * sizes.length)]);
    try {
      const r = await call(SOCK, 'POST', '/swarm/v1/drop', { headers: { 'x-swarm-token': st.tokens[k % 2], 'x-swarm-kid': st.kid, 'x-swarm-expiry': String(expiry()) }, body });
      if (r.status === 202 && r.json && r.json.id) { await note(`S ${st.mailbox} ${r.json.id} ${sha(body)}`); sent++; }
      else { refused++; await new Promise((ok) => setTimeout(ok, 200)); }          // full, busy: the owner below frees space
    } catch { await new Promise((ok) => setTimeout(ok, 200)); }
  }
}
async function owner() {
  let cursor = '0';
  for (;;) {
    try {
      const c = await own('/collect', { cursor });
      if (c.status === 200) {
        const n = c.buf.readUInt32BE(0), head = JSON.parse(c.buf.subarray(4, 4 + n).toString());
        if (head.cursor) cursor = String(head.cursor);
        const pick = head.drops.filter(() => Math.random() < 0.7).slice(0, 200);          // some stay held (the checker reads their bodies)
        if (pick.length) { const a = await own('/ack', { acks: pick.map((d) => ({ id: d.id, result: 'stored' })) });
          if (a.status === 200) { for (const d of pick) await note(`A ${st.mailbox} ${d.id}`); acked += pick.length; } }
      }
    } catch { /* the next round */ }
    await new Promise((ok) => setTimeout(ok, 300 + Math.random() * 700));
  }
}
setInterval(() => console.log(`sent ${sent}, acked ${acked}, refused ${refused}`), 10000).unref();
for (let k = 0; k < 4; k++) sender(k);
owner();
