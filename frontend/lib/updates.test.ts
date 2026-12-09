import test from 'node:test';
import assert from 'node:assert/strict';
import { UPDATES, hasUnseenUpdate, visibleUpdates, type UpdateEntry } from './updates';

test('entries are newest first, with unique ids and valid dates', () => {
  const ids = new Set<string>();
  let previous = '9999-12-31';
  for (const entry of UPDATES) {
    assert.match(entry.date, /^\d{4}-\d{2}-\d{2}$/, `${entry.id}: date`);
    assert.ok(!Number.isNaN(Date.parse(entry.date)), `${entry.id}: real date`);
    assert.ok(entry.date <= previous, `${entry.id} is out of order`);
    assert.ok(!ids.has(entry.id), `${entry.id} is duplicated`);
    ids.add(entry.id);
    previous = entry.date;
    assert.ok(entry.items.length > 0, `${entry.id} has no items`);
    for (const item of entry.items) {
      assert.ok(item.title.trim().length > 0 && item.detail.trim().length > 0, `${entry.id}: empty item`);
    }
  }
});

const sample: UpdateEntry[] = [
  {
    id: 'b',
    date: '2026-12-09',
    title: 'B',
    summary: 's',
    items: [
      { kind: 'new', title: 'admin only', detail: 'd', audience: 'admins' },
      { kind: 'new', title: 'for all', detail: 'd', audience: 'everyone' },
    ],
  },
  {
    id: 'a',
    date: '2026-12-08',
    title: 'A',
    summary: 's',
    items: [{ kind: 'fixed', title: 'admin only', detail: 'd', audience: 'admins' }],
  },
];

test('members see only everyone-items, and entries left empty are dropped', () => {
  const member = visibleUpdates(sample, false);
  assert.deepEqual(member.map((entry) => entry.id), ['b']);
  assert.deepEqual(member[0].items.map((item) => item.title), ['for all']);
  assert.equal(visibleUpdates(sample, true).length, 2);
});

test('an update is unseen until the newest id has been seen', () => {
  assert.equal(hasUnseenUpdate(sample, null), true);
  assert.equal(hasUnseenUpdate(sample, 'a'), true);
  assert.equal(hasUnseenUpdate(sample, 'b'), false);
  assert.equal(hasUnseenUpdate([], null), false);
});
