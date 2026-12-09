// The peer's store: crash-safe drops, mailbox state, tokens, quotas and records.
// Every change is appended to a journal and synced first; the in-memory state is changed by the same function that replays
// the journal at start, so a recovered store and a live store are the same by construction.
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Journal, JournalDamaged, fsyncDir } from './journal.mjs';
import { sha256hex } from './seal.mjs';

export class PeerError extends Error {
  constructor(status, code, extra = {}) { super(code); this.status = status; this.code = code; Object.assign(this, extra); }
}
const HOUR = 3600000, DAY = 86400000, RECORD_KEEP = 30 * DAY, MAX_TOKENS = 5000;
// Times written to disk are rounded down to the hour (a seized disk shows no exact times), except a held drop's
// arrival, which the owner's app is given (receivedAt) and which goes when the drop does (a record keeps only the hour).
const hour = (ms) => Math.floor(ms / HOUR) * HOUR;
export const charge = (size) => Math.ceil(size / 4096) * 4096 + 4096; // real disk cost: size rounded up to 4 KiB, plus 4 KiB for the file
const hex = (n) => randomBytes(n).toString('hex');
const rmrf = (p) => fsp.rm(p, { recursive: true, force: true });
export const publicState = (d) => (d.st === 'lost' ? 'unknown' : d.st === 'held' ? 'held' : d.st);

const newMb = (id) => ({
  id, ownerHash: null, ih: null, created: 0, kids: new Set(), tokens: new Map(), seq: 0, lastCollect: 0, lastCollectLogged: 0, left: 0,
  drops: new Map(), byKey: new Map(), used: 0, reserved: 0, tokUsed: new Map(), tokRes: new Map(), heldCount: 0, heldBytes: 0, j: null, lock: Promise.resolve(),
});

export class Store {
  static async open(dir, cfg, opts = {}) {
    const s = new Store(dir, cfg, opts);
    try { await s._recover(); } catch (e) { await s.close().catch(() => {}); throw e; }          // no file handle is left to GC
    return s;
  }
  constructor(dir, cfg, { now = () => Date.now(), fault = async () => {} } = {}) {
    this.dir = dir; this.cfg = cfg; this.now = now; this.fault = fault;
    this.mbs = new Map(); this.tokIndex = new Map(); this.invites = new Map(); this.tomb = new Set();
    this.c = 0; this.usedAll = 0; this.reservedAll = 0; this.uploads = 0; this.listeners = new Set(); this.joinQ = Promise.resolve();
    this.diskCache = { at: 0, ok: true };
  }
  _f(name) { return this.fault(name); }
  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  _emit(kind, mb, d) { for (const fn of this.listeners) { try { fn(kind, mb, d); } catch { /* a listener must not break the store */ } } }
  run(mb, fn) { const p = mb.lock.then(fn, fn); mb.lock = p.catch(() => {}); return p; }

