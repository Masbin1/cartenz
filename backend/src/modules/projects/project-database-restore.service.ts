import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { and, desc, eq, inArray, lt } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { mkdir, open, rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { DatabaseService } from '../../core/database/database.service';
import {
  projectBranchInstances,
  projectDatabaseRestores,
  type ProjectDatabaseRestoreRow,
} from '../../core/database/schema';
import { APP_CONFIG } from '../../core/config/config.module';
import type { AppConfig } from '../../core/config/configuration';
import { AuthorizationService } from '../../core/authz/authorization.service';
import type { AuthenticatedUser } from '../../core/authz/authenticated-user';
import { CommandRunner } from '../../core/process/command-runner.service';
import { AuditService } from '../../core/audit/audit.service';
import { AUDIT_EVENTS } from '../../core/audit/audit-events';
import {
  ProjectProvisioningQueue,
  type DatabaseRestoreJobData,
} from './project-provisioning.queue';

export type DatabaseRestoreStatus = 'uploading' | 'queued' | 'restoring' | 'done' | 'failed';

export interface PublicDatabaseRestore {
  readonly id: string;
  readonly branchInstanceId: string;
  readonly label: string;
  readonly databaseName: string;
  readonly mode: 'new' | 'replace';
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly receivedBytes: number;
  readonly status: DatabaseRestoreStatus;
  readonly error: string | null;
  readonly createdAt: string;
  readonly finishedAt: string | null;
}

/** Bytes per upload request: under the portal's 12 MB Nginx body limit. */
export const DATABASE_RESTORE_CHUNK_BYTES = 8 * 1024 * 1024;

/** restore-database.sh's label rule; the database becomes <instance>_<label>. */
const LABEL = /^[a-z0-9][a-z0-9_]{0,19}$/;

/** An upload left unfinished this long is abandoned and its file removed. */
const STALE_UPLOAD_MS = 6 * 60 * 60 * 1000;

/**
 * "Restore database" on a branch instance.
 *
 * An admin uploads an Odoo backup zip from the browser in 8 MB chunks (the
 * portal sits behind a 12 MB request limit), then the worker runs
 * restore-database.sh, which loads it as a NEW "<instance>_<label>" database
 * of that instance - neutralized, never over an existing database, and always
 * inside the instance's dbfilter so it appears in its database list.
 */
@Injectable()
export class ProjectDatabaseRestoreService {
  private readonly logger = new Logger(ProjectDatabaseRestoreService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly authz: AuthorizationService,
    private readonly commands: CommandRunner,
    private readonly queue: ProjectProvisioningQueue,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  get available(): boolean {
    return Boolean(this.config.provisioning?.enabled && this.config.provisioning.dbRestoreScript);
  }

  get maxBytes(): number {
    return this.config.provisioning?.dbUploadMaxBytes ?? 2048 * 1024 * 1024;
  }

  private get uploadDir(): string {
    return this.config.provisioning?.dbUploadDir ?? '/opt/cartenz/.runtime/db-uploads';
  }

  private filePath(id: string): string {
    return join(this.uploadDir, `${id}.zip`);
  }

  /** The latest restores of one instance, newest first. */
  async list(
    user: AuthenticatedUser,
    projectId: string,
    instanceId: string,
  ): Promise<PublicDatabaseRestore[]> {
    await this.authz.requireProjectAccess(user, projectId, { requireAdmin: true });
    await this.loadInstance(projectId, instanceId);
    const rows = await this.database.db
      .select()
      .from(projectDatabaseRestores)
      .where(eq(projectDatabaseRestores.branchInstanceId, instanceId))
      .orderBy(desc(projectDatabaseRestores.createdAt))
      .limit(10);
    return rows.map(toPublic);
  }

  /** Opens an upload; the browser then sends the file with `writeChunk`. */
  async create(
    user: AuthenticatedUser,
    projectId: string,
    instanceId: string,
    input: { label?: string; fileName: string; sizeBytes: number; mode?: 'new' | 'replace' },
  ): Promise<PublicDatabaseRestore & { chunkBytes: number }> {
    await this.authz.requireProjectAccess(user, projectId, { requireAdmin: true });
    if (!this.available) {
      throw new BadRequestException(
        'Restore database is not configured on this deployment (PROJECT_DB_RESTORE_SCRIPT).',
      );
    }
    const instance = await this.loadInstance(projectId, instanceId);
    if (instance.status !== 'running' && instance.status !== 'stopped') {
      throw new BadRequestException('The instance must be running or stopped to restore into it.');
    }

    const replace = input.mode === 'replace';
    // Replace loads into the main database; the label is only a record of it.
    const label = replace ? 'main' : (input.label ?? '').trim().toLowerCase();
    if (!LABEL.test(label)) {
      throw new BadRequestException(
        'The label may only hold lowercase letters, digits and "_", 1 to 20 characters, ' +
          'starting with a letter or digit.',
      );
    }
    const databaseName = replace ? instance.instanceName : `${instance.instanceName}_${label}`;
    if (databaseName.length > 63) {
      throw new BadRequestException('The database name would be longer than 63 characters.');
    }
    if (!input.fileName.toLowerCase().endsWith('.zip')) {
      throw new BadRequestException('Upload an Odoo backup .zip (made with "zip (includes filestore)").');
    }
    if (!Number.isInteger(input.sizeBytes) || input.sizeBytes <= 0) {
      throw new BadRequestException('The file is empty.');
    }
    if (input.sizeBytes > this.maxBytes) {
      throw new PayloadTooLargeException(
        `The backup is ${formatMb(input.sizeBytes)}; the limit is ${formatMb(this.maxBytes)}.`,
      );
    }

    await this.sweepStaleUploads();

    const [active] = await this.database.db
      .select({ id: projectDatabaseRestores.id })
      .from(projectDatabaseRestores)
      .where(
        and(
          eq(projectDatabaseRestores.branchInstanceId, instanceId),
          inArray(projectDatabaseRestores.status, ['uploading', 'queued', 'restoring']),
        ),
      )
      .limit(1);
    if (active) {
      throw new ConflictException('A restore into this instance is already in progress.');
    }
    if (!replace && (await this.databaseExists(databaseName))) {
      throw new ConflictException(
        `Database "${databaseName}" already exists. Choose another label, or delete it first.`,
      );
    }

    // The zip is copied once more and unpacked during the load: room for about
    // four times its size keeps a restore from filling the host's disk.
    await mkdir(this.uploadDir, { recursive: true, mode: 0o700 });
    const disk = await statfs(this.uploadDir);
    const free = Number(disk.bavail) * Number(disk.bsize);
    if (free < input.sizeBytes * 4 + 1024 * 1024 * 1024) {
      throw new BadRequestException(
        `Not enough free disk space on the host for a ${formatMb(input.sizeBytes)} backup ` +
          `(${formatMb(free)} free).`,
      );
    }

    const id = randomUUID();
    const [row] = await this.database.db
      .insert(projectDatabaseRestores)
      .values({
        id,
        projectId,
        branchInstanceId: instanceId,
        instanceName: instance.instanceName,
        label,
        databaseName,
        mode: replace ? 'replace' : 'new',
        fileName: input.fileName.slice(0, 255),
        sizeBytes: input.sizeBytes,
        requestedBy: user.userId,
      })
      .returning();
    // Created empty up front so every chunk can be written at its offset.
    const handle = await open(this.filePath(id), 'w', 0o600);
    await handle.close();
    return { ...toPublic(row), chunkBytes: DATABASE_RESTORE_CHUNK_BYTES };
  }

  /** Writes one chunk at `offset`. Chunks arrive in order; a resend is accepted. */
  async writeChunk(
    user: AuthenticatedUser,
    projectId: string,
    restoreId: string,
    offset: number,
    chunk: Buffer,
  ): Promise<{ receivedBytes: number }> {
    await this.authz.requireProjectAccess(user, projectId, { requireAdmin: true });
    const row = await this.loadRestore(projectId, restoreId);
    if (row.status !== 'uploading') {
      throw new BadRequestException('This upload is no longer accepting data.');
    }
    if (!Buffer.isBuffer(chunk) || chunk.length === 0) {
      throw new BadRequestException('Send the chunk as application/octet-stream.');
    }
    if (chunk.length > DATABASE_RESTORE_CHUNK_BYTES) {
      throw new PayloadTooLargeException('A chunk may be at most 8 MB.');
    }
    if (!Number.isInteger(offset) || offset < 0 || offset > row.receivedBytes) {
      throw new BadRequestException(
        `Expected the chunk at offset ${row.receivedBytes}; got ${String(offset)}.`,
      );
    }
    if (offset + chunk.length > row.sizeBytes) {
      throw new BadRequestException('The chunk runs past the declared file size.');
    }

    const handle = await open(this.filePath(row.id), 'r+');
    try {
      await handle.write(chunk, 0, chunk.length, offset);
    } finally {
      await handle.close();
    }
    const receivedBytes = Math.max(row.receivedBytes, offset + chunk.length);
    await this.database.db
      .update(projectDatabaseRestores)
      .set({ receivedBytes, updatedAt: new Date() })
      .where(eq(projectDatabaseRestores.id, row.id));
    return { receivedBytes };
  }

  /** The whole file is in: queue the load. */
  async finish(
    user: AuthenticatedUser,
    projectId: string,
    restoreId: string,
  ): Promise<PublicDatabaseRestore> {
    await this.authz.requireProjectAccess(user, projectId, { requireAdmin: true });
    const row = await this.loadRestore(projectId, restoreId);
    if (row.status !== 'uploading') {
      throw new BadRequestException('This restore has already been started.');
    }
    if (row.receivedBytes !== row.sizeBytes) {
      throw new BadRequestException(
        `The upload is incomplete: ${row.receivedBytes} of ${row.sizeBytes} bytes received.`,
      );
    }
    const [updated] = await this.database.db
      .update(projectDatabaseRestores)
      .set({ status: 'queued', updatedAt: new Date() })
      .where(eq(projectDatabaseRestores.id, row.id))
      .returning();
    await this.queue.enqueueDatabaseRestore({
      restoreId: row.id,
      instanceName: row.instanceName,
      label: row.label,
      replace: row.mode === 'replace',
    });
    await this.audit.record({
      event: AUDIT_EVENTS.PROJECT_DATABASE_RESTORE_REQUESTED,
      projectId,
      userId: user.userId,
      metadata: {
        instanceName: row.instanceName,
        databaseName: row.databaseName,
        mode: row.mode,
        fileName: row.fileName,
        sizeBytes: row.sizeBytes,
      },
    });
    return toPublic(updated);
  }

  /** Abandons an upload that has not been started yet. */
  async cancel(user: AuthenticatedUser, projectId: string, restoreId: string): Promise<void> {
    await this.authz.requireProjectAccess(user, projectId, { requireAdmin: true });
    const row = await this.loadRestore(projectId, restoreId);
    if (row.status !== 'uploading') return;
    await rm(this.filePath(row.id), { force: true });
    await this.database.db
      .update(projectDatabaseRestores)
      .set({ status: 'failed', error: 'Cancelled.', finishedAt: new Date(), updatedAt: new Date() })
      .where(eq(projectDatabaseRestores.id, row.id));
  }

  /** Worker: run restore-database.sh and record the outcome. */
  async complete(data: DatabaseRestoreJobData): Promise<void> {
    const [row] = await this.database.db
      .select()
      .from(projectDatabaseRestores)
      .where(eq(projectDatabaseRestores.id, data.restoreId))
      .limit(1);
    if (!row || row.status !== 'queued') return;

    await this.database.db
      .update(projectDatabaseRestores)
      .set({ status: 'restoring', updatedAt: new Date() })
      .where(eq(projectDatabaseRestores.id, row.id));

    const script = this.config.provisioning?.dbRestoreScript;
    let error: string | null = null;
    if (!script) {
      error = 'Restore database is not configured on this deployment.';
    } else {
      try {
        const result = await this.commands.run(
          'sudo',
          [
            '-n',
            script,
            row.instanceName,
            row.label,
            row.id,
            ...(row.mode === 'replace' ? ['--replace'] : []),
          ],
          { cwd: '/', timeoutMs: this.config.process.maxTimeoutMs },
        );
        if (result.exitCode !== 0) {
          error = summariseError(result.stderr || result.stdout) || `exit code ${result.exitCode}`;
        }
      } catch (caught) {
        error = (caught as Error).message;
      }
    }
    // The script removes the upload itself; this covers a run that never
    // reached it (not configured, sudo refused, timeout).
    await rm(this.filePath(row.id), { force: true }).catch(() => undefined);

    await this.database.db
      .update(projectDatabaseRestores)
      .set({
        status: error ? 'failed' : 'done',
        error: error ? error.slice(0, 2000) : null,
        finishedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(projectDatabaseRestores.id, row.id));
    await this.audit.record({
      event: error
        ? AUDIT_EVENTS.PROJECT_DATABASE_RESTORE_FAILED
        : AUDIT_EVENTS.PROJECT_DATABASE_RESTORE_COMPLETED,
      projectId: row.projectId,
      userId: row.requestedBy,
      metadata: { instanceName: row.instanceName, databaseName: row.databaseName, error },
    });
    if (error) this.logger.warn(`Database restore ${row.databaseName} failed: ${error}`);
    else this.logger.log(`Database restore ${row.databaseName} done`);
  }

  private async sweepStaleUploads(): Promise<void> {
    const cutoff = new Date(Date.now() - STALE_UPLOAD_MS);
    const stale = await this.database.db
      .update(projectDatabaseRestores)
      .set({
        status: 'failed',
        error: 'The upload was not finished and has been discarded.',
        finishedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(projectDatabaseRestores.status, 'uploading'),
          lt(projectDatabaseRestores.updatedAt, cutoff),
        ),
      )
      .returning({ id: projectDatabaseRestores.id });
    for (const { id } of stale) {
      await rm(this.filePath(id), { force: true }).catch(() => undefined);
    }
  }

  private async databaseExists(name: string): Promise<boolean> {
    try {
      const result = (await this.database.db.execute(
        sql`select 1 from pg_database where datname = ${name}`,
      )) as unknown as { rows?: unknown[] };
      return (result.rows?.length ?? 0) > 0;
    } catch {
      // restore-database.sh checks again as root; never block on this probe.
      return false;
    }
  }

  private async loadInstance(projectId: string, instanceId: string) {
    const [instance] = await this.database.db
      .select()
      .from(projectBranchInstances)
      .where(
        and(
          eq(projectBranchInstances.id, instanceId),
          eq(projectBranchInstances.projectId, projectId),
        ),
      )
      .limit(1);
    if (!instance || instance.status === 'torn_down') {
      throw new NotFoundException('Branch instance not found.');
    }
    return instance;
  }

  private async loadRestore(projectId: string, restoreId: string) {
    const [row] = await this.database.db
      .select()
      .from(projectDatabaseRestores)
      .where(
        and(
          eq(projectDatabaseRestores.id, restoreId),
          eq(projectDatabaseRestores.projectId, projectId),
        ),
      )
      .limit(1);
    if (!row) throw new NotFoundException('Restore not found.');
    return row;
  }
}

function toPublic(row: ProjectDatabaseRestoreRow): PublicDatabaseRestore {
  return {
    id: row.id,
    branchInstanceId: row.branchInstanceId,
    label: row.label,
    databaseName: row.databaseName,
    mode: row.mode === 'replace' ? 'replace' : 'new',
    fileName: row.fileName,
    sizeBytes: row.sizeBytes,
    receivedBytes: row.receivedBytes,
    status: row.status as DatabaseRestoreStatus,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}

function formatMb(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

/** The script's own ERROR lines, else its last line; bounded. */
export function summariseError(output: string): string {
  const lines = output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const firstError = lines.findIndex((line) => line.startsWith('ERROR:'));
  if (firstError === -1) return (lines[lines.length - 1] ?? '').slice(0, 600);
  const first = lines[firstError].replace(/^ERROR:\s*/, '');
  // "loading failed ... Last lines:" is followed by Odoo's own traceback; its
  // last non-ERROR line is the actual cause.
  const cause = lines
    .slice(firstError + 1)
    .filter((line) => !line.startsWith('ERROR:'))
    .pop();
  return (cause ? `${first} ${cause}` : first).slice(0, 600);
}
