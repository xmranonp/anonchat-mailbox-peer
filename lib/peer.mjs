// The peer's HTTP interface: hello, join, tokens, info, drop, status, wait, collect, ack, leave.
import http from 'node:http';
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import { createHash, timingSafeEqual } from 'node:crypto';
import { PeerError, publicState } from './store.mjs';
import { STEPS, MAX_DROP, isStep, sha256hex } from './seal.mjs';

const HEX = (n) => new RegExp(`^[0-9a-f]{${n}}$`);
const MAX_JSON = 1 << 20, INLINE_EACH = 64 * 1024, INLINE_ALL = 256 * 1024, COLLECT_MAX = 9 * 1024 * 1024, WAIT_DROPS = 256;
// An unexpected error answers 500 and is written to the log (for the operator: journalctl -u anonchat-mailbox-peer), without request data.
// A client that hangs up in the middle of its request (Node reports 'aborted' / ECONNRESET while the body is read) is not a fault of ours.
const wrap = (e) => {
  if (e instanceof PeerError) return e;
  if (e && (e.code === 'ECONNRESET' || e.code === 'ERR_STREAM_PREMATURE_CLOSE' || e.message === 'aborted')) return new PeerError(400, 'aborted');
  if (e && e.code === 'ECLOSED') return new PeerError(404, 'no-mailbox');          // the mailbox was deleted while this request waited for it
  console.error('internal error:', (e && e.stack) || String(e)); return new PeerError(500, 'internal');
};

class Bucket {
  constructor(rate, burst, now) { this.rate = rate; this.burst = burst; this.tokens = burst; this.last = now(); this.now = now; }
  take() { const t = this.now(); this.tokens = Math.min(this.burst, this.tokens + ((t - this.last) / 1000) * this.rate); this.last = t; if (this.tokens >= 1) { this.tokens -= 1; return 0; } return Math.ceil((1 - this.tokens) / this.rate); }
}

