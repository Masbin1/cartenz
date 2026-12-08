import { Controller, Get } from '@nestjs/common';
import { and, desc, eq, gte, isNull, or } from 'drizzle-orm';
import { readFile } from 'node:fs/promises';
import { DatabaseService } from '../../core/database/database.service';
import { estateAlerts, instanceMetrics, projects } from '../../core/database/schema';
import { AuthorizationService } from '../../core/authz/authorization.service';
import { CurrentUser } from '../../core/http/current-user.decorator';
import type { AuthenticatedUser } from '../../core/authz/authenticated-user';
import { EstateCapacityService } from './estate-capacity.service';
import { BACKUP_RUNS_LOG } from './estate-monitor.service';
import { parseLastBackupRun } from './estate-rules';

const MIB = 1024 * 1024;

/**
 * The administrators' view of the estate (ADR-096 §6, §13).
 *
 *   GET /estate   instances with live memory against cap, the host budget,
 *                 disk, the last nightly backup, open and recent alerts
 *
 * Administrators only: it lists every client instance on the host.
 */
@Controller('estate')
export class EstateController {
  constructor(
    private readonly database: DatabaseService,
    private readonly capacity: EstateCapacityService,
    private readonly authz: AuthorizationService,
  ) {}

  @Get()
  async overview(@CurrentUser() user: AuthenticatedUser) {
    await this.authz.requireAdmin(user);

    const since = new Date(Date.now() - 7 * 24 * 3_600_000);
    const [instances, budget, disk, alerts, latest, summary, projectRows] = await Promise.all([
      this.capacity.instances(),
      this.capacity.checkBudget(),
      this.capacity.disk('/'),
      this.database.db
        .select()
        .from(estateAlerts)
        .where(or(isNull(estateAlerts.resolvedAt), gte(estateAlerts.openedAt, since)))
        .orderBy(desc(estateAlerts.openedAt))
        .limit(100),
      this.database.db
        .selectDistinctOn([instanceMetrics.unit], {
          unit: instanceMetrics.unit,
          cpuPercent: instanceMetrics.cpuPercent,
          sampledAt: instanceMetrics.sampledAt,
        })
        .from(instanceMetrics)
        .where(eq(instanceMetrics.resolutionS, 60))
        .orderBy(instanceMetrics.unit, desc(instanceMetrics.sampledAt)),
      readFile(BACKUP_RUNS_LOG, 'utf8').catch(() => null),
      this.database.db
        .select({ id: projects.id, name: projects.name, provisioningUrl: projects.provisioningUrl })
        .from(projects)
        .where(and(isNull(projects.archivedAt), eq(projects.provisioningStatus, 'provisioned'))),
    ]);

    const cpuByUnit = new Map(latest.map((row) => [row.unit, row]));
    const projectByHost = new Map(
      projectRows
        .filter((row) => row.provisioningUrl)
        .map((row) => [hostLabel(row.provisioningUrl as string), row]),
    );

    return {
      host: {
        budgetMb: budget.budgetMb,
        committedMb: budget.committedMb,
        nextInstanceMb: budget.requestedMb,
        roomForAnother: budget.allowed,
        disk: disk
          ? {
              totalBytes: disk.totalBytes,
              freeBytes: disk.freeBytes,
              usedPercent: disk.usedPercent,
            }
          : null,
      },
      instances: instances
        .filter((instance) => instance.counted)
        .map((instance) => {
          const project = projectByHost.get(instance.name) ?? null;
          return {
            unit: instance.unit,
            name: instance.name,
            running: instance.processes > 0,
            memoryCurrentMb: Math.round(instance.memoryCurrentBytes / MIB),
            memoryMaxMb:
              instance.memoryMaxBytes === null ? null : Math.round(instance.memoryMaxBytes / MIB),
            cpuPercent: cpuByUnit.get(instance.unit)?.cpuPercent ?? null,
            oomKills: instance.oomKills,
            project: project ? { id: project.id, name: project.name } : null,
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name)),
      lastBackup: parseLastBackupRun(summary),
      alerts: alerts.map((alert) => ({
        id: alert.id,
        unit: alert.unit,
        kind: alert.kind,
        severity: alert.severity,
        message: alert.message,
        openedAt: alert.openedAt.toISOString(),
        lastSeenAt: alert.lastSeenAt.toISOString(),
        resolvedAt: alert.resolvedAt?.toISOString() ?? null,
        notifiedAt: alert.notifiedAt?.toISOString() ?? null,
      })),
    };
  }
}

/** `https://acme.masbintang.space/` -> `acme`, the label the unit is named after. */
export function hostLabel(url: string): string {
  try {
    return new URL(url).hostname.split('.')[0] ?? '';
  } catch {
    return '';
  }
}
