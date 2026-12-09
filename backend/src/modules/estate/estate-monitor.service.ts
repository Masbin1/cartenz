import { Injectable, Logger } from '@nestjs/common';
import { and, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseService } from '../../core/database/database.service';
import { estateAlerts, instanceMetrics, users } from '../../core/database/schema';
import { MailSettingsService } from '../settings/mail-settings.service';
import { CGROUP_SYSTEM_SLICE, EstateCapacityService, type InstanceUsage } from './estate-capacity.service';
import {
  cpuPercent,
  DEFAULT_THRESHOLDS,
  EMPTY_HISTORY,
  evaluateBackup,
  evaluateDisk,
  evaluateUnit,
  parseLastBackupRun,
  type Condition,
  type UnitHistory,
} from './estate-rules';

/** Where backup-all-projects.sh appends one JSON line per run. */
export const BACKUP_RUNS_LOG = '/var/log/cartenz/backup-runs.jsonl';
/** Present once the operator has installed the nightly timer. */
export const BACKUP_TIMER_UNIT = '/etc/systemd/system/cartenz-backup.timer';

/**
 * USER_HZ, the unit of /proc/<pid>/stat's starttime. 100 on every Linux
 * architecture this platform runs on (x86_64, arm64); `getconf CLK_TCK` on the
 * host printed 100.
 */
const CLOCK_TICKS_PER_SECOND = 100;

const RAW_RETENTION_MS = 24 * 3_600_000;
const FOLDED_RETENTION_MS = 7 * 24 * 3_600_000;

/**
 * The estate monitor (ADR-096 §6). Runs in cartenz-worker, once a minute.
 *
 * Each tick: read every odoo-* cgroup, the age of each prefork instance's
 * gevent child, the root filesystem and the last nightly backup; store a
 * metrics row per unit; open, refresh or close alert rows; email the
 * administrators about newly opened alerts. Needs no root: cgroup files,
 * /proc/<pid>/stat and the backup summary are world-readable.
 *
 * A tick never throws: a monitor that crashes the worker would take the agent
 * queue down with it.
 */
@Injectable()
export class EstateMonitorService {
  private readonly logger = new Logger(EstateMonitorService.name);
  private readonly history = new Map<string, UnitHistory>();
  private readonly lastCpu = new Map<string, { usec: number; at: number }>();
  private lastFoldAt = 0;

  constructor(
    private readonly database: DatabaseService,
    private readonly capacity: EstateCapacityService,
    private readonly mail: MailSettingsService,
  ) {}

  async tick(now = new Date()): Promise<void> {
    try {
      const instances = await this.capacity.instances();
      const conditions: Condition[] = [];

      if (instances.length > 0) {
        await this.database.db.insert(instanceMetrics).values(
          instances.map((instance) => ({
            unit: instance.unit,
            sampledAt: now,
            resolutionS: 60,
            memoryCurrentBytes: instance.memoryCurrentBytes,
            memoryMaxBytes: instance.memoryMaxBytes,
            cpuPercent: this.cpu(instance, now.getTime()),
            processes: instance.processes,
            oomKills: instance.oomKills,
          })),
        );
      }

      for (const instance of instances) {
        const gevent = await geventChild(instance.unit);
        const { conditions: found, history } = evaluateUnit(
          {
            unit: instance.unit,
            counted: instance.counted,
            processes: instance.processes,
            memoryCurrentBytes: instance.memoryCurrentBytes,
            memoryMaxBytes: instance.memoryMaxBytes,
            oomKills: instance.oomKills,
            geventChildAgeS: gevent.ageS,
            prefork: gevent.prefork,
          },
          this.history.get(instance.unit) ?? EMPTY_HISTORY,
        );
        this.history.set(instance.unit, history);
        conditions.push(...found);
      }

      const disk = await this.capacity.disk('/');
      conditions.push(...evaluateDisk(disk?.usedPercent ?? null));

      const [summary, timerStat] = await Promise.all([
        readFile(BACKUP_RUNS_LOG, 'utf8').catch(() => null),
        stat(BACKUP_TIMER_UNIT).catch(() => null),
      ]);
      conditions.push(
        ...evaluateBackup(
          parseLastBackupRun(summary),
          now,
          timerStat !== null,
          undefined,
          timerStat?.mtime ?? null,
        ),
      );

      const opened = await this.reconcile(conditions, now);
      if (opened.length > 0) await this.notify(opened);

      if (now.getTime() - this.lastFoldAt > 3_600_000) {
        await this.fold(now);
        this.lastFoldAt = now.getTime();
      }
    } catch (error) {
      this.logger.error(`Estate monitor tick failed: ${(error as Error).message}`);
    }
  }

