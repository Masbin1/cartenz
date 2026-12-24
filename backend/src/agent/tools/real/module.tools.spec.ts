import JSZip from 'jszip';
import { ModuleArchive } from '../../module-migration/module-archive';
import type { ModuleArchiveStore } from '../../module-migration/module-archive.store';
import { ModuleTools } from './module.tools';
import { buildTestToolRegistry } from '../test-registry';
import { ToolPermissionValidator } from '../permission-validator';
import { DEFAULT_AGENT_PERMISSIONS } from '../../../core/authz/agent-permissions';
import type { ToolExecutionContext } from '../tool.interface';

async function archive(files: Record<string, string>): Promise<ModuleArchive> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  return ModuleArchive.open(await zip.generateAsync({ type: 'nodebuffer' }), 'demo.zip');
}

const context = (taskId = 'task-1'): ToolExecutionContext =>
  ({ taskId, executionMode: 'odoo_online' }) as unknown as ToolExecutionContext;

function tools(byTask: Record<string, ModuleArchive>) {
  const store = {
    get: async (taskId: string) => byTask[taskId] ?? null,
    put: async () => byTask['task-1']!,
    getRawBytes: async () => null,
    getFilename: async () => 'demo.zip',
    putTransformed: () => undefined,
  } as unknown as ModuleArchiveStore;
  const module = new ModuleTools(store);
  const [list, read, transform] = module.definitions;
  return { list, read, transform };
}

describe('ModuleTools', () => {
  it('declares the module_read permission and odoo_online only, on all three tools', () => {
    const { list, read, transform } = tools({});
    for (const tool of [list, read, transform]) {
      expect(tool.permission).toBe('module_read');
      expect(tool.modes).toEqual(['odoo_online']);
      expect(tool.leavesPlatform).toBe(false);
      expect(tool.simulated).toBe(false);
      expect(tool.availableToModel).toBe(true);
    }
  });

  it('module_transform renames models and returns a report', async () => {
    const mine = await archive({
      '__manifest__.py': "{'name': 'Test', 'depends': ['base']}",
      'models/__init__.py': 'from . import partner',
      'models/partner.py': [
        'from odoo import models, fields',
        "class TestPartner(models.Model):",
        "    _name = 'test.partner'",
        "    full_name = fields.Char(string='Full Name')",
      ].join('\n'),
    });
    const { transform } = tools({ 'task-1': mine });
    const raw = await transform.execute({} as never, context('task-1'));
    const result = raw as { modelRenames: { original: string; transformed: string }[]; fieldRenames: { original: string; transformed: string }[]; newModuleName: string };
    expect(result.modelRenames).toHaveLength(1);
    expect(result.modelRenames[0]).toMatchObject({ original: 'test.partner', transformed: 'x_test_partner' });
    expect(result.fieldRenames).toHaveLength(1);
    expect(result.fieldRenames[0]).toMatchObject({ original: 'full_name', transformed: 'x_full_name' });
    expect(result.newModuleName).toMatch(/^x_/);
  });

  it('lists the files of the task’s own module', async () => {
    const mine = await archive({ '__manifest__.py': '{}', 'models/a.py': 'x = 1' });
    const { list } = tools({ 'task-1': mine });

    const result = await list.execute({} as never, context('task-1'));
    expect(result).toMatchObject({
      totalFiles: 2,
      directories: { '.': ['__manifest__.py'], models: ['a.py'] },
    });
  });

  it('reads a file from the task’s own module', async () => {
    const mine = await archive({ '__manifest__.py': '{}', 'models/a.py': 'x = 1' });
    const { read } = tools({ 'task-1': mine });

    const result = await read.execute({ path: 'models/a.py' } as never, context('task-1'));
    expect(result).toEqual({ path: 'models/a.py', sizeBytes: 5, content: 'x = 1' });
  });

  it('never reads another task’s module: the archive is chosen by the context, not by input', async () => {
    const theirs = await archive({ '__manifest__.py': '{}', 'secret.py': 'TOKEN = "other task"' });
    const { read, list } = tools({ 'task-2': theirs });

    // task-1 has no module; it cannot reach task-2's by any argument.
    await expect(read.execute({ path: 'secret.py' } as never, context('task-1'))).rejects.toThrow(
      'No module was uploaded with this task',
    );
    await expect(list.execute({} as never, context('task-1'))).rejects.toThrow(
      'No module was uploaded with this task',
    );
  });

  it('has no input that could name a task: the schemas carry no task or project id', () => {
    const { list, read } = tools({});
    expect(Object.keys((list.parameters as { properties: object }).properties)).toEqual([]);
    expect(Object.keys((read.parameters as { properties: object }).properties)).toEqual(['path']);
  });

  describe('validate', () => {
    const { read } = tools({});
    it.each(['../x', 'a/../b', '/etc/passwd', '', 42, undefined])('refuses %p', (path) => {
      expect(read.validate({ path })).not.toBeNull();
    });
    it('accepts a normal relative path', () => {
      expect(read.validate({ path: 'models/a.py' })).toBeNull();
    });
  });

  it('surfaces the archive’s own refusal messages to the model', async () => {
    const mine = await archive({ '__manifest__.py': '{}' });
    const { read } = tools({ 'task-1': mine });
    await expect(read.execute({ path: 'nope.py' } as never, context('task-1'))).rejects.toThrow(
      'File not found: nope.py',
    );
  });
});

describe('module tools and the platform policy', () => {
  const registry = buildTestToolRegistry();
  const validator = new ToolPermissionValidator(registry);
  const request = (toolName: string, input: unknown = {}) => ({ toolName, input });
  const policy = (overrides: Record<string, unknown> = {}) =>
    ({
      executionMode: 'odoo_online',
      agentPermissions: { ...DEFAULT_AGENT_PERMISSIONS, module_read: true },
      grantedApprovals: [],
      taskKind: 'change',
      ...overrides,
    }) as never;

  it('registers both tools', () => {
    expect(registry.get('module_list_files')).toBeDefined();
    expect(registry.get('module_read_file')).toBeDefined();
  });

  it('is off by default: a project does not grant module_read on its own', () => {
    expect(DEFAULT_AGENT_PERMISSIONS.module_read).toBe(false);
    const decision = validator.validate(
      request('module_list_files'),
      policy({ agentPermissions: DEFAULT_AGENT_PERMISSIONS }),
    );
    expect(decision.outcome).toBe('denied');
  });

  it('is refused outside odoo_online, whatever the permission says', () => {
    for (const executionMode of ['odoo_sh', 'on_premise', null]) {
      const decision = validator.validate(request('module_list_files'), policy({ executionMode }));
      expect(decision.outcome).toBe('denied');
    }
  });

  it('is allowed without an approval when granted on odoo_online (it only reads)', () => {
    expect(validator.validate(request('module_list_files'), policy()).outcome).toBe('allowed');
    expect(
      validator.validate(request('module_read_file', { path: 'models/a.py' }), policy()).outcome,
    ).toBe('allowed');
  });

  it('refuses a path that climbs out before anything runs', () => {
    const decision = validator.validate(request('module_read_file', { path: '../x' }), policy());
    expect(decision.outcome).toBe('denied');
  });
});
