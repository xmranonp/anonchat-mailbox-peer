import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { vectors } from '../tools/make-vectors.mjs';
import { openDrop } from '../lib/seal.mjs';

const file = JSON.parse(readFileSync(new URL('./swarm-vectors.json', import.meta.url), 'utf8'));
test('swarm-vectors.json is exactly what the code produces now (a change to the format must change the file on purpose)', () => assert.deepEqual(vectors(), file));
test('the published sealed drop opens with the published key, to the published envelope', () => {
  const body = Buffer.from(file.drop.body, 'hex');
  assert.equal(body.length, file.drop.size);
  assert.deepEqual(openDrop({ body, peerAddress: file.peerAddress, sk: Buffer.from(file.recipient.sk, 'hex'), pk: Buffer.from(file.recipient.pk, 'hex'), expiry: file.drop.expiry }), file.drop.env);
});
