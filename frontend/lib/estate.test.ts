import test from 'node:test';
import assert from 'node:assert/strict';
import {
  alertLabel,
  alertTone,
  formatBytes,
  formatMib,
  usagePercent,
  usageTone,
  webhookOutcome,
} from './estate';

test('formatMib switches to GiB at 1024 and keeps one decimal below 10', () => {
  assert.equal(formatMib(310), '310 MiB');
  assert.equal(formatMib(1536), '1.5 GiB');
  assert.equal(formatMib(2560), '2.5 GiB');
  assert.equal(formatMib(12288), '12 GiB');
  assert.equal(formatMib(null), '—');
  assert.equal(formatMib(undefined), '—');
});

test('formatBytes picks a readable unit', () => {
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(26856795), '26 MiB');
  assert.equal(formatBytes(5 * 1024 * 1024 + 300 * 1024), '5.3 MiB');
  assert.equal(formatBytes(27.9e9), '26 GiB');
  assert.equal(formatBytes(null), '—');
});

test('usagePercent is null without a cap, and clamped', () => {
  assert.equal(usagePercent(310, 1536), 20);
  assert.equal(usagePercent(310, null), null);
  assert.equal(usagePercent(null, 900), null);
  assert.equal(usagePercent(2000, 900), 100);
  assert.equal(usagePercent(10, 0), null);
});

test('usageTone: calm, amber at 75, red at 90, neutral without a cap', () => {
  assert.equal(usageTone(20), 'success');
  assert.equal(usageTone(75), 'waiting');
  assert.equal(usageTone(90), 'failure');
  assert.equal(usageTone(null), 'neutral');
});

test('alerts read as words, and a resolved one is quiet', () => {
  assert.equal(alertLabel('gevent_loop'), 'Websocket process respawning');
  assert.equal(alertLabel('something_new'), 'something new');
  assert.equal(alertTone('fail', false), 'failure');
  assert.equal(alertTone('warn', false), 'waiting');
  assert.equal(alertTone('fail', true), 'idle');
});

test('webhook outcomes split into a tone and a sentence', () => {
  assert.deepEqual(webhookOutcome('deploy queued: staging @ 1a2b3c4'), {
    tone: 'success',
    text: 'deploy queued: staging @ 1a2b3c4',
  });
  assert.deepEqual(webhookOutcome('ignored: "main" is never deployed by a webhook'), {
    tone: 'neutral',
    text: 'Ignored — "main" is never deployed by a webhook',
  });
  assert.equal(webhookOutcome(null), null);
});
