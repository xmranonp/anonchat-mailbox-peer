#!/usr/bin/env node
// mailbox-peer daemon:  node bin/peer.mjs --conf /etc/anonchat-mailbox-peer/peer.conf
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { loadConf, checkStartup } from '../lib/config.mjs';
import { Store } from '../lib/store.mjs';
import { createPeer } from '../lib/peer.mjs';
import { createAdmin } from '../lib/admin.mjs';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
let cfg;
try { cfg = loadConf(arg('--conf', '/etc/anonchat-mailbox-peer/peer.conf')); checkStartup(cfg); } // refuses to start when mailboxes x quota don't fit in 80 % of the budget
catch (e) { console.error(`mailbox-peer: ${e.message}`); process.exit(1); }
let store;
try { store = await Store.open(cfg.dataDir, cfg); }
catch (e) { if (e.code === 'EJOURNAL') { console.error(`mailbox-peer: ${e.message}`); process.exit(3); } throw e; } // 3: damaged data, don't restart
await store.scrub();          // times on disk to the hour, also those an older version wrote
const peer = createPeer({ store, cfg });
const admin = createAdmin({ store, cfg, counters: peer.counters });
const listen = async (server, sock, mode) => {
  await fsp.mkdir(path.dirname(sock), { recursive: true }); await fsp.rm(sock, { force: true });
  await new Promise((ok, bad) => { server.once('error', bad); server.listen(sock, ok); }); fs.chmodSync(sock, mode);
};
await listen(peer.server, cfg.socket, 0o660); await listen(admin, cfg.adminSocket, 0o600);
const timer = setInterval(() => store.sweep().catch(() => {}), 60000); timer.unref();
console.log(`mailbox-peer ready: ${store.stats().mailboxes} mailboxes, ${store.stats().heldDrops} held drops`); // counters only, no identifiers
const stop = async () => { clearInterval(timer); peer.close(); peer.server.close(); admin.close(); await store.close(); process.exit(0); };
process.on('SIGTERM', stop); process.on('SIGINT', stop);