  // ---- recovery -----------------------------------------------------------------------------------------------------------------
  async _recover() {
    for (const d of ['peer', 'mbx', 'drops']) await fsp.mkdir(join(this.dir, d), { recursive: true });
    this.peerJ = new Journal(join(this.dir, 'peer'), (n) => this._f(n));
    await this.peerJ.load((st) => { for (const [h, i] of Object.entries(st.invites)) this.invites.set(h, i); for (const t of st.tomb) this.tomb.add(t); this.c = Math.max(this.c, st.c || 0); }, (e) => this._applyPeer(e));
    // Pass 1 reads and checks everything and writes nothing: a damaged store is refused as it was found. Pass 2 repairs what a crash
    // can leave behind (a torn last line, an unfinished join, a body without its record, temporary files).
    const later = [];          // pass 2
    later.unfinished = new Set();
    for (const id of await fsp.readdir(join(this.dir, 'mbx'))) {
      if (this.tomb.has(id)) { later.push(async () => { await rmrf(join(this.dir, 'mbx', id)); await rmrf(join(this.dir, 'drops', id)); }); continue; }
      const mb = newMb(id); const j = new Journal(join(this.dir, 'mbx', id), (n) => this._f(n));
      try { await j.load((st) => this._loadMbSnap(mb, st), (e) => this._applyMb(mb, e)); }
      catch (e) { await j.close().catch(() => {}); throw e; }
      if (!mb.created) { // a join that never finished: its first line was torn, no drop arrived and the invite was never marked used
        let files = []; try { files = await fsp.readdir(join(this.dir, 'drops', id)); } catch { /* none */ }
        const used = [...this.invites.values()].some((i) => i.used === id);
        if (j.n > 0 || files.length || used) { await j.close(); throw new JournalDamaged(join(this.dir, 'mbx', id), 'the mailbox has no beginning'); }
        later.unfinished.add(id); later.push(async () => { await j.close(); await rmrf(join(this.dir, 'mbx', id)); await rmrf(join(this.dir, 'drops', id)); }); continue;
      }
      mb.j = j; this.mbs.set(id, mb);
    }
    // A mailbox folder that is missing (a partial restore, a lost directory) while its drops or its used invite are still there: refuse
    // (the drops used to be deleted as if the mailbox had gone).
    for (const name of await fsp.readdir(join(this.dir, 'drops'))) {
      if (this.mbs.has(name) || this.tomb.has(name)) continue;
      let n = 0; try { n = (await fsp.readdir(join(this.dir, 'drops', name))).filter((f) => f.endsWith('.bin')).length; } catch { /* a file, not a folder */ }
      if (n) throw new JournalDamaged(join(this.dir, 'mbx', name), `the mailbox folder is missing but ${n} of its drops are there`);
    }
    for (const [, inv] of this.invites) if (inv.used && !this.mbs.has(inv.used) && !this.tomb.has(inv.used) && !later.unfinished.has(inv.used))
      throw new JournalDamaged(join(this.dir, 'mbx', inv.used), 'the mailbox folder of a used invite is missing');
    // bodies against records (pass 1: look only)
    const fix = [];          // pass 2, per mailbox: [mb, files to remove, ids whose body is missing or the wrong size]
    for (const mb of this.mbs.values()) {
      if (mb.left) continue;
      let names = []; try { names = await fsp.readdir(join(this.dir, 'drops', mb.id)); } catch { /* the folder is made in pass 2 */ }
      // A crash can leave one body without its record (drops to a mailbox are committed one at a time: the body is put in place, then
      // the record written; that sender was never told the drop was accepted). More than one means records were lost: refuse.
      const unknown = names.filter((f) => f.endsWith('.bin') && !mb.drops.has(f.slice(0, -4)));
      if (unknown.length > 1) throw new JournalDamaged(join(this.dir, 'mbx', mb.id), `${unknown.length} drop bodies have no record`);
      const rm = [], ok = new Set();
      for (const f of names) {
        const p = join(this.dir, 'drops', mb.id, f); const d = mb.drops.get(f.slice(0, -4));
        if (f.endsWith('.bin') && d && d.st === 'held') { // a body whose size isn't the recorded one is damaged: it is never served
          let size = -1; try { size = (await fsp.stat(p)).size; } catch { /* gone */ }
          if (size === d.sz) ok.add(d.id); else rm.push(p);
        } else rm.push(p); // temporary files, and bodies already acked, expired or never recorded
      }
      fix.push([mb, rm, [...mb.drops.values()].filter((d) => d.st === 'held' && !ok.has(d.id))]);
    }
    // pass 2: the store is sound; repair what a crash left
    await this.peerJ.commitLoad();
    for (const f of later) await f();
    for (const mb of this.mbs.values()) await mb.j.commitLoad();
    for (const mb of this.mbs.values()) { // an invite whose mailbox exists is used, even if the crash came before it was marked
      const inv = mb.ih && this.invites.get(mb.ih);
      if (inv && !inv.used) { await this.peerJ.append({ t: 'invuse', h: mb.ih, mid: mb.id }); inv.used = mb.id; }
    }
    for (const name of await fsp.readdir(join(this.dir, 'drops'))) if (!this.mbs.has(name) || this.mbs.get(name).left) await rmrf(join(this.dir, 'drops', name));
    for (const [mb, rm, missing] of fix) {
      await fsp.mkdir(join(this.dir, 'drops', mb.id), { recursive: true });
      for (const p of rm) await fsp.rm(p, { force: true });
      if (missing.length) console.error(`mailbox-peer: ${missing.length} drop bod${missing.length === 1 ? 'y is' : 'ies are'} missing or the wrong size; marked lost (their senders send them again)`);
      for (const d of missing) await this._setState(mb, d, 'lost', true);
    }
  }
  _applyPeer(e) {
    if (e.t === 'inv') this.invites.set(e.h, { exp: e.exp, label: e.label || '', used: null });
    else if (e.t === 'invdel') this.invites.delete(e.h);
    else if (e.t === 'invuse') { const i = this.invites.get(e.h); if (i) i.used = e.mid; }
    else if (e.t === 'mbxdel') this.tomb.add(e.id);
  }
  _release(mb, d) { // a held drop stops counting
    mb.used -= d.ch; mb.heldCount--; mb.heldBytes -= d.sz; this.usedAll -= d.ch;
    const t = (mb.tokUsed.get(d.tok) || 0) - d.ch; if (t > 0) mb.tokUsed.set(d.tok, t); else mb.tokUsed.delete(d.tok);
  }
  _addHeld(mb, d) {
    mb.used += d.ch; mb.heldCount++; mb.heldBytes += d.sz; this.usedAll += d.ch; mb.tokUsed.set(d.tok, (mb.tokUsed.get(d.tok) || 0) + d.ch);
  }
  _applyMb(mb, e) {
    if (e.c) this.c = Math.max(this.c, e.c);
    switch (e.t) {
      case 'mbx': mb.ownerHash = e.oh; mb.ih = e.ih; mb.created = e.ms; break;
      case 'tok': {
        for (const h of e.a || []) { const t = mb.tokens.get(h); if (t) t.retired = 0; else mb.tokens.set(h, { since: e.ms, retired: 0 }); this.tokIndex.set(h, mb.id); }
        for (const h of e.d || []) { const t = mb.tokens.get(h); if (t && !t.retired) t.retired = e.ms; }
        if (e.r) {
          const keep = new Set(e.r);
          for (const [h, t] of mb.tokens) if (!keep.has(h) && !t.retired) t.retired = e.ms;
          for (const h of e.r) { const t = mb.tokens.get(h); if (t) t.retired = 0; else mb.tokens.set(h, { since: e.ms, retired: 0 }); this.tokIndex.set(h, mb.id); }
        }
        break;
      }
      case 'kids': mb.kids = new Set(e.k); break;
      case 'drop': {
        const d = { id: e.id, tok: e.tok, kid: e.kid, ex: e.ex, sz: e.sz, ch: charge(e.sz), bh: e.bh, rcv: e.ms, at: e.ms, st: 'held', sq: e.sq, c: e.c, keep: e.kp };
        mb.drops.set(d.id, d); mb.byKey.set(`${d.tok}:${d.bh}`, d.id); mb.seq = Math.max(mb.seq, d.sq); this._addHeld(mb, d); break;
      }
      case 'st': {
        const d = mb.drops.get(e.id); if (!d || d.st !== 'held') break;
        this._release(mb, d); d.st = e.s; d.at = d.rcv = hour(e.ms); d.c = e.c; break;
      }
      case 'lc': mb.lastCollect = Math.max(mb.lastCollect, e.ms); mb.lastCollectLogged = mb.lastCollect; break;
      case 'left':
        mb.left = e.ms; mb.ownerHash = null; mb.kids = new Set();
        for (const d of mb.drops.values()) if (d.st === 'held') { this._release(mb, d); d.st = 'lost'; d.at = d.rcv = hour(e.ms); d.c = e.c; }
        break;
      default: break;
    }
  }
  _loadMbSnap(mb, s) {
    mb.ownerHash = s.oh; mb.ih = s.ih; mb.created = s.created; mb.kids = new Set(s.kids); mb.seq = s.seq; mb.lastCollect = mb.lastCollectLogged = s.lastCollect; mb.left = s.left;
    this.c = Math.max(this.c, s.c || 0);
    for (const [h, since, retired] of s.tokens) { mb.tokens.set(h, { since, retired }); this.tokIndex.set(h, mb.id); }
    for (const d of s.drops) { mb.drops.set(d.id, d); mb.byKey.set(`${d.tok}:${d.bh}`, d.id); if (d.st === 'held') this._addHeld(mb, d); }
  }
  _mbState(mb) {
    return { id: mb.id, oh: mb.ownerHash, ih: mb.ih, created: hour(mb.created), kids: [...mb.kids], seq: mb.seq, lastCollect: hour(mb.lastCollect), left: hour(mb.left), c: this.c,
      tokens: [...mb.tokens].map(([h, t]) => [h, hour(t.since), t.retired && Math.max(1, hour(t.retired))]),
      // a record keeps only hours, also one that an older version's snapshot brought in with its exact arrival time
      drops: [...mb.drops.values()].map((d) => (d.st === 'held' ? d : { ...d, rcv: hour(d.rcv), at: hour(d.at) })) };
  }

