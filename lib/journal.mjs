// An append-only log with checksums plus snapshots. Every append is synced before it returns.
import fsp from 'node:fs/promises';
import { join } from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';

const crc = (s) => (zlib.crc32 ? zlib.crc32(s) : createHash('sha1').update(s).digest().readUInt32BE(0)).toString(16).padStart(8, '0');
// Damage that a crash can't explain: a bad line with good lines after it, a gap in the numbering (a missing snapshot), an unreadable
// snapshot. The peer refuses to start and leaves the files as they are, so nothing more is lost (found by fuzzing: such damage used to
// be cut off like a torn last line, and the drops recorded after it were deleted).
export class JournalDamaged extends Error {
  constructor(dir, what) { super(`the journal in ${dir} is damaged (${what}). Nothing was changed. Stop the peer, keep a copy of ${dir}, and see section 8 of the operator guide (/opt/anonchat-mailbox-peer/current/OPERATOR-GUIDE.md).`); this.code = 'EJOURNAL'; this.dir = dir; }
}
export async function fsyncDir(dir) { const h = await fsp.open(dir, 'r'); try { await h.sync(); } finally { await h.close(); } }
export async function writeFileSynced(path, data) { const h = await fsp.open(path, 'w'); try { await h.writeFile(data); await h.sync(); } finally { await h.close(); } }

