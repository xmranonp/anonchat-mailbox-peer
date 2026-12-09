#!/usr/bin/env node
// The operator's tool. Talks to the peer's admin socket (mode 0600), never to the network.
//   mailbox-peer status | stats | invite create [--label X] [--days N] | invite list | invite revoke ID | mailbox delete ID --yes
//   --json: the peer's answer as JSON          --admin-socket PATH (or MAILBOX_PEER_ADMIN)
// Exit codes: 0 done, 1 the peer refused or can't be reached, 2 wrong usage.
import http from 'node:http';

const USAGE = `usage: mailbox-peer status | stats | invite create [--label TEXT] [--days 1-30] | invite list | invite revoke ID | mailbox delete ID --yes
       add --json for the raw answer`;
const WITH_VALUE = new Set(['--label', '--days', '--admin-socket']), FLAGS = new Set(['--json', '--yes', '--help', '-h']);
const opt = {}, a = [];
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const x = argv[i];
  if (WITH_VALUE.has(x)) { if (i + 1 >= argv.length) bad(`${x} needs a value`); opt[x] = argv[++i]; }
  else if (FLAGS.has(x)) opt[x] = true;
  else if (x.startsWith('-')) bad(`unknown option ${x}`);
  else a.push(x);
}
function bad(msg) { if (msg) console.error(`mailbox-peer: ${msg}`); console.error(USAGE); process.exit(2); }
if (opt['--help'] || opt['-h']) { console.log(USAGE); process.exit(0); }
const sock = opt['--admin-socket'] || process.env.MAILBOX_PEER_ADMIN || '/run/anonchat-mailbox-peer/admin.sock';

const call = (method, path, body) => new Promise((ok, fail) => {
  const data = body ? Buffer.from(JSON.stringify(body)) : null;
  const r = http.request({ socketPath: sock, method, path, headers: data ? { 'content-length': data.length } : {} }, (res) => {
    const c = []; res.on('data', (x) => c.push(x));
    res.on('end', () => { try { ok({ status: res.statusCode, body: JSON.parse(Buffer.concat(c).toString()) }); } catch (e) { fail(e); } });
  });
  r.setTimeout(30000, () => r.destroy(new Error('no answer in 30 s')));
  r.on('error', fail); r.end(data);
});

const size = (n) => n == null ? '?' : n >= 2 ** 30 ? `${(n / 2 ** 30).toFixed(2)} GiB` : n >= 2 ** 20 ? `${(n / 2 ** 20).toFixed(1)} MiB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KiB` : `${n} B`;
const when = (sec) => sec ? new Date(sec * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : 'never';
const ERRORS = { 'invite-unknown': 'no invite with that ID (or more than one: give more characters)', 'no-mailbox': 'no mailbox with that ID (or more than one: give more characters)' };
const text = {
  status: (b) => [
    `mode           ${b.mode}`,
    `mailboxes      ${b.mailboxes}`,
    `held drops     ${b.heldDrops} (${size(b.heldBytes)}; charged ${size(b.charged)} of ${size(b.messageBudget)} for messages)`,
    `open invites   ${b.invites}`,
    b.space ? `disk           ${size(b.space.freeBytes)} free of ${size(b.space.totalBytes)}; ${b.space.freeFileSlots} of ${b.space.totalFileSlots} file slots free` : 'disk           unknown',
    `since start    ${b.requests} requests, ${b.drops} drops, ${b.rejected} refused, ${b.errors} errors`,
  ].join('\n'),
  stats: (b) => [`${b.mailboxes} mailboxes, ${b.heldDrops} held drops, ${size(b.heldBytes)}`,
    ...b.mailboxList.map((m) => `  ${m.id}  ${String(m.held).padStart(6)} held  ${size(m.used).padStart(10)} used  last collected ${m.lastCollect ? when(Math.floor(m.lastCollect / 1000)) : 'never'}`)].join('\n'),
  create: (b) => `invite  ${b.invite}\nid      ${b.id}\nexpires ${when(b.expires)}\nGive the invite to one person; it works once.`,
  list: (b) => b.invites.length ? b.invites.map((i) => `${i.id}  ${i.used ? 'used   ' : i.expires * 1000 < Date.now() ? 'expired' : 'open   '}  expires ${when(i.expires)}${i.label ? '  ' + i.label : ''}`).join('\n') : 'no invites',
  ok: () => 'done',
};

async function main() {
  const [c1, c2, c3] = a;
  let r, show;
  if (c1 === 'status' && a.length === 1) { r = await call('GET', '/admin/status'); show = text.status; }
  else if (c1 === 'stats' && a.length === 1) { r = await call('GET', '/admin/stats'); show = text.stats; }
  else if (c1 === 'invite' && c2 === 'create' && a.length === 2) {
    const days = opt['--days'] === undefined ? 7 : Number(opt['--days']);
    if (!Number.isInteger(days) || days < 1 || days > 30) bad('--days must be a whole number from 1 to 30');
    r = await call('POST', '/admin/invite-create', { label: opt['--label'] || '', days }); show = text.create;
  }
  else if (c1 === 'invite' && c2 === 'list' && a.length === 2) { r = await call('GET', '/admin/invites'); show = text.list; }
  else if (c1 === 'invite' && c2 === 'revoke' && a.length === 3) { r = await call('POST', '/admin/invite-revoke', { id: c3 }); show = text.ok; }
  else if (c1 === 'mailbox' && c2 === 'delete' && a.length === 3) {
    // Irreversible: the owner's held messages go with it. Say what would go, and do it only with --yes.
    if (!opt['--yes']) {
      const s = await call('GET', '/admin/stats'); const m = (s.body.mailboxList || []).filter((x) => x.id.startsWith(c3.slice(0, 8)) && c3.length >= 4);
      console.error(m.length === 1 ? `This deletes mailbox ${m[0].id} and its ${m[0].held} held drops (${size(m[0].bytes)}). It can't be undone. Run again with --yes.` : `mailbox-peer: ${ERRORS['no-mailbox']}`);
      process.exit(m.length === 1 ? 2 : 1);
    }
    r = await call('POST', '/admin/mailbox-delete', { id: c3 }); show = text.ok;
  }
  else bad(a.length ? `unknown command: ${a.join(' ')}` : '');
  if (r.status !== 200) { console.error(`mailbox-peer: ${ERRORS[r.body.error] || r.body.error || 'refused'}`); if (opt['--json']) console.log(JSON.stringify(r.body)); process.exit(1); }
  console.log(opt['--json'] ? JSON.stringify(r.body, null, 2) : show(r.body));
}
main().catch((e) => { console.error(`mailbox-peer: cannot reach the peer at ${sock}: ${e.message}`); process.exit(1); });