  // ---- invites and joining -------------------------------------------------------------------------------------------------------
  async createInvite({ label = '', days = 7 } = {}) {
    const raw = randomBytes(16), h = sha256hex(raw); days = Math.min(30, Math.max(1, Math.floor(days)));
    const exp = Math.ceil((this.now() / 1000 + days * 86400) / 3600) * 3600;          // to the hour: no exact creation time on disk
    const e = { t: 'inv', h, exp, label: this.cfg.mode === 'invite' ? String(label).slice(0, 64) : '' };
    await this.peerJ.append(e); this._applyPeer(e);
    return { invite: raw.toString('hex'), id: h.slice(0, 8), expires: exp };
  }
  listInvites() { return [...this.invites].map(([h, i]) => ({ id: h.slice(0, 8), expires: i.exp, used: !!i.used, label: i.label })); }
  async revokeInvite(idPrefix) {
    // At least 4 characters, like deleting a mailbox: one letter that happens to match one invite must not revoke it.
    if (typeof idPrefix !== 'string' || !/^[0-9a-f]{4,64}$/.test(idPrefix)) throw new PeerError(404, 'invite-unknown');
    const m = [...this.invites.keys()].filter((h) => h.startsWith(idPrefix)); if (m.length !== 1) throw new PeerError(404, 'invite-unknown');
    await this.peerJ.append({ t: 'invdel', h: m[0] }); this.invites.delete(m[0]); return true;
  }
  join(invite, ownerHash) {
    const p = this.joinQ.then(() => this._join(invite, ownerHash)); this.joinQ = p.catch(() => {}); return p;
  }
  async _join(invite, ownerHash) {
    if (!/^[0-9a-f]{32}$/.test(invite || '')) throw new PeerError(403, 'invite-unknown');
    if (!/^[0-9a-f]{64}$/.test(ownerHash || '')) throw new PeerError(400, 'bad-request');
    const h = sha256hex(Buffer.from(invite, 'hex')), inv = this.invites.get(h);
    if (!inv) throw new PeerError(403, 'invite-unknown');
    if (inv.used) { const mb = this.mbs.get(inv.used); if (mb && !mb.left && mb.ownerHash === ownerHash) return mb; throw new PeerError(403, 'invite-used'); }
    if (inv.exp * 1000 <= this.now()) throw new PeerError(403, 'invite-expired');
    if ([...this.mbs.values()].filter((m) => !m.left).length >= this.cfg.maxMailboxes) throw new PeerError(503, 'full', { retryAfter: 3600 });
    const id = hex(16), mb = newMb(id), j = new Journal(join(this.dir, 'mbx', id), (n) => this._f(n));
    try {
      await fsp.mkdir(join(this.dir, 'drops', id), { recursive: true }); await fsyncDir(join(this.dir, 'drops'));
      await j.load(() => {}, () => {}); // creates the folder
      await fsyncDir(join(this.dir, 'mbx'));
      const e = { t: 'mbx', id, oh: ownerHash, ih: h, ms: hour(this.now()) };
      await j.append(e); await fsyncDir(join(this.dir, 'mbx', id)); this._applyMb(mb, e); mb.j = j;
      await this._f('join:mbx-created');
      await this.peerJ.append({ t: 'invuse', h, mid: id }); inv.used = id;
      await this._f('join:invite-marked');
    } catch (err) {
      await j.close().catch(() => {});          // the new mailbox's log isn't the store's yet: its file handle is closed here, not left to GC
      throw err;
    }
    this.mbs.set(id, mb); return mb;
  }

