// The operator's side: a second socket (mode 0600) that the `mailbox-peer` tool talks to. Nothing here is reachable through anon.
import http from 'node:http';
import fs from 'node:fs';
import { PeerError } from './store.mjs';

export function createAdmin({ store, cfg, counters }) {
  const send = (res, status, obj) => { const b = Buffer.from(JSON.stringify(obj, null, 1)); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': b.length }); res.end(b); };
  const body = async (req) => { const c = []; for await (const x of req) c.push(x); try { return c.length ? JSON.parse(Buffer.concat(c).toString()) : {}; } catch { throw new PeerError(400, 'bad-request'); } };
  const space = () => {
    try { const s = fs.statfsSync(store.dir); return { freeBytes: Number(s.bavail) * Number(s.bsize), totalBytes: Number(s.blocks) * Number(s.bsize), freeFileSlots: Number(s.ffree), totalFileSlots: Number(s.files) }; } catch { return null; }
  };
  const handlers = {
    'GET /admin/status': async () => ({ mode: cfg.mode, ...store.stats(), space: space(), requests: counters.requests, drops: counters.drops, rejected: counters.rejected, errors: counters.errors,
      invites: store.listInvites().filter((i) => !i.used && i.expires * 1000 > store.now()).length }),
    'GET /admin/stats': async () => ({ ...store.stats(), mailboxList: [...store.mbs.values()].filter((m) => !m.left).map((m) => ({ id: m.id.slice(0, 8), held: m.heldCount, bytes: m.heldBytes, used: m.used, lastCollect: m.lastCollect || null })) }),
    'POST /admin/invite-create': async (req) => { const b = await body(req); return store.createInvite({ label: b.label || '', days: Number(b.days) || 7 }); },
    'GET /admin/invites': async () => ({ invites: store.listInvites() }),
    'POST /admin/invite-revoke': async (req) => { const b = await body(req); await store.revokeInvite(String(b.id || '')); return { ok: true }; },
    'POST /admin/mailbox-delete': async (req) => {
      const b = await body(req), m = [...store.mbs.keys()].filter((i) => i.startsWith(String(b.id || '')) && String(b.id || '').length >= 4);
      if (m.length !== 1) throw new PeerError(404, 'no-mailbox'); await store.deleteMailbox(m[0]); return { ok: true };
    },
  };
  return http.createServer(async (req, res) => {
    const h = handlers[`${req.method} ${req.url.split('?')[0]}`];
    try { if (!h) throw new PeerError(404, 'not-found'); send(res, 200, await h(req)); } catch (e) { send(res, e.status || 500, { error: e.code || 'internal' }); }
  });
}