export class Journal {
  constructor(dir, fault = () => {}) { this.dir = dir; this.fault = fault; this.n = 0; this.snapN = 0; this.lines = 0; this.bytes = 0; this.fh = null; this.q = Promise.resolve(); }
  get logPath() { return join(this.dir, 'log'); }
  get snapPath() { return join(this.dir, 'snap.json'); }
  // onSnap(obj) for the snapshot, then onEntry(entry) for every log entry after it. Returns whether the last line was torn.
  async load(onSnap, onEntry) {
    await fsp.mkdir(this.dir, { recursive: true });
    let snap = null;
    let snapText = null; try { snapText = await fsp.readFile(this.snapPath, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (snapText !== null) { try { snap = JSON.parse(snapText); } catch { throw new JournalDamaged(this.dir, 'the snapshot can\'t be read'); }
      // n is 0 in a snapshot of a journal that had no entry yet: 0.2.3 and 0.2.4 wrote one for the peer's journal at a new store's first
      // start, and refused it at every start after (entries logged since didn't help). Its checksum below still has to match.
      if (!snap || !Number.isSafeInteger(snap.n) || snap.n < 0 || typeof snap.state !== 'object' || !snap.state) throw new JournalDamaged(this.dir, 'the snapshot is incomplete');
      // Snapshots written since the fuzzing carry a checksum of their state: a changed byte that still reads as JSON is caught too.
      if (snap.sum !== undefined && snap.sum !== crc(JSON.stringify(snap.state))) throw new JournalDamaged(this.dir, 'the snapshot\'s checksum is wrong'); }
    // An error from onSnap/onEntry means a record we can't use (damage); an error reading the files (permissions, a disk error) is
    // reported as itself, so the operator isn't told to restore a backup when the files are fine.
    const use = (fn, x, what) => { try { fn(x); } catch (e) { throw new JournalDamaged(this.dir, `${what} can't be used: ${e.message}`); } };
    if (snap) { this.snapN = this.n = snap.n; use(onSnap, snap.state, 'the snapshot'); }
    let text = ''; try { text = await fsp.readFile(this.logPath, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const parse = (line) => { if (line.indexOf(' ') !== 8 || crc(line.slice(9)) !== line.slice(0, 8)) return null; try { const e = JSON.parse(line.slice(9)); return e && Number.isSafeInteger(e.n) ? e : null; } catch { return null; } };
    let good = 0, torn = false, pos = 0;
    while (pos < text.length) {
      const nl = text.indexOf('\n', pos); if (nl < 0) { torn = true; break; }
      const e = parse(text.slice(pos, nl));
      if (!e) {
        // A crash can only tear the last line. A good line further on means damage in the middle: refuse, change nothing.
        if (text.slice(nl + 1).split('\n').some((l) => parse(l))) throw new JournalDamaged(this.dir, 'a damaged line with good lines after it');
        torn = true; break;
      }
      pos = nl + 1; good = pos;
      if (e.n <= this.snapN) continue; // already inside the snapshot
      if (e.n !== this.n + 1) throw new JournalDamaged(this.dir, snap || this.n ? `entry ${this.n + 1} is missing` : 'the log starts after a snapshot that is missing');
      this.n = e.n; this.lines++; use(onEntry, e, `entry ${e.n}`);
    }
    // A torn last line is cut off, but only once the whole start has succeeded (commitLoad, or the first append): a peer that then
    // refuses to start leaves every file as it found it.
    this.bytes = Buffer.byteLength(text.slice(0, good));
    this.cutTo = torn ? this.bytes : null;
    return { torn };
  }
  async commitLoad() {
    if (this.cutTo !== null && this.cutTo !== undefined) { await fsp.truncate(this.logPath, this.cutTo); this.cutTo = null; }
    if (!this.fh) this.fh = await fsp.open(this.logPath, 'a');
  }
  append(entry) { // serialized; resolves with the entry's number once synced to disk
    const run = async () => {
      if (this.closed) throw Object.assign(new Error('journal closed'), { code: 'ECLOSED' });          // the mailbox was deleted meanwhile
      if (this.broken) throw this.broken;
      if (!this.fh || this.cutTo !== null && this.cutTo !== undefined) await this.commitLoad();
      const e = { n: this.n + 1, ...entry }; const body = JSON.stringify(e);
      const line = `${crc(body)} ${body}\n`;
      // A write or sync that fails (a full disk, a disk error) is taken back, so the log never keeps a line whose number wasn't counted
      // (the next start would refuse it). If even that fails, this journal takes no more writes until the peer restarts.
      const undo = async (err) => { try { await this.fh.truncate(this.bytes); await this.fh.sync(); } catch { this.broken = err; } if (err && typeof err === 'object') err.notLogged = true; throw err; };
      try { await this.fh.write(line); } catch (err) { await undo(err); }
      await this.fault('log:written');          // tests: a crash here leaves the line on disk, as a real one would
      try { await this.fh.sync(); } catch (err) { await undo(err); }
      this.n = e.n; this.lines++; this.bytes += Buffer.byteLength(line); return e.n;
    };
    const p = this.q.then(run, run); this.q = p.catch(() => {}); return p;
  }
  // Writes a snapshot of the state as of entry n, then starts a fresh log.
  async snapshot(state) {
    const run = async () => {
      if (this.closed) throw Object.assign(new Error('journal closed'), { code: 'ECLOSED' });
      if (this.cutTo !== null && this.cutTo !== undefined) await this.commitLoad();          // the torn tail is cut before the log is replaced
      // Nothing logged yet: nothing to keep. A 0-numbered snapshot an older release left is removed (its state is empty by construction),
      // so going back to that release (an update that rolls back) doesn't meet it again.
      if (this.n === 0 && this.snapN === 0) {
        try { await fsp.unlink(this.snapPath); await fsyncDir(this.dir); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        return;
      }
      const tmp = join(this.dir, 'snap.tmp');
      await writeFileSynced(tmp, JSON.stringify({ n: this.n, state, sum: crc(JSON.stringify(state)) })); await this.fault('snap:written');
      await fsp.rename(tmp, this.snapPath); await fsyncDir(this.dir); await this.fault('snap:renamed');
      this.snapN = this.n;
      const nl = join(this.dir, 'log.new'); await writeFileSynced(nl, '');
      if (this.fh) { const fh = this.fh; this.fh = null; await fh.close(); } await fsp.rename(nl, this.logPath); await fsyncDir(this.dir); await this.fault('snap:logrotated');
      this.fh = await fsp.open(this.logPath, 'a'); this.lines = 0; this.bytes = 0;
    };
    const p = this.q.then(run, run); this.q = p.catch(() => {}); return p;
  }
  async close() { this.closed = true; await this.q.catch(() => {}); if (this.fh) { await this.fh.close(); this.fh = null; } }
}