export function createPeer({ store, cfg, now = () => Date.now(), waitMax = 50, firstByteMs = 30000, maxConnections = 2000 }) {
  const WAIT_MAX = waitMax; // 50 s; shorter only in tests
  const strangers = new Bucket(cfg.strangerRate, cfg.strangerBurst, now);
  const counters = { requests: 0, drops: 0, rejected: 0, errors: 0 };
  const oneShot = new Map(), longPolls = new Map(); // status limits per token
  const waits = new Map(); // mailbox id -> live owner waits

  const hdr = (res) => { res.setHeader('X-Swarm-Time', String(now())); res.setHeader('Cache-Control', 'no-store'); };
  const sendJson = (res, status, obj) => {
    if (res.writableEnded || res.destroyed) return; hdr(res);
    const body = Buffer.from(JSON.stringify(obj)); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': body.length }); res.end(body);
  };
  const sendErr = (res, e) => {
    e = wrap(e); counters.rejected++; if (e.status === 500) counters.errors++;
    if (e.retryAfter) res.setHeader('Retry-After', String(e.retryAfter));
    sendJson(res, e.status, e.retryAfter ? { error: e.code, retryAfter: e.retryAfter } : { error: e.code });
  };
  const strangerGate = () => { const w = strangers.take(); if (w) throw new PeerError(429, 'rate-limited', { retryAfter: w }); };
  async function readJson(req) {
    const chunks = []; let n = 0;
    for await (const c of req) { n += c.length; if (n > MAX_JSON) throw new PeerError(413, 'too-big'); chunks.push(c); }
    if (!n) return {};
    try { const j = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (j === null || typeof j !== 'object' || Array.isArray(j)) throw 0; return j; } catch { throw new PeerError(400, 'bad-request'); }
  }
  function ownerAuth(req) {
    const mid = req.headers['x-swarm-mailbox'], sec = req.headers['x-swarm-owner'];
    if (typeof mid !== 'string' || typeof sec !== 'string' || !HEX(32).test(mid)) throw new PeerError(401, 'unauthorized');
    const mb = store.mbs.get(mid); if (!mb || mb.left) throw new PeerError(404, 'no-mailbox');
    let ok = false;
    try { const raw = Buffer.from(sec, 'base64url'); if (raw.length === 32 && mb.ownerHash) ok = timingSafeEqual(createHash('sha256').update(raw).digest(), Buffer.from(mb.ownerHash, 'hex')); } catch { ok = false; }
    if (!ok) throw new PeerError(401, 'unauthorized');
    return mb;
  }
  const tokenOf = (s) => { const raw = Buffer.from(String(s || ''), 'base64url'); if (raw.length !== 32) throw new PeerError(403, 'unknown-token'); return sha256hex(raw); };
  const hashes = (v, max = 2000) => { if (v === undefined) return undefined; if (!Array.isArray(v) || v.length > max || v.some((h) => typeof h !== 'string' || !HEX(64).test(h))) throw new PeerError(400, 'bad-request'); return [...new Set(v)]; };

  // ---- requests ----------------------------------------------------------------------------------------------------------------
  const hello = (req, res) => {
    strangerGate();
    sendJson(res, 200, { versions: ['1.0'], features: [], maxKeep: cfg.maxKeep, steps: STEPS,
      limits: { maxDrop: MAX_DROP, mailboxQuota: cfg.mailboxQuota, perContact: Math.floor(cfg.mailboxQuota * cfg.tokenCap), maxTokens: 2000, wait: WAIT_MAX, liveWaits: 4, inline: INLINE_EACH } });
  };
  async function join(req, res) {
    strangerGate(); const b = await readJson(req);
    if (typeof b.invite !== 'string' || typeof b.ownerHash !== 'string') throw new PeerError(400, 'bad-request');
    const mb = await store.join(b.invite, b.ownerHash); sendJson(res, 200, { mailbox: mb.id });
  }
  async function tokens(req, res) {
    const mb = ownerAuth(req), b = await readJson(req);
    const add = hashes(b.add), del = hashes(b.delete), replace = hashes(b.replace);
    if (replace && (add || del)) throw new PeerError(400, 'bad-request');
    let kids; if (b.kids !== undefined) { if (!Array.isArray(b.kids) || b.kids.length > 16 || b.kids.some((k) => typeof k !== 'string' || !HEX(16).test(k))) throw new PeerError(400, 'bad-request'); kids = [...new Set(b.kids)]; }
    sendJson(res, 200, await store.setTokens(mb, { add, del, replace, kids }));
  }
  async function info(req, res) {
    const mb = ownerAuth(req); await readJson(req);
    sendJson(res, 200, { heldDrops: mb.heldCount, heldBytes: mb.heldBytes, quota: cfg.mailboxQuota, used: mb.used, lastCollect: mb.lastCollect, kids: [...mb.kids] });
  }

  async function drop(req, res) {
    strangerGate();
    const early = (e) => { res.setHeader('Connection', 'close'); sendErr(res, e); res.once('finish', () => req.destroy()); }; // no body is read for a refused drop
    let tok, mb, reservation, meta, fullErr = null;
    try {
      tok = tokenOf(req.headers['x-swarm-token']);
      const ti = store.tokenInfo(tok);
      if (!ti) throw new PeerError(403, 'unknown-token');
      if (ti.mb.left) throw new PeerError(404, 'no-mailbox');
      if (!ti.live) throw new PeerError(403, 'unknown-token');
      mb = ti.mb;
      const kid = req.headers['x-swarm-kid'];
      if (typeof kid !== 'string' || !HEX(16).test(kid)) throw new PeerError(400, 'bad-kid');
      if (!mb.kids.has(kid)) throw new PeerError(409, 'kid-not-accepted');
      const exs = req.headers['x-swarm-expiry'];
      if (typeof exs !== 'string' || !/^\d{1,12}$/.test(exs) || Number(exs) % 3600) throw new PeerError(400, 'bad-expiry');
      const expiry = Number(exs); if (expiry * 1000 <= now()) throw new PeerError(410, 'expired');
      const cl = req.headers['content-length'];
      if (req.headers['transfer-encoding'] || typeof cl !== 'string' || !/^\d{1,12}$/.test(cl)) throw new PeerError(400, 'bad-request');
      const size = Number(cl); if (size > MAX_DROP) throw new PeerError(413, 'too-big'); if (!isStep(size)) throw new PeerError(400, 'bad-size');
      meta = { kid, expiry, size };
      try { reservation = store.reserve(mb, tok, size); }
      catch (e) { if (!(e instanceof PeerError && e.code === 'full')) throw e; fullErr = e; }
    } catch (e) { return early(e); }
    // Full: a repeat of a drop already held must still get its id (a sender that resends after a lost answer would otherwise be told
    // "full" about a message that is safely here). So the body is read, only to hash it, and nothing is
    // stored: a copy answers 202 as always, anything else gets the "full" it would have got.
    if (fullErr) {
      const hh = createHash('sha256'); let m = 0;
      try { for await (const chunk of req) { m += chunk.length; if (m > meta.size) throw new PeerError(400, 'bad-size'); hh.update(chunk); } }
      catch (e) { if (res.destroyed) return; return early(e); }
      if (m !== meta.size) return early(new PeerError(400, 'bad-request'));
      const dup = store.copyOf(mb, tok, hh.digest('hex'));
      if (dup) return sendJson(res, 202, { id: dup.id, state: publicState(dup), keepUntil: dup.keep });
      return sendErr(res, fullErr);
    }
    const tmp = store.tmpPath(mb), hash = createHash('sha256'); let n = 0, fh;
    try {
      fh = await fsp.open(tmp, 'w');
      for await (const chunk of req) { n += chunk.length; if (n > meta.size) throw new PeerError(400, 'bad-size'); hash.update(chunk); await fh.write(chunk); }
      if (n !== meta.size) throw new PeerError(400, 'bad-request');
      await fh.sync(); await fh.close(); fh = null;
    } catch (e) { if (fh) await fh.close().catch(() => {}); await fsp.rm(tmp, { force: true }); store.release(reservation); if (res.destroyed) return; return early(e); }
    const out = await store.commitDrop(reservation, { ...meta, bodyHash: hash.digest('hex'), tmp });
    if (!out.dup) counters.drops++;
    sendJson(res, 202, { id: out.id, state: out.state, keepUntil: out.keepUntil });
  }

  // status: for senders; header X-Swarm-Token (up to 8, comma separated)
  async function status(req, res) {
    strangerGate();
    const raw = String(req.headers['x-swarm-token'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!raw.length || raw.length > 8) throw new PeerError(403, 'unknown-token');
    const toks = [...new Set(raw.map(tokenOf))], known = toks.filter((t) => store.tokenInfo(t));
    if (!known.length) throw new PeerError(403, 'unknown-token');
    const b = await readJson(req);
    const since = /^\d+$/.test(String(b.since ?? '')) ? Number(b.since) : 0;
    const wait = Math.min(WAIT_MAX, Math.max(0, Number(b.wait) || 0));
    const answer = () => {
      let list;
      if (Array.isArray(b.ids)) list = b.ids.slice(0, 64).filter((i) => typeof i === 'string' && HEX(32).test(i)).map((id) => { const d = store.findDrop(known, id); return d ? { id, state: publicState(d), at: d.at } : { id, state: 'unknown', at: 0 }; });
      else list = store.dropsOfTokens(known, since).sort((x, y) => x.c - y.c).slice(0, 1000).map((d) => ({ id: d.id, state: publicState(d), at: d.at, c: d.c }));
      // next: where the next `since` should start: the last change listed (or `since` when none). Not the peer's own counter, which
      // counts every mailbox's changes and would let any sender watch the whole peer's activity;
      // and a list cut at 1,000 must not skip the rest.
      const cs = list.map((x) => x.c).filter(Number.isInteger);
      return { drops: list.map(({ c, ...x }) => x), next: String(cs.length ? Math.max(...cs) : since) };
    };
    const now0 = now();
    if (!wait) {
      for (const t of known) { const a = (oneShot.get(t) || []).filter((x) => now0 - x < 3600000); if (a.length >= 120) throw new PeerError(429, 'rate-limited', { retryAfter: Math.max(1, Math.ceil((a[0] + 3600000 - now0) / 1000)) }); a.push(now0); oneShot.set(t, a); }
      return sendJson(res, 200, answer());
    }
    for (const t of known) if ((longPolls.get(t) || 0) >= 2) throw new PeerError(429, 'rate-limited', { retryAfter: 5 });
    const first = answer(); if (first.drops.length && !Array.isArray(b.ids)) return sendJson(res, 200, first);
    if (Array.isArray(b.ids)) return sendJson(res, 200, first);
    for (const t of known) longPolls.set(t, (longPolls.get(t) || 0) + 1);
    let done = false, timer, off;
    const finish = () => { if (done) return; done = true; clearTimeout(timer); off(); for (const t of known) longPolls.set(t, Math.max(0, (longPolls.get(t) || 1) - 1)); };
    off = store.onChange((kind, mb) => { const a = answer(); if (!done && a.drops.length) { finish(); sendJson(res, 200, a); } });
    timer = setTimeout(() => { if (!done) { finish(); sendJson(res, 200, answer()); } }, wait * 1000);
    res.once('close', finish);
  }

  // ---- owner: framed answers -----------------------------------------------------------------------------------------------------
  async function frame(mb, list, { each, total, cap, cursorBase, prev, byIds }) {
    const entries = [], bodies = []; let inline = 0, more = false, cursor = cursorBase;
    for (const d of list) {
      if (entries.length >= cap) { more = true; break; }
      const wantInline = each === Infinity ? true : d.sz <= each && inline + d.sz <= total;
      if (each === Infinity && inline + d.sz > total && entries.length) { more = true; break; }
      let body = null;
      if (wantInline) { body = await store.readBody(mb, d); if (!body) continue; }
      const e = { id: d.id, kid: d.kid, expiry: d.ex, size: d.sz, receivedAt: d.rcv, token: d.tok, inline: !!body };
      if (body) { e.offset = inline; inline += body.length; bodies.push(body); }
      entries.push(e); if (!byIds) cursor = d.sq;
    }
    const head = Buffer.from(JSON.stringify({ drops: entries, more, prevCollectAt: prev, ...(byIds ? {} : { cursor: String(cursor) }) }));
    const lenBuf = Buffer.alloc(4); lenBuf.writeUInt32BE(head.length);
    return Buffer.concat([lenBuf, head, ...bodies]);
  }
  const sendFrame = (res, buf) => { if (res.writableEnded || res.destroyed) return; hdr(res); res.writeHead(200, { 'Content-Type': 'application/x-anonchat-swarm', 'Content-Length': buf.length }); res.end(buf); };
  const cursorOf = (mb, v) => { const n = /^\d+$/.test(String(v ?? '')) ? Number(v) : 0; return n > mb.seq ? 0 : n; }; // an unknown cursor starts from the beginning

  async function doAcks(mb, acks) {
    if (acks === undefined) return;
    if (!Array.isArray(acks) || acks.length > 1000 || acks.some((a) => !a || typeof a.id !== 'string' || !['stored', 'discarded'].includes(a.result))) throw new PeerError(400, 'bad-request');
    for (const a of acks) await store.ack(mb, a.id, a.result);
  }
  async function wait(req, res) {
    const mb = ownerAuth(req), b = await readJson(req);
    await doAcks(mb, b.acks);
    const prev = await store.touchCollect(mb), cursor = cursorOf(mb, b.cursor);
    const respond = async (w) => { try { sendFrame(res, await frame(mb, store.heldAfter(mb, cursor).slice(0, WAIT_DROPS + 1), { each: INLINE_EACH, total: INLINE_ALL, cap: WAIT_DROPS, cursorBase: cursor, prev })); } catch (e) { sendErr(res, e); } };
    if (store.heldAfter(mb, cursor).length) return respond();
    const list = waits.get(mb.id) || []; waits.set(mb.id, list);
    const w = { res, timer: null, pending: null };
    const drop = () => { clearTimeout(w.timer); clearTimeout(w.pending); const i = list.indexOf(w); if (i >= 0) list.splice(i, 1); if (!list.length) waits.delete(mb.id); };
    w.close = () => { drop(); sendJson(res, 200, { closed: 'superseded', prevCollectAt: prev }); };
    w.wake = () => { if (!w.pending) w.pending = setTimeout(() => { drop(); respond(); }, 100); }; // parallel drops come together
    list.push(w); while (list.length > 4) list[0].close();
    w.timer = setTimeout(() => { drop(); respond(); }, WAIT_MAX * 1000);
    res.once('close', drop);
  }
  store.onChange((kind, mb) => { const l = waits.get(mb.id); if (l && (kind === 'drop')) for (const w of [...l]) w.wake(); if (l && kind === 'left') for (const w of [...l]) w.close(); });

  async function collect(req, res) {
    const mb = ownerAuth(req), b = await readJson(req);
    const prev = await store.touchCollect(mb);
    if (Array.isArray(b.ids)) {
      const ids = b.ids.slice(0, 256).filter((i) => typeof i === 'string' && HEX(32).test(i)), list = ids.map((i) => store.heldById(mb, i)).filter(Boolean);
      return sendFrame(res, await frame(mb, list, { each: Infinity, total: COLLECT_MAX, cap: 256, cursorBase: 0, prev, byIds: true }));
    }
    const cursor = cursorOf(mb, b.cursor);
    sendFrame(res, await frame(mb, store.heldAfter(mb, cursor), { each: Infinity, total: COLLECT_MAX, cap: Infinity, cursorBase: cursor, prev }));
  }
  async function ack(req, res) { const mb = ownerAuth(req), b = await readJson(req); await doAcks(mb, b.acks === undefined ? [] : b.acks); sendJson(res, 200, { ok: true }); }
  async function leave(req, res) { const mb = ownerAuth(req); await readJson(req); await store.leave(mb); sendJson(res, 200, { ok: true }); }

  const routes = {
    'GET /swarm/v1/hello': hello, 'POST /swarm/v1/join': join, 'POST /swarm/v1/tokens': tokens, 'POST /swarm/v1/info': info, 'POST /swarm/v1/drop': drop,
    'POST /swarm/v1/status': status, 'POST /swarm/v1/wait': wait, 'POST /swarm/v1/collect': collect, 'POST /swarm/v1/ack': ack, 'POST /swarm/v1/leave': leave,
  };
  const server = http.createServer(async (req, res) => {
    counters.requests++;
    const h = routes[`${req.method} ${req.url.split('?')[0]}`];
    try { if (!h) { strangerGate(); throw new PeerError(404, 'not-found'); } await h(req, res); } catch (e) { if (!res.headersSent) sendErr(res, e); else res.destroy(); }
  });
  // Connections that hold resources without doing anything (found by fuzzing: 1,500 idle connections locked a peer with the usual
  // 1,024 open files out of its own service). A new connection must start a request within firstByteMs; headers must arrive within a
  // minute; a body within 5 minutes (8 MiB over the network); and there is a cap, below the open-file limit, so drops and the journal
  // always have files to work with. Kept-alive connections between requests and an owner's long wait are not affected.
  // A kept-alive connection is closed after 75 s idle (longer than an owner's 50 s wait; at 10 minutes, one request
  // per connection was enough to hold the 2,000 places).
  server.keepAliveTimeout = 75 * 1000; server.headersTimeout = 60 * 1000; server.requestTimeout = 5 * 60 * 1000;
  server.maxConnections = maxConnections;
  const FIRST = Symbol('firstByte');
  server.on('connection', (c) => { c[FIRST] = setTimeout(() => c.destroy(), firstByteMs); c.once('close', () => clearTimeout(c[FIRST])); });
  server.prependListener('request', (req) => { clearTimeout(req.socket[FIRST]); });          // in the request, not on 'data': Node's fast read path stays on
  return { server, counters, waits, close: () => { for (const l of waits.values()) for (const w of [...l]) w.close(); } };
}
