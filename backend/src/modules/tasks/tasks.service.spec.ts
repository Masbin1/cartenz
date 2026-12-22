import { BadRequestException } from '@nestjs/common';
import { TasksService } from './tasks.service';
import { resolveAgentPermissions } from '../../core/authz/agent-permissions';
import type { DatabaseService } from '../../core/database/database.service';
import type { AuthorizationService } from '../../core/authz/authorization.service';
import type { AuditService } from '../../core/audit/audit.service';
import type { TaskRepository } from '../../agent/task-repository';
import type { ToolRegistry } from '../../agent/tools/tool-registry';
import type { ModelCallRecorder } from '../../agent/model/model-call-recorder.service';
import type { TaskKindClassifier } from '../../agent/orchestration/task-kind-classifier';
import type { ProjectEnvironmentsService } from '../projects/project-environments.service';
import type { AgentOrchestrator } from '../../agent/orchestration/agent-orchestrator.interface';

/**
 * The `main` branch restriction (ADR-028: "the platform never pushes to main").
 *
 * `main` is the live business, so a task targeting it is refused outright rather
 * than gated on an approval - the same shape of guarantee as the production
 * refusal in ADR-021.
 *
 * On-premise is covered as well as Odoo.sh, and matters more: it commits directly
 * in the directory a person selected, on the environment's own branch, so there is
 * no separate AI branch between the agent's commit and `main`.
 */
describe('TasksService.create — main branch restriction', () => {
  const makeService = (branch: string, projectType = 'odoo_sh') => {
    const project = { projectType, repositoryUrl: 'git@git.odoo.com:p.git', name: 'P' };

    const auditRecords: Array<Record<string, unknown>> = [];
    const audit = {
      record: async (entry: Record<string, unknown>) => {
        auditRecords.push(entry);
      },
    } as unknown as AuditService;

    const database = {
      db: {
        select: () => ({
          from: () => ({
            where: () => ({
              limit: async () => [project],
            }),
          }),
        }),
      },
    } as unknown as DatabaseService;

    const authz = {
      requireProjectAccess: async () => ({
        projectId: 'project-1',
        agentPermissions: resolveAgentPermissions({}),
      }),
    } as unknown as AuthorizationService;

    const environments = {
      resolveTarget: async () => ({
        id: 'env-1',
        name: 'Development',
        branch,
        kind: 'development',
      }),
    } as unknown as ProjectEnvironmentsService;

    const service = new TasksService(
      database,
      authz,
      audit,
      {} as TaskRepository,
      {} as ToolRegistry,
      {} as ModelCallRecorder,
      // ADR-095: every project type now calls classify() for an unlabelled
      // kind, so this suite's focus (the main-branch refusal) needs a working
      // stub here too, not just the kind-auto-detection suite below.
      { classify: async () => 'change' } as unknown as TaskKindClassifier,
      environments,
      {} as AgentOrchestrator,
    );

    return { service, auditRecords };
  };

  // Labelled a change: an unlabelled request on main is turned into an
  // ask-only question instead (see the test below).
  const submit = (service: TasksService) =>
    service.create({ userId: 'u' } as never, 'project-1', {
      prompt: 'add a field',
      kind: 'change',
    } as never);

  it('turns an unlabelled request on main into an ask-only question rather than refusing it', async () => {
    const { service, auditRecords } = makeService('main', 'odoo_sh');
    // It goes past the main-branch refusal (and fails later on the stubbed
    // database), so no refusal is audited.
    await expect(
      service.create({ userId: 'u' } as never, 'project-1', { prompt: 'what is on main?' } as never),
    ).rejects.not.toThrow(/cannot target the main branch/);
    expect(auditRecords.filter((entry) => entry.event === 'environment.target_refused')).toHaveLength(0);
  });

  it('refuses a task targeting the main branch on an odoo_sh project', async () => {
    await expect(submit(makeService('main', 'odoo_sh').service)).rejects.toThrow(BadRequestException);
  });

  it('refuses a task targeting the main branch on an on_premise project', async () => {
    await expect(submit(makeService('main', 'on_premise').service)).rejects.toThrow(
      BadRequestException,
    );
  });

  it('names the project type in the refusal, so the message fits what was submitted', async () => {
    await expect(submit(makeService('main', 'on_premise').service)).rejects.toThrow(/On-premise/);
    await expect(submit(makeService('main', 'odoo_sh').service)).rejects.toThrow(/Odoo\.sh/);
  });

  it('audits the main-branch refusal before raising it (ADR-028)', async () => {
    // The ADR states the refusal "is audited". A refusal nobody can see is
    // indistinguishable from a request nobody made, so the record must be
    // written even though no task row is.
    const { service, auditRecords } = makeService('main', 'odoo_sh');
    await expect(submit(service)).rejects.toThrow(BadRequestException);

    expect(auditRecords).toHaveLength(1);
    expect(auditRecords[0]).toMatchObject({
      event: 'environment.target_refused',
      projectId: 'project-1',
      userId: 'u',
      metadata: expect.objectContaining({ branch: 'main', projectType: 'odoo_sh' }),
    });
  });

  it('permits another branch on an on_premise project', async () => {
    // The guard must not be a blanket refusal: Staging is the branch this is for.
    await expect(submit(makeService('Staging', 'on_premise').service)).rejects.not.toThrow(
      BadRequestException,
    );
  });
});

