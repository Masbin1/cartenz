import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DatabaseService } from '../../core/database/database.service';
import { taskModuleArchives } from '../../core/database/schema';
import { ModuleArchive } from './module-archive';

/**
 * Where an uploaded module lives while its task runs (ADR-098).
 *
 * Postgres, not a directory: the API process takes the upload and the worker
 * process reads it, and a shared path between two processes is a deployment
 * detail that fails quietly. The row is removed with its task (ON DELETE
 * CASCADE), so nothing needs cleaning up.
 *
 * The archive is validated when it is stored AND when it is read. Storing is the
 * person's chance to be told "that is not a module"; reading again costs a
 * header scan and means a row written by anything other than `put` is still
 * checked before a model sees a byte of it.
 */
@Injectable()
export class ModuleArchiveStore {
  /**
   * Parsed archives, keyed by task id. A task's tool loop calls
   * `module_read_file` dozens of times; re-inflating the zip's directory for
   * each would be most of its cost. Small by construction (the worker holds a
   * handful of live tasks) and dropped when a task settles.
   */
  private readonly cache = new Map<string, ModuleArchive>();

  constructor(private readonly database: DatabaseService) {}

  /** Validates and stores the archive for a task, replacing any earlier one. */
  async put(taskId: string, filename: string, bytes: Buffer): Promise<ModuleArchive> {
    const archive = await ModuleArchive.open(bytes, filename);
    await this.database.db
      .insert(taskModuleArchives)
      .values({ taskId, filename, byteSize: bytes.length, content: bytes })
      .onConflictDoUpdate({
        target: taskModuleArchives.taskId,
        set: { filename, byteSize: bytes.length, content: bytes },
      });
    this.cache.set(taskId, archive);
    return archive;
  }

  /** The task's archive, or null when it has none. */
  async get(taskId: string): Promise<ModuleArchive | null> {
    const cached = this.cache.get(taskId);
    if (cached) return cached;

    const [row] = await this.database.db
      .select({ filename: taskModuleArchives.filename, content: taskModuleArchives.content })
      .from(taskModuleArchives)
      .where(eq(taskModuleArchives.taskId, taskId))
      .limit(1);
    if (!row) return null;

    const archive = await ModuleArchive.open(row.content, row.filename);
    this.cache.set(taskId, archive);
    return archive;
  }

  /** Whether the task carries a module, without parsing it. */
  async has(taskId: string): Promise<boolean> {
    if (this.cache.has(taskId)) return true;
    const [row] = await this.database.db
      .select({ taskId: taskModuleArchives.taskId })
      .from(taskModuleArchives)
      .where(eq(taskModuleArchives.taskId, taskId))
      .limit(1);
    return Boolean(row);
  }

  /** Drops the in-memory copy. The stored row goes with its task. */
  forget(taskId: string): void {
    this.cache.delete(taskId);
  }
}
