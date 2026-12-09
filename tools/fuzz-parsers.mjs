// Fuzzing the peer's parsers: the config file, the seal (openDrop) and HPKE.
//   config: every input either throws a clear error or gives a configuration whose numbers are all finite and sensible;
//   seal: any change to a sealed drop (bit flips, truncation, wrong size, wrong key, other expiry or address) is refused, never opened.
// Usage: node tools/fuzz-parsers.mjs [--seed N] [--n N]
import { parseConf, DEFAULTS, checkStartup } from '../lib/config.mjs';
import { sealDrop, openDrop, STEPS } from '../lib/seal.mjs';
import { generateKeyPair } from '../lib/hpke.mjs';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? Number(process.argv[i + 1]) : d; };
const SEED = arg('--seed', Date.now() % 1e9), N = arg('--n', 3000);
let s = SEED >>> 0; const rnd = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = (a) => a[Math.floor(rnd() * a.length)], int = (n) => Math.floor(rnd() * n);
const problems = []; const fail = (what, ctx) => { if (problems.filter((p) => p.what === what).length < 3) console.log('PROBLEM', what, JSON.stringify(ctx).slice(0, 300)); problems.push({ what, ctx }); };

// ---- config ----
const vals = ['0', '1', '-1', '10', '1.5', '1e3', 'abc', '', ' ', '10/s', '5 GiB', '5GiB', '5gb', '0GiB', '9999999999TiB', '160MiB', '7d', '0d', '90', '50%', '0%', '101%', '100%',
  'private', 'invite', 'public', 'NaN', 'Infinity', '0x10', '1_000', '５', '10 # comment', '"10"', '/tmp/x', '../x', 'a'.repeat(300)];
const finite = (x) => typeof x === 'number' && Number.isFinite(x);
let confOk = 0, confRefused = 0;
for (let i = 0; i < N; i++) {
  const lines = [];
  for (let k = 0; k < 1 + int(4); k++) lines.push(`${pick(Object.keys(DEFAULTS))}${pick(['=', ' = ', '=  '])}${pick(vals)}`);
  if (rnd() < 0.1) lines.push(pick(['garbage line', 'unknown_key=1', '=1', 'MODE=private', '# only a comment', '\u0000', 'mode=private\r']));
  let c; try { c = parseConf(lines.join('\n')); } catch { confRefused++; continue; }
  confOk++;
  const bad = [];
  for (const k of ['diskBudget', 'maxMailboxes', 'mailboxQuota', 'maxKeep', 'idleDelete', 'tokenCap', 'strangerRate', 'strangerBurst', 'floorFree', 'floorFreePct', 'floorInodesPct', 'maxUploads', 'messageBudget']) if (!finite(c[k]) || c[k] < 0) bad.push(`${k}=${c[k]}`);
  if (c.strangerRate === 0 || c.strangerBurst < 1) bad.push(`stranger limits unusable: rate ${c.strangerRate}, burst ${c.strangerBurst}`);
  if (c.maxUploads < 1) bad.push(`max_uploads ${c.maxUploads}`);
  if (c.maxKeep < 3600) bad.push(`max_keep ${c.maxKeep} s (under an hour)`);
  if (c.diskBudget === 0 || c.mailboxQuota === 0 || c.maxMailboxes === 0) { try { checkStartup(c); if (c.mailboxQuota === 0 || c.diskBudget === 0) bad.push('zero budget or quota accepted at start-up'); } catch { /* refused at start-up: fine */ } }
  if (bad.length) fail('config accepted with unusable values', { conf: lines, bad });
}
console.log(`config: ${confOk} accepted, ${confRefused} refused`);

// ---- seal ----
const addr = 'p'.repeat(56) + '.anyone', other = 'q'.repeat(56) + '.anyone';
const k1 = generateKeyPair(), k2 = generateKeyPair(); const expiry = 1794000000 - (1794000000 % 3600);
let opened = 0, refused = 0;
const tries = Math.max(200, Math.floor(N / 10));
for (let i = 0; i < tries; i++) {
  const env = { v: 'x'.repeat(int(5000)), n: i }; const { body } = sealDrop({ env, peerAddress: addr, pk: k1.pk, expiry, minStep: pick([0, 0, 65536, 524288]) });
  const ok = openDrop({ body, peerAddress: addr, sk: k1.sk, pk: k1.pk, expiry }); if (ok.n !== i) fail('a good drop did not open to the same envelope', { i });
  const variants = [];
  const flip = Buffer.from(body); const pos = int(flip.length); flip[pos] ^= 1 << int(8); variants.push(['one bit flipped at ' + pos, { body: flip }]);
  variants.push(['truncated', { body: body.subarray(0, body.length - 1 - int(100)) }]);
  variants.push(['padded to another step', { body: Buffer.concat([body, Buffer.alloc((STEPS.find((x) => x > body.length) || body.length + 4096) - body.length)]) }]);
  variants.push(['other key', { sk: k2.sk, pk: k2.pk }]);
  variants.push(['other address', { peerAddress: other }]);
  variants.push(['other expiry', { expiry: expiry + 3600 }]);
  const z = Buffer.from(body); z.fill(0, 0, 65); variants.push(['zeroed enc', { body: z }]);
  for (const [what, v] of variants) {
    try { openDrop({ body, peerAddress: addr, sk: k1.sk, pk: k1.pk, expiry, ...v }); opened++; fail('a changed drop opened', { what }); }
    catch (e) { refused++; if (!(e instanceof Error)) fail('refusal is not an Error', { what, e: String(e) }); }
  }
}
console.log(`seal: ${tries} drops sealed and opened; ${refused} changed copies refused, ${opened} opened`);
console.log(`\nseed ${SEED}: ${problems.length} problem(s)`);
process.exit(problems.length ? 1 : 0);
