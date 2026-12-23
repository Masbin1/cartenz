import { BadRequestException, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DatabaseService } from '../../core/database/database.service';
import { projects } from '../../core/database/schema';
import { AuthorizationService } from '../../core/authz/authorization.service';
import { AuditService } from '../../core/audit/audit.service';
import { AUDIT_EVENTS } from '../../core/audit/audit-events';
import type { AuthenticatedUser } from '../../core/authz/authenticated-user';
import {
  ModuleArchive,
  ModuleArchiveError,
} from '../../agent/module-migration/module-archive';
import { ModuleArchiveStore } from '../../agent/module-migration/module-archive.store';
import { TasksService } from './tasks.service';
import { TASK_PROMPT_MAX_CHARS } from './dto/task.dto';

/** The request used when a module is uploaded with no words of its own. */
export const DEFAULT_MODULE_PROMPT =
  'Analyse the attached Odoo module and tell me what of it can be brought to this Odoo ' +
  'Online instance, and what cannot.';

/**
 * Creates the task that carries an uploaded Odoo module (ADR-098).
 *
 * Everything that can be refused is refused here, before a task exists, so a
 * person who uploads the wrong thing is told so at once and nothing is left in
 * their conversation:
 *
 *   - the project must be an Odoo Online one (the module tools exist only there);
 *   - the file must be a .zip, and a valid, safe one that holds a manifest;
 *   - the prompt, when given, must fit the usual limit.
 *
 * The task is a conversation (`chat`): reading a module and answering with a
 * report is what a conversation on Odoo Online already does, and no write tool
 * is offered at this stage.
 */
@Injectable()
export class ModuleMigrationService {
  constructor(
    private readonly database: DatabaseService,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly tasks: TasksService,
    private readonly archives: ModuleArchiveStore,
  ) {}

  async createTask(
    user: AuthenticatedUser,
    projectId: string,
    file: { originalname: string; buffer: Buffer; size: number },
    body: { prompt?: string; sessionId?: string; environmentId?: string },
  ) {
    await this.authz.requireProjectAccess(user, projectId);

    const [project] = await this.database.db
      .select({ projectType: projects.projectType })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!project) throw new BadRequestException('Project not found.');

    if (project.projectType !== 'odoo_online') {
      throw new BadRequestException(
        'Module analysis is only available for Odoo Online projects. ' +
          'For Odoo.sh or on-premise projects, install the module directly on the server.',
      );
    }

    if (!/\.zip$/i.test(file.originalname)) {
      throw new BadRequestException('The module must be uploaded as a .zip file.');
    }

    // Validate before any task exists. Throws a message fit to show the person.
    let archive: ModuleArchive;
    try {
      archive = await ModuleArchive.open(file.buffer, file.originalname);
    } catch (error) {
      if (error instanceof ModuleArchiveError) throw new BadRequestException(error.message);
      throw error;
    }

    const prompt = (body.prompt ?? '').trim() || DEFAULT_MODULE_PROMPT;
    if (prompt.length > TASK_PROMPT_MAX_CHARS) {
      throw new BadRequestException(
        `A prompt can be at most ${TASK_PROMPT_MAX_CHARS.toLocaleString('en-GB')} characters.`,
      );
    }

    // The archive is stored in `beforeStart`, after the task row exists and before
    // the task is queued, so a worker never sees a task whose module is missing.
    // If storing fails the half-made task is removed (see TasksService.create).
    const created = await this.tasks.create(
      user,
      projectId,
      {
        prompt,
        kind: 'chat',
        sessionId: body.sessionId || undefined,
        environmentId: body.environmentId || undefined,
      },
      async (taskId) => {
        await this.archives.put(taskId, file.originalname, file.buffer);
      },
    );

    await this.audit.record({
      event: AUDIT_EVENTS.TASK_MODULE_UPLOADED,
      projectId,
      userId: user.userId,
      metadata: {
        taskReference: created.task_id,
        filename: file.originalname.slice(0, 200),
        bytes: file.size,
        files: archive.list().totalFiles,
      },
    });

    return created;
  }
}