/**
 * A created project's repository is recorded as a connection, not on
 * `projects.repository_url` (ADR-041).
 *
 * The regression this covers: creation gave an `ai_project` a GitHub repository and
 * a `github` connection, `repository_url` stayed null, and the submission guard -
 * which read only `repository_url` - refused every development request on exactly
 * those projects with "has no repository yet. Connect one before submitting a
 * development request." The feature that created the repository was the reason the
 * next step was refused, and the message sent the person to connect a repository
 * that was already connected.
 */
describe('TasksService.create — a project whose repository is a connection (ADR-041)', () => {
  const makeAiService = (options: {
    repositoryUrl?: string | null;
    gitConnection?: { id: string } | null;
    branch?: string;
  }) => {
    const project = {
      projectType: 'ai_project',
      repositoryUrl: options.repositoryUrl ?? null,
      name: 'P',
    };

    const database = {
      db: {
        select: () => ({
          from: () => ({
            where: () => ({
              limit: async () => [project],
              // The connection lookup continues past `where` to order and limit.
              orderBy: () => ({
                limit: async () => (options.gitConnection ? [options.gitConnection] : []),
              }),
            }),
          }),
        }),
      },
    } as unknown as DatabaseService;

    const authz = {
      requireProjectAccess: async () => ({
        projectId: 'project-1',
        agentPermissions: resolveAgentPermissions({}),
      }),
    } as unknown as AuthorizationService;

    const environments = {
      resolveTarget: async () => ({
        id: 'env-1',
        name: 'Development',
        branch: options.branch ?? 'development',
        kind: 'development',
      }),
    } as unknown as ProjectEnvironmentsService;

    return new TasksService(
      database,
      authz,
      { record: async () => undefined } as unknown as AuditService,
      {} as TaskRepository,
      {} as ToolRegistry,
      {} as ModelCallRecorder,
      // ADR-095: every project type now calls classify() for an unlabelled
      // kind.
      { classify: async () => 'change' } as unknown as TaskKindClassifier,
      environments,
      {} as AgentOrchestrator,
    );
  };

  const submit = (service: TasksService, kind?: string) =>
    service.create({ userId: 'u' } as never, 'project-1', {
      prompt: 'add a field',
      ...(kind ? { kind } : {}),
    } as never);

  it('permits a development request when the repository is a GitHub connection', async () => {
    // `rejects.not.toThrow(BadRequestException)` rather than resolving: later steps
    // still need the database. What is asserted is that this guard does not fire.
    await expect(
      submit(makeAiService({ gitConnection: { id: 'conn-1' } })),
    ).rejects.not.toThrow(BadRequestException);
  });

  it('permits one when the repository URL is recorded instead', async () => {
    await expect(
      submit(makeAiService({ repositoryUrl: 'https://github.com/o/p.git' })),
    ).rejects.not.toThrow(BadRequestException);
  });

  it('still refuses a project with neither a repository URL nor a Git connection', async () => {
    await expect(submit(makeAiService({}))).rejects.toThrow(/no repository yet/);
  });

  it('still permits a chat task on a project with no repository at all', async () => {
    await expect(submit(makeAiService({}), 'chat')).rejects.not.toThrow(BadRequestException);
  });
});

/**
 * Cancelling a task must close its pending approval too.
 *
 * Found by a functionality sweep: a task cancelled while an
 * `implementation_plan`/`git_push` approval sat `pending` left that row
 * untouched. `AiOfficeService.attention()` lists every `approvals.status =
 * 'pending'` row with no further filter, so the cancelled task's dead
 * approval kept appearing in the "needs attention" queue forever - nobody
 * could ever decide it, because the task that would have resumed on that
 * decision no longer exists to resume.
 */
