import { Inject, Injectable, Logger } from '@nestjs/common';
import { readdir, readFile, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { APP_CONFIG } from '../../core/config/config.module';
import type { AppConfig } from '../../core/config/configuration';

/**
 * Where systemd puts each service's cgroup on a cgroup v2 host. Every file
 * read below is world-readable, so this needs no root and no sudo grant, and
 * it works from inside the hardened platform units (ProtectControlGroups makes
 * /sys/fs/cgroup read-only, not unreadable).
 */
export const CGROUP_SYSTEM_SLICE = '/sys/fs/cgroup/system.slice';

const MIB = 1024 * 1024;

/** One provisioned Odoo instance, as the host sees it right now. */
export interface InstanceUsage {
  /** The systemd unit, e.g. `odoo-acme.service`. */
  readonly unit: string;
  /** The project's technical name, from the unit name. */
  readonly name: string;
  /** False for an ephemeral preview (`odoo-preview-*`), which the budget ignores. */
  readonly counted: boolean;
  readonly memoryCurrentBytes: number;
  /** Null when the unit has no cap (created before ADR-096). */
  readonly memoryMaxBytes: number | null;
  readonly memoryHighBytes: number | null;
  readonly cpuUsageUsec: number;
  /** Times the kernel killed a process in this unit for memory. */
  readonly oomKills: number;
  /** Processes in the unit; 0 means it is not running. */
  readonly processes: number;
}

export interface BudgetDecision {
  readonly allowed: boolean;
  /** MiB the counted instances' caps add up to, uncapped ones at the assumed size. */
  readonly committedMb: number;
  readonly requestedMb: number;
  readonly budgetMb: number;
  readonly message: string | null;
}

export interface DiskUsage {
  readonly totalBytes: number;
  readonly freeBytes: number;
  readonly usedPercent: number;
}

/**
 * What the provisioned estate on this host costs (ADR-096 §4, §6).
 *
 * Reads systemd's cgroup v2 files for every `odoo-*.service`. Used two ways:
 * provisioning asks `checkBudget` before creating an instance, and the
 * monitor samples `instances()` every minute.
 */
@Injectable()
export class EstateCapacityService {
  private readonly logger = new Logger(EstateCapacityService.name);

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  /** Every provisioned Odoo unit with a cgroup (i.e. loaded and started at least once). */
  async instances(root: string = CGROUP_SYSTEM_SLICE): Promise<InstanceUsage[]> {
    let entries: string[];
    try {
      entries = await readdir(root);
    } catch (error) {
      this.logger.warn(`Cannot list ${root}: ${(error as Error).message}`);
      return [];
    }

    const units = entries.filter((entry) => /^odoo-[a-z0-9][a-z0-9_-]{0,62}\.service$/.test(entry));
    const usages = await Promise.all(units.map((unit) => readInstance(join(root, unit), unit)));
    return usages.filter((usage): usage is InstanceUsage => usage !== null);
  }

  /**
   * Whether a new instance of `requestedMb` fits the host's budget.
   * Never throws: an unreadable cgroup tree is treated as an empty estate and
   * logged, because refusing every provisioning on a host where the files are
   * simply laid out differently would be worse than not checking.
   */
  async checkBudget(requestedMb: number = this.config.estate.dedicatedProfileMb): Promise<BudgetDecision> {
    const instances = await this.instances();
    return decideBudget(
      instances,
      requestedMb,
      this.config.estate.memoryBudgetMb,
      this.config.estate.uncappedInstanceMb,
    );
  }

  async disk(path = '/'): Promise<DiskUsage | null> {
    try {
      const stats = await statfs(path);
      const totalBytes = stats.blocks * stats.bsize;
      const freeBytes = stats.bavail * stats.bsize;
      const usedPercent =
        totalBytes > 0 ? Math.round(((totalBytes - stats.bfree * stats.bsize) / totalBytes) * 100) : 0;
      return { totalBytes, freeBytes, usedPercent };
    } catch {
      return null;
    }
  }
}

/**
 * The budget rule, kept pure so it is tested without a host.
 *
 * Only running, non-preview instances count. An instance with no MemoryMax
 * counts at `uncappedMb` (the cap it would get), never at 0: counting the
 * uncapped instances created before ADR-096 as free would admit exactly the
 * overcommit the budget exists to prevent.
 */
export function decideBudget(
  instances: readonly InstanceUsage[],
  requestedMb: number,
  budgetMb: number,
  uncappedMb: number,
): BudgetDecision {
  const committedMb = Math.round(
    instances
      .filter((instance) => instance.counted && instance.processes > 0)
      .reduce(
        (sum, instance) =>
          sum + (instance.memoryMaxBytes === null ? uncappedMb : instance.memoryMaxBytes / MIB),
        0,
      ),
  );

  if (budgetMb === 0) {
    return { allowed: true, committedMb, requestedMb, budgetMb, message: null };
  }

  const allowed = committedMb + requestedMb <= budgetMb;
  return {
    allowed,
    committedMb,
    requestedMb,
    budgetMb,
    message: allowed
      ? null
      : `This host has no room for another Odoo instance: the running instances are capped at ` +
        `${committedMb} MiB of the ${budgetMb} MiB budget, and a new one needs ${requestedMb} MiB. ` +
        'Remove or downsize an instance, or move the estate to a larger host ' +
        '(ESTATE_MEMORY_BUDGET_MB; ADR-096 §4).',
  };
}

/** `max` (no limit) and empty files read as null; anything else as a byte count. */
export function parseCgroupLimit(raw: string): number | null {
  const value = raw.trim();
  if (value === '' || value === 'max') return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseKeyedFile(raw: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of raw.split('\n')) {
    const [key, value] = line.trim().split(/\s+/);
    if (key && value !== undefined && /^\d+$/.test(value)) out[key] = Number.parseInt(value, 10);
  }
  return out;
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

async function readInstance(directory: string, unit: string): Promise<InstanceUsage | null> {
  const [current, max, high, cpu, events, procs] = await Promise.all([
    readText(join(directory, 'memory.current')),
    readText(join(directory, 'memory.max')),
    readText(join(directory, 'memory.high')),
    readText(join(directory, 'cpu.stat')),
    readText(join(directory, 'memory.events')),
    readText(join(directory, 'cgroup.procs')),
  ]);

  if (current === null) return null;

  const name = unit.replace(/^odoo-/, '').replace(/\.service$/, '');
  return {
    unit,
    name,
    counted: !name.startsWith('preview-'),
    memoryCurrentBytes: parseCgroupLimit(current) ?? 0,
    memoryMaxBytes: max === null ? null : parseCgroupLimit(max),
    memoryHighBytes: high === null ? null : parseCgroupLimit(high),
    cpuUsageUsec: parseKeyedFile(cpu ?? '').usage_usec ?? 0,
    oomKills: parseKeyedFile(events ?? '').oom_kill ?? 0,
    processes: (procs ?? '').split('\n').filter((line) => line.trim() !== '').length,
  };
}
