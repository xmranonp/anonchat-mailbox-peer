import test from 'node:test';
import assert from 'node:assert/strict';
import { parseConf, checkStartup, parseSize, parseDuration, DEFAULTS, resolve } from '../lib/config.mjs';

test('defaults: 5 GiB budget, 80 % for messages, 25 mailboxes of 160 MiB, 7 days, 90 days, 50 %', () => {
  const c = parseConf('');
  assert.equal(c.diskBudget, 5 * 1024 ** 3); assert.equal(c.messageBudget, 4 * 1024 ** 3); assert.equal(c.maxMailboxes, 25); assert.equal(c.mailboxQuota, 160 * 1024 ** 2);
  assert.equal(c.maxKeep, 7 * 86400); assert.equal(c.idleDelete, 90 * 86400); assert.equal(c.tokenCap, 0.5); assert.equal(c.mode, 'private');
  assert.doesNotThrow(() => checkStartup(c)); // 25 x 160 MiB = 4000 MiB <= 4096 MiB
});
test('at 10 GiB: 8 GiB for messages, 50 mailboxes still fit', () => {
  const c = parseConf('disk_budget = 10GiB\nmax_mailboxes = 50'); assert.equal(c.messageBudget, 8 * 1024 ** 3); assert.doesNotThrow(() => checkStartup(c));
});
test('the start-up check refuses mailboxes x quota above 80 % of the budget', () => {
  assert.throws(() => checkStartup(parseConf('max_mailboxes = 26')), /exceeds 80%/);
  assert.throws(() => checkStartup(parseConf('mailbox_quota = 200MiB')), /exceeds 80%/);
  assert.doesNotThrow(() => checkStartup(parseConf('disk_budget = 5GiB\nmax_mailboxes = 25\nmailbox_quota = 163MiB')));
});
test('units are binary; durations; comments; mistakes are errors', () => {
  assert.equal(parseSize('1GiB'), 1073741824); assert.equal(parseSize('512 KiB'), 524288); assert.equal(parseSize('100'), 100);
  assert.equal(parseDuration('7d'), 604800); assert.equal(parseDuration('90 d'), 7776000); assert.equal(parseDuration('30m'), 1800);
  assert.equal(parseConf('# comment\nmode = invite # trailing\n').mode, 'invite');
  for (const bad of ['disk_budget = lots', 'mode = open', 'nothing = 1', 'just words', 'token_cap = 0%', 'token_cap = 150%', 'max_keep = 7weeks']) assert.throws(() => parseConf(bad), undefined, bad);
});

test('values outside their range are refused with the setting named (found by fuzzing)', () => {
  for (const [bad, name] of [['stranger_rate = abc', /bad number/], ['stranger_rate = 0', /stranger_rate/], ['stranger_rate = 10/s', /bad number/], ['stranger_burst = 0', /stranger_burst/],
    ['stranger_burst = Infinity', /bad number/], ['max_keep = 0', /max_keep/], ['max_keep = 1', /max_keep/], ['max_keep = 9999d', /max_keep/], ['idle_delete = 0', /idle_delete/],
    ['max_uploads = 0', /max_uploads/], ['max_mailboxes = 0', /max_mailboxes/], ['mailbox_quota = 0', /mailbox_quota/], ['mailbox_quota = 1KiB', /mailbox_quota/], ['disk_budget = 0', /disk_budget/]])
    assert.throws(() => parseConf(bad), name, bad);
  for (const good of ['stranger_rate = 0.5', 'stranger_rate = 10', 'stranger_burst = 1', 'max_keep = 1h', 'max_keep = 30d', 'idle_delete = 1d', 'max_uploads = 1', 'mailbox_quota = 1MiB', 'floor_free = 0'])
    assert.doesNotThrow(() => parseConf(good), good);
});