  private cpu(instance: InstanceUsage, at: number): number | null {
    const previous = this.lastCpu.get(instance.unit);
    this.lastCpu.set(instance.unit, { usec: instance.cpuUsageUsec, at });
    return previous ? cpuPercent(previous.usec, instance.cpuUsageUsec, at - previous.at) : null;
  }

  /**
   * Opens a row for each new (unit, kind), refreshes the ones still present
   * and closes the ones that cleared. Returns the rows opened in this tick.
   */
  private async reconcile(conditions: readonly Condition[], now: Date) {
    const open = await this.database.db
      .select()
      .from(estateAlerts)
      .where(isNull(estateAlerts.resolvedAt));

    const key = (unit: string, kind: string) => `${unit}\u0000${kind}`;
    const current = new Map(conditions.map((c) => [key(c.unit, c.kind), c]));
    const existing = new Map(open.map((row) => [key(row.unit, row.kind), row]));

    const cleared = open.filter((row) => !current.has(key(row.unit, row.kind))).map((row) => row.id);
    if (cleared.length > 0) {
      await this.database.db
        .update(estateAlerts)
        .set({ resolvedAt: now })
        .where(inArray(estateAlerts.id, cleared));
    }

    const stillOpen = open.filter((row) => current.has(key(row.unit, row.kind))).map((row) => row.id);
    if (stillOpen.length > 0) {
      await this.database.db
        .update(estateAlerts)
        .set({ lastSeenAt: now })
        .where(inArray(estateAlerts.id, stillOpen));
    }

    const fresh = conditions.filter((c) => !existing.has(key(c.unit, c.kind)));
    if (fresh.length === 0) return [];

    return this.database.db
      .insert(estateAlerts)
      .values(
        fresh.map((c) => ({
          unit: c.unit,
          kind: c.kind,
          severity: c.severity,
          message: c.message,
          openedAt: now,
          lastSeenAt: now,
        })),
      )
      .onConflictDoNothing()
      .returning();
  }

  /** One email per tick to every active administrator, listing what opened. */
  private async notify(opened: ReadonlyArray<typeof estateAlerts.$inferSelect>): Promise<void> {
    const transport = await this.mail.transport();
    if (!transport) {
      this.logger.warn(`${opened.length} estate alert(s) opened; mail is not configured, not sent.`);
      return;
    }

    const active = await this.database.db
      .select({ email: users.email, isSuperuser: users.isSuperuser })
      .from(users)
      .where(and(eq(users.isAdmin, true), eq(users.isActive, true)));
    const { recipients, reason } = alertRecipients(active);
    if (recipients.length === 0) return;

    const portal = await this.mail.portalUrl();
    const lines = opened.map((alert) => `- [${alert.severity.toUpperCase()}] ${alert.message}`);
    const subject =
      opened.length === 1
        ? `Cartenz estate: ${opened[0].kind.replace(/_/g, ' ')} (${opened[0].unit})`
        : `Cartenz estate: ${opened.length} new alerts`;

    try {
      await transport.mailer.sendMail({
        from: transport.from,
        to: recipients,
        subject,
        text:
          `New conditions on the Cartenz host:\n\n${lines.join('\n')}\n\n` +
          (portal ? `Estate page: ${portal}/estate\n` : '') +
          reason,
      });
      await this.database.db
        .update(estateAlerts)
        .set({ notifiedAt: new Date() })
        .where(inArray(estateAlerts.id, opened.map((alert) => alert.id)));
    } catch (error) {
      this.logger.error(`Estate alert email failed: ${(error as Error).message}`);
    }
  }

