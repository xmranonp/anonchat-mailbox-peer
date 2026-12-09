// Damaged files on disk. Builds a peer with real data (several mailboxes, held drops, acknowledged ones, a snapshot), stops it,
// damages its files in one way at a time, starts it again and compares with what it held before. Each damage must end in one of:
//   ok       the peer starts and holds the same drops, byte for byte;
//   refused  the peer refuses to start with a clear error, and leaves the damaged files as they were (an operator can repair or restore);
//   tail     only the very last journal entry is lost (what a crash during a write can do, before the write was confirmed);
// Anything else (drops silently gone, a mailbox deleted, a crash with an unclear error, files changed by a refused start) is a problem.
// Usage: node tools/fuzz-disk.mjs [--seed N] [--n N]
import fsp from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { startPeer, makeOwner, sendDrop, filler, checkInvariants, conf } from '../test/helpers.mjs';
import { Store } from '../lib/store.mjs';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? Number(process.argv[i + 1]) : d; };
const SEED = arg('--seed', Date.now() % 1e9), N = arg('--n', 60);
let s = SEED >>> 0; const rnd = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = (a) => a[Math.floor(rnd() * a.length)], int = (n) => Math.floor(rnd() * n);
const sha = (b) => createHash('sha256').update(b).digest('hex');

async function build() {
  const cfg = conf();
  const h = await startPeer({ cfg });
  const owners = [await makeOwner(h, { contacts: 2 }), await makeOwner(h, { contacts: 2 }), await makeOwner(h, { contacts: 1 })];
  for (const o of owners) {
    for (let i = 0; i < 6; i++) await sendDrop(h, o, i % o.contacts.length, filler(pick([4096, 65536]), 1 + int(250)));
    const mb = h.store.mbs.get(o.mailbox);
    if (o === owners[0]) await h.store.compact(mb);                                       // one mailbox with a snapshot and a log after it
    const ids = [...mb.drops.values()].filter((d) => d.st === 'held').map((d) => d.id);
    await o.own('/ack', { acks: ids.slice(0, 2).map((id) => ({ id, result: 'stored' })) });  // some acknowledged
    for (let i = 0; i < 3; i++) await sendDrop(h, o, 0, filler(4096, 1 + int(250)));
  }
  const dir = h.dir; await h.stop();
  return { dir, cfg, owners };
}
async function snapshotOf(dataDir, cfg) {   // what a started peer holds: mailbox -> id -> body hash
  const st = await Store.open(dataDir, cfg); const out = {};
  for (const mb of st.mbs.values()) { out[mb.id] = {}; for (const d of mb.drops.values()) if (d.st === 'held') { const b = await st.readBody(mb, d); out[mb.id][d.id] = b ? sha(b) : 'NO BODY'; } }
  const inv = await checkInvariants(st, dataDir); await st.close(); return { held: out, inv };
}
async function listFiles(root) { const out = []; async function walk(p) { for (const e of await fsp.readdir(p, { withFileTypes: true })) { const q = join(p, e.name); if (e.isDirectory()) await walk(q); else out.push(q); } } await walk(root); return out.sort(); }
async function fingerprint(root) { const m = {}; for (const f of await listFiles(root)) m[f.slice(root.length)] = sha(await fsp.readFile(f)); return m; }

const damages = {
  'flip a byte in the middle of a mailbox log': async (d) => { const f = pick(await logs(d)); const b = await fsp.readFile(f); if (b.length < 200) return null; const lines = b.toString().split('\n'); if (lines.length < 4) return null; const li = 1 + int(lines.length - 3); const off = lines.slice(0, li).join('\n').length + 1 + 12 + int(Math.max(1, lines[li].length - 14)); b[off] ^= 0x20; await fsp.writeFile(f, b); return { f, line: li, of: lines.length - 1 }; },
  'cut the last line of a mailbox log': async (d) => { const f = pick(await logs(d)); const b = await fsp.readFile(f); const t = b.toString(); const last = t.lastIndexOf('\n', t.length - 2); if (last < 0) return null; await fsp.writeFile(f, t.slice(0, last + 1 + int(t.length - last - 2))); return { f, tail: true }; },
  'junk appended to a mailbox log': async (d) => { const f = pick(await logs(d)); await fsp.appendFile(f, Buffer.from('zz{"n":99999,"t":"x"}\n' + 'garbage')); return { f }; },
  'empty mailbox log': async (d) => { const f = pick(await logs(d)); await fsp.writeFile(f, ''); return { f }; },
  'random bytes for a mailbox log': async (d) => { const f = pick(await logs(d)); const b = Buffer.alloc(500); for (let i = 0; i < 500; i++) b[i] = int(256); await fsp.writeFile(f, b); return { f }; },
  'damaged snapshot': async (d) => { const f = (await listFiles(d)).find((x) => x.endsWith('snap.json') && x.includes('/mbx/')); if (!f) return null; const b = await fsp.readFile(f); b[int(b.length)] ^= 0x41; await fsp.writeFile(f, b); return { f }; },
  'snapshot deleted': async (d) => { const f = (await listFiles(d)).find((x) => x.endsWith('snap.json') && x.includes('/mbx/')); if (!f) return null; await fsp.rm(f); return { f }; },
  'a drop body deleted': async (d) => { const f = pick((await listFiles(d)).filter((x) => x.endsWith('.bin'))); await fsp.rm(f); return { f, bodyGone: true }; },
  'a drop body changed': async (d) => { const f = pick((await listFiles(d)).filter((x) => x.endsWith('.bin'))); const b = await fsp.readFile(f); b[int(b.length)] ^= 1; await fsp.writeFile(f, b); return { f, bodyChanged: true }; },
  'a drop body cut short': async (d) => { const f = pick((await listFiles(d)).filter((x) => x.endsWith('.bin'))); const b = await fsp.readFile(f); await fsp.writeFile(f, b.subarray(0, b.length - 1 - int(100))); return { f, bodyChanged: true }; },
  'a mailbox folder deleted': async (d) => { const m = pick(await fsp.readdir(join(d, 'mbx'))); await fsp.rm(join(d, 'mbx', m), { recursive: true }); return { m }; },
  'every mailbox folder deleted': async (d) => { await fsp.rm(join(d, 'mbx'), { recursive: true }); await fsp.mkdir(join(d, 'mbx')); return {}; },
  'a drops folder deleted': async (d) => { const m = pick(await fsp.readdir(join(d, 'drops'))); await fsp.rm(join(d, 'drops', m), { recursive: true }); return { bodiesGone: m }; },
  'stray files': async (d) => { const dd = pick((await fsp.readdir(join(d, 'drops')))); await fsp.writeFile(join(d, 'drops', dd, 'deadbeef.bin'), 'x'); await fsp.mkdir(join(d, 'drops', 'f'.repeat(32)), { recursive: true }); return {}; },
  'peer log damaged in the middle': async (d) => { const f = join(d, 'peer', 'log'); const b = await fsp.readFile(f); const lines = b.toString().split('\n'); if (lines.length < 4) return null; const off = lines[0].length + 1 + 12; b[off] ^= 0x20; await fsp.writeFile(f, b); return { f, peer: true }; },
};
async function logs(d) { return (await listFiles(d)).filter((x) => x.endsWith('/log') && x.includes('/mbx/')); }

