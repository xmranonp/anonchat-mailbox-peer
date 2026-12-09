// Small helpers for check.sh (run with the bundled Node).
//   damaged DIR              make a store in DIR/data with a damaged line in the middle of its journal (the peer must refuse it: exit 3)
//   connect HOST PORT        try a TCP connection; prints "connected" or the error code (inside the peer's namespace: must fail)
//   socks-hello ADDR SOCKS   GET /swarm/v1/hello on ADDR (.anyone) through a SOCKS5 proxy host:port; prints the status and the time
import net from 'node:net';
import fs from 'node:fs';
import { join } from 'node:path';

const [cmd, a1, a2] = process.argv.slice(2);
const lib = new URL('../../lib/', import.meta.url);

if (cmd === 'damaged') {
  const { Store } = await import(new URL('store.mjs', lib)); const { parseConf } = await import(new URL('config.mjs', lib));
  const s = await Store.open(join(a1, 'data'), parseConf('disk_budget=64MiB\nmax_mailboxes=1\nmailbox_quota=16MiB\n'));
  for (let i = 0; i < 3; i++) await s.createInvite({});
  await s.close();
  const f = join(a1, 'data', 'peer', 'log'), b = fs.readFileSync(f); b[20] ^= 0x20; fs.writeFileSync(f, b);
  fs.writeFileSync(join(a1, 'peer.conf'), `disk_budget=64MiB\nmax_mailboxes=1\nmailbox_quota=16MiB\ndata_dir=${join(a1, 'data')}\nsocket=${join(a1, 'p.sock')}\nadmin_socket=${join(a1, 'a.sock')}\n`);
  console.log('ok');
} else if (cmd === 'connect') {
  const s = net.connect({ host: a1, port: Number(a2), timeout: 5000 });
  s.on('connect', () => { console.log('connected'); process.exit(0); });
  s.on('timeout', () => { console.log('ETIMEDOUT'); process.exit(0); });
  s.on('error', (e) => { console.log(e.code || e.message); process.exit(0); });
} else if (cmd === 'socks-hello') {
  const [h, p] = a2.split(':'); const t0 = Date.now();
  const s = net.connect({ host: h, port: Number(p) }); let stage = 0, buf = Buffer.alloc(0);
  const done = (m) => { console.log(m); s.destroy(); process.exit(0); };
  s.setTimeout(150000, () => done('timeout'));
  s.on('error', (e) => done('error ' + (e.code || e.message)));
  s.on('connect', () => s.write(Buffer.from([5, 1, 0])));
  s.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    if (stage === 0 && buf.length >= 2) { buf = buf.subarray(2); stage = 1; const host = Buffer.from(a1); s.write(Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([0, 80])])); }
    if (stage === 1 && buf.length >= 10) {
      if (buf[1] !== 0) return done(`socks-error ${buf[1]}`);
      buf = buf.subarray(10); stage = 2; s.write(`GET /swarm/v1/hello HTTP/1.1\r\nHost: ${a1}\r\nConnection: close\r\n\r\n`);
    }
    if (stage === 2) { const m = /^HTTP\/1\.1 (\d+)/.exec(buf.toString()); if (m) done(`${m[1]} ${((Date.now() - t0) / 1000).toFixed(1)}s`); }
  });
} else { console.error('usage: check-helper.mjs damaged DIR | connect HOST PORT | socks-hello ADDR SOCKS'); process.exit(2); }