  /**
   * Folds minute rows older than 24 hours into 5-minute rows and drops
   * 5-minute rows older than 7 days. One SQL statement each, in a transaction.
   */
  private async fold(now: Date): Promise<void> {
    const rawCutoff = new Date(now.getTime() - RAW_RETENTION_MS);
    const foldedCutoff = new Date(now.getTime() - FOLDED_RETENTION_MS);

    await this.database.db.transaction(async (tx) => {
      await tx.execute(sql`
        INSERT INTO instance_metrics
          (unit, sampled_at, resolution_s, memory_current_bytes, memory_max_bytes,
           cpu_percent, processes, oom_kills)
        SELECT unit,
               to_timestamp(floor(extract(epoch FROM sampled_at) / 300) * 300),
               300,
               avg(memory_current_bytes)::bigint,
               max(memory_max_bytes),
               avg(cpu_percent)::real,
               max(processes),
               max(oom_kills)
          FROM instance_metrics
         WHERE resolution_s = 60 AND sampled_at < ${rawCutoff}
         GROUP BY unit, floor(extract(epoch FROM sampled_at) / 300)
      `);
      await tx
        .delete(instanceMetrics)
        .where(and(eq(instanceMetrics.resolutionS, 60), lt(instanceMetrics.sampledAt, rawCutoff)));
      await tx.delete(instanceMetrics).where(lt(instanceMetrics.sampledAt, foldedCutoff));
    });
  }
}

/**
 * The unit's `odoo-bin gevent` child: its age in seconds, and whether the unit
 * runs prefork at all (more than one process). Read from /proc, which needs no
 * root; a unit whose processes cannot be read reports no child.
 */
export async function geventChild(
  unit: string,
  root: string = CGROUP_SYSTEM_SLICE,
): Promise<{ ageS: number | null; prefork: boolean }> {
  let pids: string[];
  try {
    pids = (await readFile(join(root, unit, 'cgroup.procs'), 'utf8'))
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => /^\d+$/.test(line));
  } catch {
    return { ageS: null, prefork: false };
  }

  const prefork = pids.length > 1;
  const uptimeRaw = await readFile('/proc/uptime', 'utf8').catch(() => '');
  const uptimeS = Number.parseFloat(uptimeRaw.split(' ')[0] ?? '');

  for (const pid of pids) {
    const cmdline = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '');
    if (!cmdline.split('\0').includes('gevent') || !cmdline.includes('odoo-bin')) continue;
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '');
    // Field 22 (starttime, clock ticks since boot) comes after the `(comm)`
    // field, which may itself contain spaces; split after the last ')'.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const startTicks = Number.parseInt(fields[19] ?? '', 10);
    if (!Number.isFinite(startTicks) || !Number.isFinite(uptimeS)) return { ageS: null, prefork };
    return { ageS: Math.max(0, Math.round(uptimeS - startTicks / CLOCK_TICKS_PER_SECOND)), prefork };
  }

  return { ageS: null, prefork };
}

export { DEFAULT_THRESHOLDS };

/**
 * Who receives the estate alert email (ADR-096 follow-up): the active
 * superusers. Only when there is none - a deployment from before the role, or
 * every superuser deactivated - does it fall back to every active admin, so an
 * alert is never sent to nobody. `active` is the active administrators.
 */
export function alertRecipients(
  active: ReadonlyArray<{ email: string; isSuperuser: boolean }>,
): { recipients: string[]; reason: string } {
  const superusers = active.filter((user) => user.isSuperuser).map((user) => user.email);
  if (superusers.length > 0) {
    return {
      recipients: superusers,
      reason: 'You are receiving this because you are a Cartenz superuser.',
    };
  }
  return {
    recipients: active.map((user) => user.email),
    reason:
      'You are receiving this because you are a Cartenz administrator and no superuser is ' +
      'configured. Make one administrator a superuser on the Users page to send these to them only.',
  };
}
