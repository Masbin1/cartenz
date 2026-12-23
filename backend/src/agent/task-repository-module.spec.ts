import { TaskRepository } from './task-repository';
import { projectEnvironments, taskModuleArchives } from '../core/database/schema';
import type { DatabaseService } from '../core/database/database.service';
import type { AuditService } from '../core/audit/audit.service';
import type { TaskEventPublisher } from '../core/events/task-event-publisher.service';
import type { GitCredentialsService } from '../modules/settings/git-credentials.service';

/**
 * module_read is not a project setting (ADR-098). It is derived per task, from
 * whether a module was uploaded WITH that task, so it can never leak from one
 * task to another through the project row.
 */
describe('TaskRepository.snapshot: module_read is per task (ADR-098)', () => {
  const taskRow = {
    taskId: 'task-1',
    reference: 'task_1',
    projectId: 'project-1',
    projectName: 'Demo',
    prompt: 'analyse this module',
    attachedDocumentIds: [],
    kind: 'chat',
    status: 'analyzing',
    branch: null,
    baseCommit: null,
    plan: null,
    odooVersion: '18.0',
    odooEdition: 'community',
    repositoryUrl: null,
    defaultBranch: 'main',
    projectType: 'odoo_online',
    // The project itself says module_read is ON. The task must not inherit that.
    agentPermissions: { module_read: true, odoo_customize: true },
    localProviderOnly: false,
    environmentConfig: null,
    environmentId: null,
    gitTransport: 'auto',
    gitCredentialId: null,
    gitUsername: null,
  };

  function repository(taskHasModule: boolean) {
    const database = {
      db: {
        select: () => ({
          from: (table: unknown) => ({
            innerJoin: () => ({ where: () => ({ limit: async () => [taskRow] }) }),
            where: () => ({
              limit: async () => {
                if (table === taskModuleArchives) return taskHasModule ? [{ taskId: 'task-1' }] : [];
                if (table === projectEnvironments) return [];
                return [];
              },
              orderBy: async () => [],
            }),
          }),
        }),
      },
    } as unknown as DatabaseService;

    return new TaskRepository(
      database,
      {} as unknown as TaskEventPublisher,
      {} as unknown as AuditService,
      {
        resolveForHost: async () => null,
        defaultForHost: async () => null,
      } as unknown as GitCredentialsService,
    );
  }

  it('grants module_read to a task that carries a module', async () => {
    const snapshot = await repository(true).snapshot('task-1');
    expect(snapshot.hasModule).toBe(true);
    expect(snapshot.agentPermissions.module_read).toBe(true);
  });

  it('withholds module_read from a task with no module, even if the project row says true', async () => {
    const snapshot = await repository(false).snapshot('task-1');
    expect(snapshot.hasModule).toBe(false);
    expect(snapshot.agentPermissions.module_read).toBe(false);
  });

  it('leaves every other permission exactly as the project set it', async () => {
    const snapshot = await repository(false).snapshot('task-1');
    expect(snapshot.agentPermissions.odoo_customize).toBe(true);
    expect(snapshot.agentPermissions.repository_read).toBe(true);
    expect(snapshot.agentPermissions.browser_control).toBe(false);
  });
});
