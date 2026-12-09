// peer.conf: "key = value" lines; sizes in binary units (GiB, MiB, KiB), durations in s/m/h/d, token_cap as a percentage.
import { readFileSync } from 'node:fs';

const UNIT = { b: 1, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4 };
export function parseSize(v) { const m = /^\s*(\d+(?:\.\d+)?)\s*(b|kib|mib|gib|tib)?\s*$/i.exec(String(v)); if (!m) throw new Error(`bad size: ${v}`); return Math.floor(Number(m[1]) * UNIT[(m[2] || 'b').toLowerCase()]); }
export function parseDuration(v) { const m = /^\s*(\d+)\s*(s|m|h|d)?\s*$/i.exec(String(v)); if (!m) throw new Error(`bad duration: ${v}`); return Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[(m[2] || 's').toLowerCase()]; }
const pct = (v) => { const m = /^\s*(\d+(?:\.\d+)?)\s*%?\s*$/.exec(String(v)); if (!m || Number(m[1]) <= 0 || Number(m[1]) > 100) throw new Error(`bad percentage: ${v}`); return Number(m[1]) / 100; };
const int = (v) => { if (!/^\d+$/.test(String(v).trim())) throw new Error(`bad number: ${v}`); return Number(v); };
const num = (v) => { if (!/^\d+(?:\.\d+)?$/.test(String(v).trim())) throw new Error(`bad number: ${v}`); return Number(v); };
// A value outside its sensible range is an error at start-up, not a peer that quietly misbehaves (found by fuzzing: a typo in
// stranger_rate switched the limit for strangers off, max_keep = 0 expired every drop at once, max_uploads = 0 refused every upload).
const range = (name, v, lo, hi, unit = '') => { if (!(v >= lo && v <= hi)) throw new Error(`${name} must be between ${lo}${unit} and ${hi}${unit} (it is ${v}${unit})`); return v; };

export const DEFAULTS = {
  mode: 'private', disk_budget: '5GiB', max_mailboxes: '25', mailbox_quota: '160MiB', max_keep: '7d', idle_delete: '90d', token_cap: '50%',
  socket: '/run/anonchat-mailbox-peer/peer.sock', admin_socket: '/run/anonchat-mailbox-peer/admin.sock', data_dir: '/var/lib/anonchat-mailbox-peer/data',
  peer_address: '', stranger_rate: '10', stranger_burst: '50', floor_free: '256MiB', floor_free_pct: '5%', floor_inodes_pct: '10%',
  max_uploads: '32',
};
export function parseConf(text) {
  const raw = {};
  for (const line of String(text).split('\n')) {
    const t = line.replace(/#.*/, '').trim(); if (!t) continue;
    const m = /^([a-z_]+)\s*=\s*(.*)$/.exec(t); if (!m) throw new Error(`bad line in peer.conf: ${t}`);
    if (!(m[1] in DEFAULTS)) throw new Error(`unknown setting: ${m[1]}`);
    raw[m[1]] = m[2].trim();
  }
  return resolve({ ...DEFAULTS, ...raw });
}
export function resolve(r) {
  if (!['private', 'invite'].includes(r.mode)) throw new Error('mode must be private or invite');
  const c = {
    mode: r.mode, diskBudget: parseSize(r.disk_budget), maxMailboxes: int(r.max_mailboxes), mailboxQuota: parseSize(r.mailbox_quota),
    maxKeep: parseDuration(r.max_keep), idleDelete: parseDuration(r.idle_delete), tokenCap: pct(r.token_cap),
    socket: r.socket, adminSocket: r.admin_socket, dataDir: r.data_dir, peerAddress: r.peer_address,
    strangerRate: Number(r.stranger_rate), strangerBurst: Number(r.stranger_burst),
    floorFree: parseSize(r.floor_free), floorFreePct: pct(r.floor_free_pct), floorInodesPct: pct(r.floor_inodes_pct), maxUploads: int(r.max_uploads),
  };
  c.strangerRate = range('stranger_rate', num(r.stranger_rate), 0.01, 100000, ' per second');
  c.strangerBurst = range('stranger_burst', int(r.stranger_burst), 1, 1000000);
  range('max_keep', c.maxKeep, 3600, 30 * 86400, ' s');
  range('idle_delete', c.idleDelete, 86400, 3650 * 86400, ' s');
  range('max_uploads', c.maxUploads, 1, 10000);
  range('max_mailboxes', c.maxMailboxes, 1, 100000);
  range('mailbox_quota', c.mailboxQuota, 1024 ** 2, 1024 ** 4, ' bytes');
  range('disk_budget', c.diskBudget, 16 * 1024 ** 2, 1024 ** 5, ' bytes');
  c.messageBudget = Math.floor(c.diskBudget * 0.8);
  return c;
}
// Start-up rule: mailboxes x quota must fit in 80 % of the budget.
export function checkStartup(c) {
  if (c.maxMailboxes * c.mailboxQuota > c.messageBudget) throw new Error(`max_mailboxes x mailbox_quota (${c.maxMailboxes} x ${c.mailboxQuota}) exceeds 80% of disk_budget (${c.messageBudget})`);
}
export const loadConf = (path) => parseConf(readFileSync(path, 'utf8'));
