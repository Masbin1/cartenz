'use client';

import { AlertTriangle, ArrowDown, CheckCircle2, Hand, Loader2, MinusCircle, XCircle } from 'lucide-react';
import {
  CHANGE_STAGES,
  stageOf,
  stageStates,
  taskGuidance,
  type ChangeStageKey,
  type GuidanceTarget,
  type StageState,
} from '@/lib/task-guidance';
import type { TaskDetail, TaskEvent } from '@/lib/types';

/** The DOM id each guidance target scrolls to; the page puts these on its sections. */
export const GUIDANCE_ANCHORS: Record<GuidanceTarget, string> = {
  plan: 'workspace-plan',
  approval: 'workspace-approval',
  changes: 'workspace-changes',
  activity: 'workspace-activity',
};

const BOX: Record<string, string> = {
  running: 'border-state-running/25 bg-state-running/[0.05]',
  waiting: 'border-state-waiting/40 bg-state-waiting/[0.08] ring-4 ring-state-waiting/10',
  success: 'border-state-success/30 bg-state-success/[0.06]',
  failure: 'border-state-failure/35 bg-state-failure/[0.06]',
  idle: 'border-surface-border bg-surface-raised',
  neutral: 'border-surface-border bg-surface-raised',
};

const ICON_TONE: Record<string, string> = {
  running: 'text-state-running',
  waiting: 'text-state-waiting',
  success: 'text-state-success',
  failure: 'text-state-failure',
  idle: 'text-content-subtle',
  neutral: 'text-content-subtle',
};

/** The last working stage the event stream shows, so a failed run marks where it stopped. */
function reachedStage(events: TaskEvent[]): ChangeStageKey | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const stage = stageOf(events[i].taskStatus);
    if (stage) return stage;
  }
  return null;
}

export function jumpTo(target: GuidanceTarget) {
  const element = document.getElementById(GUIDANCE_ANCHORS[target]);
  element?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/**
 * "What is happening, and what do I do now?" for the selected request, as one
 * coloured card above the composer. The colour, the icon and the title all say
 * the same thing, so the state reads at a glance; the action buttons jump to the
 * section that answers it (plan, decision, diff, activity) further down the page.
 */
export function TaskGuidanceCard({ task, events }: { task: TaskDetail; events: TaskEvent[] }) {
  const guidance = taskGuidance(task);
  const Icon = guidance.working
    ? Loader2
    : guidance.tone === 'waiting'
      ? Hand
      : guidance.tone === 'success'
        ? CheckCircle2
        : guidance.tone === 'failure'
          ? XCircle
          : guidance.tone === 'idle'
            ? MinusCircle
            : AlertTriangle;
  const showStages = task.kind === 'change' && task.status !== 'cancelled';
  const states = showStages ? stageStates(task.status, reachedStage(events)) : [];

  return (
    <section
      aria-live="polite"
      aria-label="Request status"
      className={`animate-fade-in rounded-card border px-4 py-3 sm:px-5 ${BOX[guidance.tone]}`}
    >
      <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
        <Icon
          className={`mt-0.5 h-5 w-5 shrink-0 ${ICON_TONE[guidance.tone]} ${guidance.working ? 'animate-spin' : ''}`}
          strokeWidth={2}
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1">
          <p className="text-callout font-semibold text-content">
            {guidance.needsYou && guidance.tone === 'waiting' ? (
              <span className="mr-2 rounded-md bg-state-waiting px-1.5 py-0.5 text-caption font-semibold uppercase tracking-wide text-white">
                Action needed
              </span>
            ) : null}
            {guidance.title}
          </p>
          <p className="mt-0.5 line-clamp-3 break-words text-callout text-content-muted">
            {guidance.description}
          </p>
        </div>
        {guidance.actions.length > 0 ? (
          <div className="flex shrink-0 flex-wrap gap-2">
            {guidance.actions.map((action, index) => (
              <button
                key={action.target}
                type="button"
                onClick={() => jumpTo(action.target)}
                className={index === guidance.actions.length - 1 && guidance.needsYou ? 'btn-primary btn-sm' : 'btn-secondary btn-sm'}
              >
                {action.label}
                <ArrowDown className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {showStages ? (
        <ol className="mt-3 flex items-center gap-1.5" aria-label="Progress">
          {CHANGE_STAGES.map((stage, index) => (
            <Stage key={stage.key} label={stage.label} state={states[index]} />
          ))}
        </ol>
      ) : null}
    </section>
  );
}

const BAR: Record<StageState, string> = {
  done: 'bg-state-success',
  current: 'bg-state-running animate-pulse',
  failed: 'bg-state-failure',
  upcoming: 'bg-surface-border',
};

function Stage({ label, state }: { label: string; state: StageState }) {
  const approveWaiting = label === 'Approve' && state === 'current';
  return (
    <li className="min-w-0 flex-1" aria-current={state === 'current' ? 'step' : undefined}>
      <span className={`block h-1.5 rounded-full ${approveWaiting ? 'bg-state-waiting' : BAR[state]}`} />
      <span
        className={`mt-1 block truncate text-caption ${
          state === 'current'
            ? 'font-semibold text-content'
            : state === 'failed'
              ? 'font-semibold text-state-failure'
              : state === 'done'
                ? 'text-content-muted'
                : 'text-content-subtle'
        }`}
      >
        {label}
        <span className="sr-only">
          {state === 'done' ? ' (done)' : state === 'current' ? ' (in progress)' : state === 'failed' ? ' (stopped here)' : ''}
        </span>
      </span>
    </li>
  );
}