  // ---- lookups ------------------------------------------------------------------------------------------------------------------
  mailbox(id) { const mb = this.mbs.get(id); return mb && !mb.left ? mb : null; }
  tokenInfo(tokHash) { // {mb, live} for a token this peer knows (live, or retired within 30 days), else null
    const mid = this.tokIndex.get(tokHash); const mb = mid && this.mbs.get(mid); const t = mb && mb.tokens.get(tokHash);
    return t ? { mb, live: !t.retired && !mb.left } : null;
  }
  liveTokens(mb) { let n = 0; for (const t of mb.tokens.values()) if (!t.retired) n++; return n; }

  async setTokens(mb, { add, del, replace, kids }) {
    return this.run(mb, async () => {
      if (mb.left) throw new PeerError(404, 'no-mailbox');
      const ms = hour(this.now()), all = [...(add || []), ...(del || []), ...(replace || [])];
      for (const h of [...(add || []), ...(replace || [])]) { const other = this.tokIndex.get(h); if (other && other !== mb.id) throw new PeerError(400, 'bad-request'); }
      if (add || del || replace) {
        const live = new Set([...mb.tokens].filter(([, t]) => !t.retired).map(([h]) => h));
        if (replace) { live.clear(); for (const h of replace) live.add(h); } else { for (const h of add || []) live.add(h); for (const h of del || []) live.delete(h); }
        if (live.size > MAX_TOKENS || all.length > 2000) throw new PeerError(400, 'bad-request');
        const e = { t: 'tok', ms }; if (add) e.a = add; if (del) e.d = del; if (replace) e.r = replace;
        await mb.j.append(e); this._applyMb(mb, e);
      }
      if (kids) { const e = { t: 'kids', k: kids }; await mb.j.append(e); this._applyMb(mb, e); }
      return { tokens: this.liveTokens(mb), kids: [...mb.kids] };
    });
  }

