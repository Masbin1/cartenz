import { BadRequestException } from '@nestjs/common';
import JSZip from 'jszip';
import { DEFAULT_MODULE_PROMPT, ModuleMigrationService } from './module-migration.service';
import type { AuthenticatedUser } from '../../core/authz/authenticated-user';

async function zipBuffer(files: Record<string, string>): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  return zip.generateAsync({ type: 'nodebuffer' });
}

const USER = { userId: 'user-1' } as AuthenticatedUser;

function build(projectType: string | null = 'odoo_online') {
  const create = jest.fn(
    async (
      _user: unknown,
      _projectId: string,
      _dto: unknown,
      beforeStart?: (taskId: string) => Promise<void>,
    ) => {
      if (beforeStart) await beforeStart('task-1');
      return { task_id: 'task_100', id: 'task-1', status: 'created', sessionId: 's-1' };
    },
  );
  const put = jest.fn(async () => undefined);
  const record = jest.fn(async (_entry: { event: string; metadata: Record<string, unknown> }) => undefined);
  const requireProjectAccess = jest.fn(async () => undefined);

  const database = {
    db: {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => (projectType ? [{ projectType }] : []),
          }),
        }),
      }),
    },
  };

  const service = new ModuleMigrationService(
    database as never,
    { requireProjectAccess } as never,
    { record } as never,
    { create } as never,
    { put } as never,
  );
  return { service, create, put, record, requireProjectAccess };
}

const file = async (over: Partial<{ originalname: string; buffer: Buffer }> = {}) => {
  const buffer = over.buffer ?? (await zipBuffer({ '__manifest__.py': "{'name': 'x'}", 'a.py': '1' }));
  return { originalname: over.originalname ?? 'pb_expense.zip', buffer, size: buffer.length };
};

describe('ModuleMigrationService.createTask', () => {
  it('creates a conversation task and stores the module before the task is queued', async () => {
    const { service, create, put } = build();
    const upload = await file();

    const created = await service.createTask(USER, 'proj-1', upload, { prompt: 'cek modul ini' });

    expect(created.task_id).toBe('task_100');
    expect(create).toHaveBeenCalledTimes(1);
    const [, projectId, dto] = create.mock.calls[0];
    expect(projectId).toBe('proj-1');
    expect(dto).toMatchObject({ prompt: 'cek modul ini', kind: 'chat' });
    // Stored through the beforeStart hook, with the task id TasksService made.
    expect(put).toHaveBeenCalledWith('task-1', 'pb_expense.zip', upload.buffer);
  });

  it('uses a plain default request when the person typed nothing', async () => {
    const { service, create } = build();
    await service.createTask(USER, 'proj-1', await file(), { prompt: '   ' });
    expect(create.mock.calls[0][2]).toMatchObject({ prompt: DEFAULT_MODULE_PROMPT });
  });

  it('checks the person may open the project first', async () => {
    const { service, requireProjectAccess } = build();
    await service.createTask(USER, 'proj-1', await file(), {});
    expect(requireProjectAccess).toHaveBeenCalledWith(USER, 'proj-1');
  });

  it('records who uploaded what in the audit trail, without any file content', async () => {
    const { service, record } = build();
    await service.createTask(USER, 'proj-1', await file(), {});
    expect(record).toHaveBeenCalledTimes(1);
    const entry = record.mock.calls[0][0];
    expect(entry.event).toBe('task.module_uploaded');
    expect(entry.metadata).toMatchObject({ filename: 'pb_expense.zip', files: 2 });
    expect(JSON.stringify(entry)).not.toContain("'name': 'x'");
  });

  describe('refuses before any task exists', () => {
    it.each(['odoo_sh', 'on_premise', 'repository', 'ai_project'])(
      'on a %s project, saying what to do instead',
      async (projectType) => {
        const { service, create } = build(projectType);
        await expect(service.createTask(USER, 'proj-1', await file(), {})).rejects.toThrow(
          /only available for Odoo Online projects/,
        );
        expect(create).not.toHaveBeenCalled();
      },
    );

    it('for a file that is not a .zip', async () => {
      const { service, create } = build();
      await expect(
        service.createTask(USER, 'proj-1', await file({ originalname: 'module.tar.gz' }), {}),
      ).rejects.toThrow('must be uploaded as a .zip');
      expect(create).not.toHaveBeenCalled();
    });

    it('for a zip that is not an Odoo module, with the archive’s own explanation', async () => {
      const { service, create } = build();
      const notAModule = await zipBuffer({ 'readme.txt': 'hello' });
      await expect(
        service.createTask(USER, 'proj-1', await file({ buffer: notAModule }), {}),
      ).rejects.toThrow(/No __manifest__\.py/);
      expect(create).not.toHaveBeenCalled();
    });

    it('for something that is not a zip at all', async () => {
      const { service, create } = build();
      await expect(
        service.createTask(USER, 'proj-1', await file({ buffer: Buffer.from('plain text') }), {}),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(create).not.toHaveBeenCalled();
    });

    it('for a zip with a path that climbs out of the module', async () => {
      const { service, create } = build();
      const zip = new JSZip();
      zip.file('__manifest__.py', '{}');
      zip.file('../evil.py', 'x');
      const evil = await zip.generateAsync({ type: 'nodebuffer' });
      await expect(
        service.createTask(USER, 'proj-1', await file({ buffer: evil }), {}),
      ).rejects.toThrow('unsafe path');
      expect(create).not.toHaveBeenCalled();
    });

    it('for a project that does not exist', async () => {
      const { service, create } = build(null);
      await expect(service.createTask(USER, 'gone', await file(), {})).rejects.toThrow('Project not found');
      expect(create).not.toHaveBeenCalled();
    });

    it('for a prompt over the limit', async () => {
      const { service, create } = build();
      await expect(
        service.createTask(USER, 'proj-1', await file(), { prompt: 'x'.repeat(100_001) }),
      ).rejects.toThrow(/at most 100,000 characters/);
      expect(create).not.toHaveBeenCalled();
    });
  });
});
