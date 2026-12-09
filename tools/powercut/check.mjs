// Power-cut test, check side (run with the peer stopped, right after the machine came back). Opens the peer's data the way the peer does
// at start, then checks against the ledger: every drop the peer confirmed is there, and if it is still held, its body is intact; every
// acknowledgement the peer confirmed is kept; the store's own invariants hold. A refused start counts as a failure: a power cut is
// exactly what the peer must survive. Prints one line; exit 0 = passed, 1 = failed.
//   node check.mjs --conf peer.conf --ledger L --cycle N
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { loadConf } from '../../lib/config.mjs';
import { Store } from '../../lib/store.mjs';
import { checkInvariants } from '../../test/helpers.mjs';
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const sha = (b) => createHash('sha256').update(b).digest('hex');
const cycle = arg('--cycle'), stamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
const out = (ok, text) => { console.log(`${stamp} cycle ${cycle}: ${ok ? 'PASS' : 'FAIL'} ${text}`); process.exit(ok ? 0 : 1); };
const cfg = await loadConf(arg('--conf'));
const sent = new Map(), acks = new Set(); let torn = 0;
for (const line of (fs.existsSync(arg('--ledger')) ? fs.readFileSync(arg('--ledger'), 'utf8') : '').split('\n')) {
  const p = line.split(' ');
  if (p[0] === 'S' && p.length === 4) sent.set(p[2], { mb: p[1], h: p[3] }); else if (p[0] === 'A' && p.length === 3) acks.add(p[2]); else if (line) torn++;
}
if (!sent.size) out(false, 'the ledger has no confirmed drop: the load did not run before the cut, so this cycle proves nothing');
const notes = []; const err = console.error; console.error = (...a) => { notes.push(a.join(' ').slice(0, 160)); };
let st; try { st = await Store.open(cfg.dataDir, cfg); } catch (e) { console.error = err; out(false, `the peer refused to start: ${e.message}`); }
const bad = []; let held = 0, done = 0;
for (const [id, s] of sent) {
  const mb = st.mbs.get(s.mb); const d = mb && mb.drops.get(id);
  if (!d) { bad.push(`confirmed drop ${id.slice(0, 8)} is gone`); continue; }
  if (acks.has(id)) { if (d.st === 'held') bad.push(`acknowledged drop ${id.slice(0, 8)} is held again`); else done++; continue; }
  if (d.st === 'held') { const b = await st.readBody(mb, d); if (!b) bad.push(`confirmed drop ${id.slice(0, 8)} lost its body`); else if (sha(b) !== s.h) bad.push(`confirmed drop ${id.slice(0, 8)} has a different body`); else held++; }
  else if (d.st === 'lost') bad.push(`confirmed drop ${id.slice(0, 8)} was marked lost`);
  else done++;
}
const inv = await checkInvariants(st, cfg.dataDir); await st.close(); console.error = err;
if (inv.length) bad.push(...inv.map((x) => 'invariant: ' + x));
const info = `${sent.size} confirmed drops (${held} held, bodies intact; ${done} acknowledged or delivered), ${acks.size} acks${torn ? `, ${torn} torn ledger line(s)` : ''}${notes.length ? `; peer said: ${notes.join(' | ')}` : ''}`;
out(bad.length === 0, bad.length ? `${bad.slice(0, 5).join('; ')}${bad.length > 5 ? ` (+${bad.length - 5} more)` : ''} — ${info}` : info);