  // ---- drops --------------------------------------------------------------------------------------------------------------------
  _diskOk() {
    const t = this.now(); if (t - this.diskCache.at < 2000 && t >= this.diskCache.at) return this.diskCache.ok;
    let ok = true;
    try {
      const s = fs.statfsSync(this.dir); const free = Number(s.bavail) * Number(s.bsize);
      if (free < this.cfg.floorFree || Number(s.bavail) / Number(s.blocks) < this.cfg.floorFreePct) ok = false;
      if (Number(s.files) > 0 && Number(s.ffree) / Number(s.files) < this.cfg.floorInodesPct) ok = false;
    } catch { /* no statfs: no floor */ }
    this.diskCache = { at: t, ok }; return ok;
  }
  reserve(mb, tok, size) { // before the body is read; parallel uploads can't overshoot a quota
    if (this.uploads >= this.cfg.maxUploads) throw new PeerError(503, 'busy', { retryAfter: 5 });
    if (!this._diskOk()) throw new PeerError(503, 'full', { retryAfter: 300 });
    const ch = charge(size), q = this.cfg.mailboxQuota, per = Math.floor(q * this.cfg.tokenCap);
    if (mb.used + mb.reserved + ch > q) throw new PeerError(503, 'full', { retryAfter: 300 });
    if ((mb.tokUsed.get(tok) || 0) + (mb.tokRes.get(tok) || 0) + ch > per) throw new PeerError(503, 'full', { retryAfter: 300 });
    if (this.usedAll + this.reservedAll + ch > this.cfg.messageBudget) throw new PeerError(503, 'full', { retryAfter: 300 });
    mb.reserved += ch; mb.tokRes.set(tok, (mb.tokRes.get(tok) || 0) + ch); this.reservedAll += ch; this.uploads++;
    return { mb, tok, ch, done: false };
  }
  release(r) {
    if (r.done) return; r.done = true; this.uploads--; this.reservedAll -= r.ch; r.mb.reserved -= r.ch;
    const t = (r.mb.tokRes.get(r.tok) || 0) - r.ch; if (t > 0) r.mb.tokRes.set(r.tok, t); else r.mb.tokRes.delete(r.tok);
  }
  tmpPath(mb) { return join(this.dir, 'drops', mb.id, `${hex(8)}.tmp`); }
  bodyPath(mb, id) { return join(this.dir, 'drops', mb.id, `${id}.bin`); }
  // The body is already in `tmp`, written and synced. Order: rename, sync folder, append the record (synced), answer.
  async commitDrop(r, { kid, expiry, size, bodyHash, tmp }) {
    const mb = r.mb;
    try {
      return await this.run(mb, async () => {
        const fail = async (err) => { await fsp.rm(tmp, { force: true }); throw err; };
        if (mb.left || !this.mbs.has(mb.id)) return fail(new PeerError(404, 'no-mailbox'));
        const t = mb.tokens.get(r.tok); if (!t || t.retired) return fail(new PeerError(403, 'unknown-token'));
        if (!mb.kids.has(kid)) return fail(new PeerError(409, 'kid-not-accepted'));
        const dup = mb.drops.get(mb.byKey.get(`${r.tok}:${bodyHash}`) || '');
        if (dup && dup.st !== 'lost') { await fsp.rm(tmp, { force: true }); return { id: dup.id, state: publicState(dup), keepUntil: dup.keep, dup: true }; }
        const ms = this.now(), id = hex(16);
        await this._f('drop:tmp-written');
        await fsp.rename(tmp, this.bodyPath(mb, id)); await this._f('drop:renamed');
        await fsyncDir(join(this.dir, 'drops', mb.id)); await this._f('drop:dir-synced');
        const keep = Math.min(expiry, Math.floor(ms / 1000) + this.cfg.maxKeep);
        const e = { t: 'drop', id, tok: r.tok, kid, ex: expiry, sz: size, bh: bodyHash, ms, sq: mb.seq + 1, kp: keep, c: ++this.c };
        try { await mb.j.append(e); } catch (err) { if (err && err.notLogged) await fsp.rm(this.bodyPath(mb, id), { force: true }); throw err; }          // the record could not be written (a disk error): no record, no body
        this._applyMb(mb, e); this.release(r); await this._f('drop:logged');
        this._emit('drop', mb, mb.drops.get(id));
        return { id, state: 'held', keepUntil: keep, dup: false };
      });
    } finally { this.release(r); }
  }
  heldAfter(mb, seq) { const out = []; for (const d of mb.drops.values()) if (d.st === 'held' && d.sq > seq) out.push(d); return out; }
  heldById(mb, id) { const d = mb.drops.get(id); return d && d.st === 'held' ? d : null; }
  async readBody(mb, d) {
    let body;
    try { body = await fsp.readFile(this.bodyPath(mb, d.id)); } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      await this._setState(mb, d, 'lost'); return null; // the body is gone: sender will send it again
    }
    // A body changed on disk is never served (the owner couldn't open it anyway); it counts as lost, like a missing one.
    if (body.length !== d.sz || (d.bh && sha256hex(body) !== d.bh)) {
      console.error('mailbox-peer: a drop body was changed on disk; it is marked lost');
      await this._setState(mb, d, 'lost'); await fsp.rm(this.bodyPath(mb, d.id), { force: true }); return null;
    }
    return body;
  }
  async _setState(mb, d, s, noRun = false) {
    const go = async () => {
      if (d.st !== 'held') return false;
      const e = { t: 'st', id: d.id, s, ms: hour(this.now()), c: ++this.c };
      await mb.j.append(e); await this._f('state:logged'); this._applyMb(mb, e); mb.scrubDue = mb.scrubDue || this.now();
      if (s !== 'lost') await fsp.rm(this.bodyPath(mb, d.id), { force: true });
      this._emit('state', mb, d); return true;
    };
    return noRun ? go() : this.run(mb, go);
  }
  async ack(mb, id, result) { // record first, then the body is deleted
    return this.run(mb, async () => { const d = mb.drops.get(id); if (!d || d.st !== 'held') return false; return this._setState(mb, d, result === 'stored' ? 'collected' : 'discarded', true); });
  }
  async touchCollect(mb) {
    const t = this.now(), prev = mb.lastCollect; mb.lastCollect = t;
    // on disk only the hour, written once an hour; the exact time stays in memory (prevCollectAt, the two-installs warning)
    if (hour(t) > mb.lastCollectLogged) { mb.lastCollectLogged = hour(t); await this.run(mb, async () => { if (!mb.left) await mb.j.append({ t: 'lc', ms: hour(t) }); }); }
    return prev;
  }
  async leave(mb) {
    return this.run(mb, async () => {
      if (mb.left) return;
      const e = { t: 'left', ms: hour(this.now()), c: ++this.c };
      await mb.j.append(e); await this._f('leave:logged'); this._applyMb(mb, e);
      await rmrf(join(this.dir, 'drops', mb.id)); this._emit('left', mb);
    });
  }
  async deleteMailbox(id) {
    const mb = this.mbs.get(id); if (!mb) return false;
    await this.run(mb, async () => {
      await this.peerJ.append({ t: 'mbxdel', id }); this.tomb.add(id); await this._f('mbxdel:logged');
      for (const d of mb.drops.values()) if (d.st === 'held') this._release(mb, d);
      for (const h of mb.tokens.keys()) this.tokIndex.delete(h);
      this.mbs.delete(id); await mb.j.close(); await rmrf(join(this.dir, 'mbx', id)); await rmrf(join(this.dir, 'drops', id));
    });
    this._emit('left', mb); return true;
  }

  // ---- status for senders --------------------------------------------------------------------------------------------------------
  dropsOfTokens(toks, since = 0) { // every drop (held or recorded) of these tokens, changed after `since`
    const set = new Set(toks), out = [];
    for (const t of set) { const info = this.tokenInfo(t); if (!info) continue; for (const d of info.mb.drops.values()) if (d.tok === t && d.c > since) out.push(d); }
    return out;
  }
  copyOf(mb, tok, bodyHash) { const d = mb.drops.get(mb.byKey.get(`${tok}:${bodyHash}`) || ''); return d && d.st !== 'lost' ? d : null; }
  findDrop(toks, id) { for (const t of toks) { const info = this.tokenInfo(t); const d = info && info.mb.drops.get(id); if (d && d.tok === t) return d; } return null; }

  // ---- housekeeping --------------------------------------------------------------------------------------------------------------
  async sweep() {
    const now = this.now();
    for (const mb of [...this.mbs.values()]) {
      if (mb.left) { if (now - mb.left > RECORD_KEEP) await this.deleteMailbox(mb.id); continue; }
      if (now - (mb.lastCollect || mb.created) > this.cfg.idleDelete * 1000) { await this.deleteMailbox(mb.id); continue; }
      for (const d of [...mb.drops.values()]) {
        if (d.st === 'held' && d.keep * 1000 <= now) await this._setState(mb, d, 'expired');
        else if (d.st !== 'held' && now - d.at > RECORD_KEEP) { mb.drops.delete(d.id); if (mb.byKey.get(`${d.tok}:${d.bh}`) === d.id) mb.byKey.delete(`${d.tok}:${d.bh}`); }
      }
      for (const [h, t] of [...mb.tokens]) if (t.retired && now - t.retired > RECORD_KEEP) { mb.tokens.delete(h); this.tokIndex.delete(h); }
      // also within about an hour after a drop stops being held: its 'drop' line, with the exact arrival time, leaves the log
      if (mb.j.lines > 3000 || mb.j.bytes > 4 << 20 || (mb.scrubDue && now - mb.scrubDue >= HOUR)) { mb.scrubDue = 0; await this.run(mb, () => mb.j.snapshot(this._mbState(mb))); }
    }
    if (this.peerJ.lines > 3000) await this.peerJ.snapshot(this._peerState());
  }
  async compact(mb) { await this.run(mb, () => mb.j.snapshot(this._mbState(mb))); }
  _peerState() { return { invites: Object.fromEntries([...this.invites].map(([h, i]) => [h, { ...i, exp: Math.ceil(i.exp / 3600) * 3600 }])), tomb: [...this.tomb], c: this.c }; }
  // At start: compact every journal, so the exact times an older version wrote (and the arrival lines of drops already collected)
  // leave the disk. Cheap: one snapshot per mailbox.
  async scrub() { for (const mb of this.mbs.values()) await this.compact(mb); await this.peerJ.snapshot(this._peerState()); }          // left mailboxes too: their records stay 30 days
  stats() {
    let held = 0, bytes = 0, n = 0; for (const mb of this.mbs.values()) { if (mb.left) continue; n++; held += mb.heldCount; bytes += mb.heldBytes; }
    return { mailboxes: n, heldDrops: held, heldBytes: bytes, charged: this.usedAll, messageBudget: this.cfg.messageBudget, diskBudget: this.cfg.diskBudget };
  }
  async close() { for (const mb of this.mbs.values()) await mb.j.close(); await this.peerJ.close(); }
}