describe('TasksService.cancel — closes a pending approval (ai-office attention leak)', () => {
  const makeService = (taskStatus: string) => {
    const task = {
      id: 'task-1',
      reference: 'task_1',
      projectId: 'project-1',
      status: taskStatus,
    };

    const updateCalls: { set: Record<string, unknown>; where: unknown }[] = [];

    const database = {
      db: {
        select: () => ({
          from: () => ({
            where: () => ({
              limit: async () => [task],
            }),
          }),
        }),
        update: (_table: unknown) => ({
          set: (values: Record<string, unknown>) => ({
            where: async (clause: unknown) => {
              updateCalls.push({ set: values, where: clause });
              return [];
            },
          }),
        }),
      },
    } as unknown as DatabaseService;

    const audit = { record: async () => undefined } as unknown as AuditService;
    const authz = { requireProjectAccess: async () => undefined } as unknown as AuthorizationService;
    const orchestratorCancel = jest.fn().mockResolvedValue(undefined);
    const orchestrator = { cancel: orchestratorCancel } as unknown as AgentOrchestrator;

    const taskRepository = {
      transition: jest.fn().mockResolvedValue(true),
    } as unknown as TaskRepository;

    const service = new TasksService(
      database,
      authz,
      audit,
      taskRepository,
      {} as ToolRegistry,
      {} as ModelCallRecorder,
      {} as TaskKindClassifier,
      {} as ProjectEnvironmentsService,
      orchestrator,
    );

    return { service, updateCalls, orchestratorCancel };
  };

  it('rejects the task\'s pending approval when cancelled', async () => {
    const { service, updateCalls } = makeService('waiting_approval');
    await service.cancel({ userId: 'u' } as never, 'task-1', 'testing cleanup');

    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0].set).toMatchObject({
      status: 'rejected',
      decisionNote: expect.stringContaining('cancelled'),
    });
    expect(updateCalls[0].set.decidedAt).toBeInstanceOf(Date);
  });

  it('still cancels the task even though the status-after-cancel is independent', async () => {
    const { service, orchestratorCancel } = makeService('implementing');
    const result = await service.cancel({ userId: 'u' } as never, 'task-1', undefined);

    expect(result).toEqual({ id: 'task-1', status: 'cancelled' });
    expect(orchestratorCancel).toHaveBeenCalledWith('task-1');
  });
});

/**
 * ADR-088, extended to every project type by ADR-095: a request that did not
 * name a kind is classified from its own text, regardless of project type.
 */
describe('TasksService.create — task kind auto-detection (ADR-088, ADR-095)', () => {
  const makeService = (projectType: string, classify: jest.Mock, localProviderOnly = false) => {
    const project = { projectType, repositoryUrl: null, name: 'P', localProviderOnly };

    const database = {
      db: {
        select: () => ({
          from: () => ({
            where: () => ({ limit: async () => [project] }),
          }),
        }),
      },
    } as unknown as DatabaseService;

    const authz = {
      requireProjectAccess: async () => ({
        projectId: 'project-1',
        agentPermissions: resolveAgentPermissions({}),
      }),
    } as unknown as AuthorizationService;

    const environments = {
      resolveTarget: async () => ({
        id: 'env-1',
        name: 'Development',
        branch: 'main',
        kind: 'development',
      }),
    } as unknown as ProjectEnvironmentsService;

    return new TasksService(
      database,
      authz,
      { record: async () => undefined } as unknown as AuditService,
      {} as TaskRepository,
      {} as ToolRegistry,
      {} as ModelCallRecorder,
      { classify } as unknown as TaskKindClassifier,
      environments,
      {} as AgentOrchestrator,
    );
  };

  // Every case here fails somewhere after the kind is decided - there is no
  // repository, no workspace, no orchestrator - which is fine: the assertion
  // is only ever about whether `classify` ran, read from the mock directly
  // rather than from whichever exception the unmocked rest of the pipeline
  // happens to throw first.
  const submit = (service: TasksService, kind?: string) =>
    service
      .create({ userId: 'u' } as never, 'project-1', {
        prompt: 'add a field',
        ...(kind ? { kind } : {}),
      } as never)
      .catch(() => undefined);

  it('classifies an odoo_online request that named no kind', async () => {
    const classify = jest.fn().mockResolvedValue('chat');
    await submit(makeService('odoo_online', classify));
    expect(classify).toHaveBeenCalledWith('add a field', 'project-1', false);
  });

  it('does not classify when the caller already named a kind', async () => {
    const classify = jest.fn().mockResolvedValue('chat');
    await submit(makeService('odoo_online', classify), 'change');
    expect(classify).not.toHaveBeenCalled();
  });

  it('classifies an odoo.sh request that named no kind (ADR-095)', async () => {
    const classify = jest.fn().mockResolvedValue('chat');
    await submit(makeService('odoo_sh', classify));
    expect(classify).toHaveBeenCalledWith('add a field', 'project-1', false);
  });

  it('classifies an on-premise request that named no kind (ADR-095)', async () => {
    const classify = jest.fn().mockResolvedValue('chat');
    await submit(makeService('on_premise', classify));
    expect(classify).toHaveBeenCalledWith('add a field', 'project-1', false);
  });

  it('keeps a local-only project\'s classification on on-host models (ADR-055)', async () => {
    const classify = jest.fn().mockResolvedValue('chat');
    await submit(makeService('odoo_online', classify, true));
    expect(classify).toHaveBeenCalledWith('add a field', 'project-1', true);
  });

  it('does not classify on odoo.sh when the caller already named a kind', async () => {
    const classify = jest.fn().mockResolvedValue('chat');
    await submit(makeService('odoo_sh', classify), 'change');
    expect(classify).not.toHaveBeenCalled();
  });
});