async function main() {
  const base = await build(); const data0 = join(base.dir, 'data');
  const before = await snapshotOf(data0, base.cfg);
  if (before.inv.length) { console.log('the undamaged peer breaks its own invariants', before.inv); process.exit(2); }
  const results = {}; const problems = [];
  const names = Object.keys(damages);
  for (let i = 0; i < N; i++) {
    const name = names[i % names.length];
    const work = join(base.dir, 'w' + i); await fsp.cp(data0, work, { recursive: true });
    const what = await damages[name](work); if (!what) continue;
    const fp = await fingerprint(work);
    let after, verdict, detail = '';
    try { after = await snapshotOf(work, base.cfg); }
    catch (e) { after = null; detail = e.message.slice(0, 160); }
    if (!after) {
      const changed = JSON.stringify(fp) !== JSON.stringify(await fingerprint(work));
      verdict = changed ? 'refused, but changed the files' : 'refused';
      if (changed || !/journal|snapshot|log|damaged|corrupt|JSON/i.test(detail)) problems.push({ name, verdict, detail, what });
    } else {
      const lost = [], extra = [], wrong = [];
      for (const [mb, ids] of Object.entries(before.held)) for (const [id, h] of Object.entries(ids)) { const a = after.held[mb]?.[id]; if (!a) lost.push(`${mb.slice(0, 6)}/${id.slice(0, 6)}`); else if (a !== h && a !== 'NO BODY') wrong.push(id.slice(0, 6)); }
      for (const [mb, ids] of Object.entries(after.held)) for (const id of Object.keys(ids)) if (!before.held[mb]?.[id]) extra.push(id.slice(0, 6));
      const mbsLost = Object.keys(before.held).filter((m) => !after.held[m]);
      if (!lost.length && !extra.length && !wrong.length && !after.inv.length) verdict = 'ok';
      else if (what.tail && lost.length <= 1 && !wrong.length && !extra.length && !mbsLost.length) verdict = 'tail';
      else if (what.bodyGone && lost.length === 1 && !wrong.length && !mbsLost.length) verdict = 'ok (that drop marked lost)';
      else if (what.bodiesGone && !wrong.length && !extra.length && !mbsLost.length && lost.every((x) => x.startsWith(what.bodiesGone.slice(0, 6))) && !after.inv.length) verdict = 'ok (those drops marked lost)';
      else if (what.bodyChanged && lost.length <= 1 && !wrong.length && !extra.length && !mbsLost.length && !after.inv.length) verdict = 'ok (the damaged drop is never served)';
      else verdict = `started, but: ${mbsLost.length ? mbsLost.length + ' mailbox(es) gone, ' : ''}${lost.length} drop(s) gone${wrong.length ? `, ${wrong.length} body changed` : ''}${extra.length ? `, ${extra.length} extra` : ''}${after.inv.length ? ', invariants: ' + after.inv[0] : ''}`;
      if (!verdict.startsWith('ok') && verdict !== 'tail') problems.push({ name, verdict, what: { ...what, f: what.f && what.f.slice(base.dir.length) } });
    }
    (results[name] ||= {})[verdict] = ((results[name] || {})[verdict] || 0) + 1;
    await fsp.rm(work, { recursive: true, force: true });
  }
  for (const [n, r] of Object.entries(results)) console.log(n.padEnd(45), JSON.stringify(r));
  const uniq = new Map(); for (const p of problems) { const k = p.name + ' / ' + p.verdict.replace(/\d+/g, '#'); if (!uniq.has(k)) uniq.set(k, p); }
  for (const p of uniq.values()) console.log('PROBLEM', p.name, '→', p.verdict, p.detail ? `(${p.detail})` : '', JSON.stringify(p.what || {}).slice(0, 160));
  console.log(`\nseed ${SEED}: ${problems.length} problem(s)`);
  await fsp.rm(base.dir, { recursive: true, force: true }); process.exit(problems.length ? 1 : 0);
}
main().catch((e) => { console.log('fuzzer crashed:', e.stack); process.exit(2); });
