import { Injectable } from '@nestjs/common';
import { ModuleArchive, ModuleArchiveError, requestedPath } from '../../module-migration/module-archive';
import { ModuleArchiveStore } from '../../module-migration/module-archive.store';
import { transformModule } from '../../module-migration/module-transformer';
import { MODULE_LIST_FILES_SCHEMA, MODULE_READ_FILE_SCHEMA, MODULE_TRANSFORM_SCHEMA } from '../tool-schemas';
import type { AnyToolDefinition, ToolDefinition, ToolExecutionContext } from '../tool.interface';

/**
 * The two tools that read the module uploaded with a task (ADR-098).
 *
 * Read-only and confined to one archive: neither tool takes a task id, a project
 * id or a path outside the archive, so a model cannot name anyone else's module.
 * The archive is the task's own, found from the execution context the platform
 * built, never from anything the model said.
 *
 * Their output is customer source code, so it reaches the model through the same
 * AI data boundary as repository content (ADR-020): the tool returns text, and
 * the loop that carries it to the model is the one that fences and redacts.
 */
@Injectable()
export class ModuleTools {
  constructor(private readonly archives: ModuleArchiveStore) {}

  get definitions(): readonly AnyToolDefinition[] {
    return [this.listFiles, this.readFile, this.transform];
  }

  private async archiveFor(context: ToolExecutionContext) {
    const archive = await this.archives.get(context.taskId);
    if (!archive) {
      throw new Error(
        'No module was uploaded with this task. Ask the person to attach the module as a ' +
          '.zip and send the request again.',
      );
    }
    return archive;
  }

  private readonly listFiles: ToolDefinition<Record<string, never>> = {
    name: 'module_list_files',
    description:
      'List every file in the uploaded Odoo module, relative to the module root and grouped ' +
      'by directory. Call this once at the start to decide which files to read.',
    permission: 'module_read',
    modes: ['odoo_online'],
    leavesPlatform: false,
    simulated: false,
    parameters: MODULE_LIST_FILES_SCHEMA,
    availableToModel: true,
    validate: () => null,
    execute: async (_input, context) => {
      const archive = await this.archiveFor(context);
      const listing = archive.list();
      return {
        moduleRoot: listing.moduleRoot,
        totalFiles: listing.totalFiles,
        directories: listing.directories,
      };
    },
  };

  private readonly transform: ToolDefinition<Record<string, never>> = {
    name: 'module_transform',
    description:
      'Rewrite the uploaded Odoo module so it is compatible with Odoo Online. ' +
      'Renames models without x_ prefix, renames custom fields without x_ prefix, ' +
      'fixes Odoo 19 view syntax (<tree> → <list>, oe_chatter div → <chatter/>), ' +
      'and flags items that cannot be transformed (controllers, PDF reports, method overrides). ' +
      'Returns a transform report. The result replaces the original module for all ' +
      'subsequent module_list_files and module_read_file calls in this task. ' +
      'Call this once after Phase 1 analysis, before deploying.',
    permission: 'module_read',
    modes: ['odoo_online'],
    leavesPlatform: false,
    simulated: false,
    parameters: MODULE_TRANSFORM_SCHEMA,
    availableToModel: true,
    validate: () => null,
    execute: async (_input, context) => {
      const archive = await this.archiveFor(context);

      // Retrieve the raw ZIP bytes so binary files can be copied verbatim.
      const rawBytes = await this.archives.getRawBytes(context.taskId);

      const originalFilename = await this.archives.getFilename(context.taskId);
      const result = await transformModule(archive, originalFilename, rawBytes ?? undefined);

      // Parse the transformed ZIP as a new ModuleArchive so read tools use it.
      const transformedArchive = await ModuleArchive.open(result.zipBuffer, `${result.newModuleName}.zip`);
      this.archives.putTransformed(context.taskId, transformedArchive, result.zipBuffer, `${result.newModuleName}.zip`);

      // Swap the cache so subsequent module_list_files and module_read_file
      // calls see the transformed content, not the original.
      await this.archives.put(context.taskId, `${result.newModuleName}.zip`, result.zipBuffer);

      const { report } = result;
      return {
        newModuleName: result.newModuleName,
        filesChanged: report.filesChanged,
        filesUnchanged: report.filesUnchanged,
        modelRenames: report.modelRenames,
        fieldRenames: report.fieldRenames,
        syntaxFixes: report.syntaxFixes,
        notTransformable: report.notTransformable,
      };
    },
  };

  private readonly readFile: ToolDefinition<{ path: string }> = {
    name: 'module_read_file',
    description:
      'Read the text of one file from the uploaded Odoo module. Use the path exactly as ' +
      'module_list_files returned it. Binary files are refused. Maximum 100 KB per call.',
    permission: 'module_read',
    modes: ['odoo_online'],
    leavesPlatform: false,
    simulated: false,
    parameters: MODULE_READ_FILE_SCHEMA,
    availableToModel: true,
    validate: (input) => {
      const path = (input as { path?: unknown } | null)?.path;
      const checked = requestedPath(path);
      return 'error' in checked ? checked.error : null;
    },
    execute: async (input, context) => {
      const checked = requestedPath(input.path);
      if ('error' in checked) throw new ModuleArchiveError(checked.error);
      const archive = await this.archiveFor(context);
      const file = await archive.read(checked.path);
      return { path: file.path, sizeBytes: file.sizeBytes, content: file.content };
    },
  };
}
