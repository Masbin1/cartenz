import test from 'node:test';
import assert from 'node:assert/strict';
import { stageStates, taskGuidance } from './task-guidance';

const base = {
  status: 'implementing' as const,
  kind: 'change' as const,
  plan: null,
  hasDiff: false,
  failureReason: null,
  pendingApproval: null,
  branch: null,
  diffStats: null,
};

test('a pending approval asks for the person and links to the decision', () => {
  const guidance = taskGuidance({
    ...base,
    status: 'waiting_approval',
    plan: { summary: 's' } as never,
  });
  assert.equal(guidance.needsYou, true);
  assert.equal(guidance.tone, 'waiting');
  assert.deepEqual(
    guidance.actions.map((action) => action.target),
    ['plan', 'approval'],
  );
});

test('a working task asks nothing of the person', () => {
  const guidance = taskGuidance(base);
  assert.equal(guidance.working, true);
  assert.equal(guidance.needsYou, false);
});

test('a completed change points at the diff and names the branch', () => {
  const guidance = taskGuidance({
    ...base,
    status: 'completed',
    hasDiff: true,
    branch: 'ai/task-1',
    diffStats: { filesChanged: 2, linesAdded: 3, linesRemoved: 1 } as never,
  });
  assert.equal(guidance.actions[0].target, 'changes');
  assert.match(guidance.description, /2 files changed on branch ai\/task-1/);
});

test('a failed task shows the failure reason', () => {
  const guidance = taskGuidance({ ...base, status: 'failed', failureReason: 'Push refused' });
  assert.equal(guidance.tone, 'failure');
  assert.equal(guidance.description, 'Push refused');
});

test('stages: running, completed and failed-at-stage', () => {
  assert.deepEqual(stageStates('implementing'), ['done', 'done', 'done', 'current', 'upcoming', 'upcoming']);
  assert.deepEqual(stageStates('completed'), Array(6).fill('done'));
  assert.deepEqual(stageStates('failed', 'validate'), ['done', 'done', 'done', 'done', 'failed', 'upcoming']);
});
