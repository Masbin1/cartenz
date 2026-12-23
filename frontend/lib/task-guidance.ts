import type { StatusTone } from '@/lib/format';
import type { AgentTaskStatus, TaskDetail } from '@/lib/types';

/**
 * What the person looking at a request needs to know first: where the run is,
 * whether anything is waiting on them, and where to look next.
 *
 * The workspace already shows every fact (status dot, plan, activity, diff),
 * but spread over a long page; people new to it could not tell whether the
 * agent was still working, done, or waiting for them. This reduces a task to
 * one sentence and at most two jump links, so the answer is in one place.
 */

/** A section of the workspace a guidance action can jump to. */
export type GuidanceTarget = 'plan' | 'approval' | 'changes' | 'activity';

export interface GuidanceAction {
  label: string;
  target: GuidanceTarget;
}

export interface TaskGuidance {
  tone: StatusTone;
  /** True while the agent is working and nothing is asked of the person. */
  working: boolean;
  /** True when the run cannot continue until the person acts. */
  needsYou: boolean;
  title: string;
  description: string;
  actions: GuidanceAction[];
}

/** The stages a change request moves through, in the order a person reads them. */
export const CHANGE_STAGES = [
  { key: 'analyse', label: 'Analyse' },
  { key: 'plan', label: 'Plan' },
  { key: 'approve', label: 'Approve' },
  { key: 'build', label: 'Build' },
  { key: 'validate', label: 'Validate' },
  { key: 'ship', label: 'Ship' },
] as const;

export type ChangeStageKey = (typeof CHANGE_STAGES)[number]['key'];

/** Which stage a status belongs to; null for a settled task. */
export function stageOf(status: AgentTaskStatus): ChangeStageKey | null {
  switch (status) {
    case 'created':
    case 'queued':
    case 'analyzing':
      return 'analyse';
    case 'planning':
      return 'plan';
    case 'waiting_approval':
      return 'approve';
    case 'implementing':
      return 'build';
    case 'testing':
      return 'validate';
    case 'committing':
    case 'pushing':
    case 'building':
      return 'ship';
    default:
      return null;
  }
}

export type StageState = 'done' | 'current' | 'upcoming' | 'failed';

/**
 * Each stage's state for the progress strip. A completed task has every stage
 * done; a failed or cancelled one marks the stage it stopped in (the last stage
 * it had evidence for, from `reachedStage`) and leaves the rest upcoming.
 */
export function stageStates(
  status: AgentTaskStatus,
  reachedStage: ChangeStageKey | null = null,
): StageState[] {
  if (status === 'completed') return CHANGE_STAGES.map(() => 'done');
  const settled = status === 'failed' || status === 'cancelled';
  const current = settled ? reachedStage : stageOf(status);
  const index = current ? CHANGE_STAGES.findIndex((stage) => stage.key === current) : -1;
  return CHANGE_STAGES.map((_, i) => {
    if (i < index) return 'done';
    if (i === index) return settled ? 'failed' : 'current';
    return 'upcoming';
  });
}

type GuidanceInput = Pick<
  TaskDetail,
  'status' | 'kind' | 'plan' | 'hasDiff' | 'failureReason' | 'pendingApproval' | 'branch' | 'diffStats'
>;

export function taskGuidance(task: GuidanceInput): TaskGuidance {
  const chat = task.kind === 'chat';
  const planAction: GuidanceAction[] = task.plan ? [{ label: 'Review the plan', target: 'plan' }] : [];
  const working = (title: string, description: string): TaskGuidance => ({
    tone: 'running',
    working: true,
    needsYou: false,
    title,
    description,
    actions: [{ label: 'Follow the activity', target: 'activity' }],
  });

  if (task.pendingApproval || task.status === 'waiting_approval') {
    return {
      tone: 'waiting',
      working: false,
      needsYou: true,
      title: 'Your approval is needed',
      description: task.plan
        ? 'The agent has a plan and is paused. Read the plan, then approve to let it make the change, or reject to stop it.'
        : 'The agent is paused until you approve or reject the action described below.',
      actions: [...planAction, { label: 'Go to the decision', target: 'approval' }],
    };
  }

  switch (task.status) {
    case 'created':
    case 'queued':
      return working('Waiting to start', 'The request is queued and starts shortly. Nothing is needed from you.');
    case 'analyzing':
      return working(
        chat ? 'Reading the project to answer' : 'Reading the project',
        'The agent is studying the repository. You can leave this page; the work continues.',
      );
    case 'planning':
      return working(
        'Writing the plan',
        'You will be asked to approve the plan before any file changes.',
      );
    case 'implementing':
      return working('Making the change', 'The plan is approved and the agent is editing files.');
    case 'testing':
      return working('Checking the change', 'The agent is validating what it wrote.');
    case 'committing':
    case 'pushing':
    case 'building':
      return working('Saving the result', 'The change is being committed and pushed to its branch.');
    case 'completed': {
      if (chat && !task.hasDiff) {
        return {
          tone: 'success',
          working: false,
          needsYou: false,
          title: 'Answered',
          description: 'The answer is in the conversation above.',
          actions: [],
        };
      }
      const files = task.diffStats?.filesChanged;
      return {
        tone: 'success',
        working: false,
        needsYou: false,
        title: task.hasDiff ? 'Done: review the changes' : 'Done: nothing was changed',
        description: task.hasDiff
          ? `${files ? `${files} file${files === 1 ? '' : 's'} changed` : 'The change is ready'}${
              task.branch ? ` on branch ${task.branch}` : ''
            }. Check the diff before merging.`
          : 'The request finished without changing any file.',
        actions: task.hasDiff ? [{ label: 'Review the changes', target: 'changes' }, ...planAction] : planAction,
      };
    }
    case 'failed':
      return {
        tone: 'failure',
        working: false,
        needsYou: true,
        title: 'The request failed',
        description:
          task.failureReason ??
          'The run stopped before finishing. The activity log shows the step that failed.',
        actions: [{ label: 'See where it stopped', target: 'activity' }],
      };
    case 'cancelled':
    default:
      return {
        tone: 'idle',
        working: false,
        needsYou: false,
        title: 'Cancelled',
        description: 'This request was stopped. Send a new request to try again.',
        actions: [],
      };
  }
}
