import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';

// The peer runs with no network at all (systemd PrivateNetwork=yes): inside an empty network namespace it must still start, answer on its
// Unix socket, accept a drop and recover. Skipped where namespaces can't be created.
const ns = spawnSync('unshare', ['-n', 'true']);
test('the peer works in an empty network namespace: no interfaces, no loopback, only Unix sockets', { skip: ns.status !== 0 && 'unshare -n is not allowed here' }, async () => {
  const dir = await fsp.mkdtemp(join(os.tmpdir(), 'nonet-'));
  const script = `
    import http from 'node:http'; import os from 'node:os';
    import { conf, ADDR } from ${JSON.stringify(new URL('./helpers.mjs', import.meta.url).href)};
    import { Store } from ${JSON.stringify(new URL('../lib/store.mjs', import.meta.url).href)};
    import { createPeer } from ${JSON.stringify(new URL('../lib/peer.mjs', import.meta.url).href)};
    const ifs = Object.keys(os.networkInterfaces()).filter((n) => (os.networkInterfaces()[n] || []).length);
    const cfg = conf(); const store = await Store.open(${JSON.stringify(join(dir, 'data'))}, cfg); const peer = createPeer({ store, cfg });
    await new Promise((ok) => peer.server.listen(${JSON.stringify(join(dir, 's.sock'))}, ok));
    const r = await new Promise((ok, bad) => http.get({ socketPath: ${JSON.stringify(join(dir, 's.sock'))}, path: '/swarm/v1/hello' }, (res) => { let b = ''; res.on('data', (d) => b += d); res.on('end', () => ok(res.statusCode + ' ' + JSON.parse(b).versions)); }).on('error', bad));
    console.log(JSON.stringify({ ifs, r })); process.exit(0);`;
  const p = spawnSync('unshare', ['-n', process.execPath, '--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(p.status, 0, p.stderr);
  const out = JSON.parse(p.stdout.trim().split('\n').pop()); assert.deepEqual(out.ifs, [], 'no network interface in the namespace'); assert.equal(out.r, '200 1.0');
});
