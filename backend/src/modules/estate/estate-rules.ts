/**
 * The estate monitor's rules, kept pure so they are tested without a host
 * (ADR-096 §6). The service samples the host and feeds these; these decide
 * which conditions are open.
 */

export type AlertSeverity = 'warn' | 'fail';

export type AlertKind =
  | 'instance_down'
  | 'memory_near_cap'
  | 'oom_kill'
  | 'gevent_loop'
  | 'disk_warn'
  | 'disk_fail'
  | 'backup_failed'
  | 'backup_missed';

export interface Condition {
  readonly unit: string;
  readonly kind: AlertKind;
  readonly severity: AlertSeverity;
  readonly message: string;
}

/** One unit's state in one sample, as the monitor needs it. */
export interface UnitSample {
  readonly unit: string;
  readonly counted: boolean;
  readonly processes: number;
  readonly memoryCurrentBytes: number;
  readonly memoryMaxBytes: number | null;
  readonly oomKills: number;
  /**
   * Age in seconds of the unit's `odoo-bin gevent` child, or null when it has
   * none. A prefork instance whose child is always young is respawning it.
   */
  readonly geventChildAgeS: number | null;
  /** True when the unit runs prefork (has children), so a gevent child is expected. */
  readonly prefork: boolean;
}

export interface MonitorThresholds {
  /** Memory at or above this fraction of MemoryMax counts as near the cap. */
  readonly memoryFraction: number;
  /** Consecutive samples near the cap before it is a condition. */
  readonly memorySamples: number;
  readonly diskWarnPercent: number;
  readonly diskFailPercent: number;
  /** A gevent child younger than this, in this many consecutive samples, is a loop. */
  readonly geventMinAgeS: number;
  readonly geventSamples: number;
  /** Hours after which no nightly backup counts as missed. */
  readonly backupMaxAgeHours: number;
}

export const DEFAULT_THRESHOLDS: MonitorThresholds = {
  memoryFraction: 0.9,
  memorySamples: 10,
  diskWarnPercent: 85,
  diskFailPercent: 92,
  geventMinAgeS: 60,
  geventSamples: 2,
  backupMaxAgeHours: 26,
};

/** Per-unit counters carried between samples. */
export interface UnitHistory {
  readonly nearCapStreak: number;
  readonly youngGeventStreak: number;
  readonly lastOomKills: number | null;
}

export const EMPTY_HISTORY: UnitHistory = {
  nearCapStreak: 0,
  youngGeventStreak: 0,
  lastOomKills: null,
};

const MIB = 1024 * 1024;

/**
 * The conditions one unit's sample opens, and its history for next time.
 * `expectedRunning` is false for a unit that is not supposed to be up
 * (a stopped preview), so a stopped one is not reported as down.
 */
export function evaluateUnit(
  sample: UnitSample,
  history: UnitHistory,
  thresholds: MonitorThresholds = DEFAULT_THRESHOLDS,
): { conditions: Condition[]; history: UnitHistory } {
  const conditions: Condition[] = [];

  if (!sample.counted) {
    return { conditions, history: EMPTY_HISTORY };
  }

  if (sample.processes === 0) {
    conditions.push({
      unit: sample.unit,
      kind: 'instance_down',
      severity: 'fail',
      message: `${sample.unit} has no running process.`,
    });
    return { conditions, history: { ...EMPTY_HISTORY, lastOomKills: sample.oomKills } };
  }

  const nearCap =
    sample.memoryMaxBytes !== null &&
    sample.memoryCurrentBytes >= sample.memoryMaxBytes * thresholds.memoryFraction;
  const nearCapStreak = nearCap ? history.nearCapStreak + 1 : 0;
  if (nearCapStreak >= thresholds.memorySamples && sample.memoryMaxBytes !== null) {
    conditions.push({
      unit: sample.unit,
      kind: 'memory_near_cap',
      severity: 'warn',
      message:
        `${sample.unit} has used ${Math.round(sample.memoryCurrentBytes / MIB)} MiB of its ` +
        `${Math.round(sample.memoryMaxBytes / MIB)} MiB cap for ${nearCapStreak} minutes.`,
    });
  }

  if (history.lastOomKills !== null && sample.oomKills > history.lastOomKills) {
    conditions.push({
      unit: sample.unit,
      kind: 'oom_kill',
      severity: 'fail',
      message:
        `The kernel killed ${sample.oomKills - history.lastOomKills} process(es) in ` +
        `${sample.unit} for exceeding its memory cap.`,
    });
  }

  const youngGevent =
    sample.prefork &&
    (sample.geventChildAgeS === null || sample.geventChildAgeS < thresholds.geventMinAgeS);
  const youngGeventStreak = youngGevent ? history.youngGeventStreak + 1 : 0;
  if (youngGeventStreak >= thresholds.geventSamples) {
    conditions.push({
      unit: sample.unit,
      kind: 'gevent_loop',
      severity: 'fail',
      message:
        `${sample.unit} keeps respawning its odoo-bin gevent child (websocket down, CPU wasted). ` +
        'Run infrastructure/scripts/repair-odoo-gevent.sh as root.',
    });
  }

  return {
    conditions,
    history: { nearCapStreak, youngGeventStreak, lastOomKills: sample.oomKills },
  };
}

export function evaluateDisk(
  usedPercent: number | null,
  thresholds: MonitorThresholds = DEFAULT_THRESHOLDS,
): Condition[] {
  if (usedPercent === null) return [];
  if (usedPercent >= thresholds.diskFailPercent) {
    return [
      {
        unit: 'host',
        kind: 'disk_fail',
        severity: 'fail',
        message: `The root filesystem is ${usedPercent}% full. Instances, databases and backups all write here.`,
      },
    ];
  }
  if (usedPercent >= thresholds.diskWarnPercent) {
    return [
      {
        unit: 'host',
        kind: 'disk_warn',
        severity: 'warn',
        message: `The root filesystem is ${usedPercent}% full.`,
      },
    ];
  }
  return [];
}

/** The last line of /var/log/cartenz/backup-runs.jsonl, parsed. */
export interface BackupRun {
  readonly finished_at: string;
  readonly status: string;
  readonly ok: number;
  readonly failed: number;
  readonly failed_projects?: readonly string[];
  readonly note?: string;
}

export function parseLastBackupRun(content: string | null): BackupRun | null {
  if (!content) return null;
  const lines = content.trim().split('\n').filter((line) => line.trim() !== '');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const parsed = JSON.parse(lines[index]) as BackupRun;
      if (typeof parsed.finished_at === 'string' && typeof parsed.status === 'string') return parsed;
    } catch {
      // A torn last line (the run is still writing) falls back to the one before.
    }
  }
  return null;
}

/**
 * Backup conditions. `timerInstalled` is false until the operator installs
 * cartenz-backup.timer; before then a missing run is not an alert, because
 * nothing was supposed to run.
 */
export function evaluateBackup(
  lastRun: BackupRun | null,
  now: Date,
  timerInstalled: boolean,
  thresholds: MonitorThresholds = DEFAULT_THRESHOLDS,
  /**
   * When the timer unit was installed (its file's mtime). With no run on
   * record yet, "missed" counts from here: a timer installed at 09:18 has not
   * missed a 01:30 run, and reporting it did emailed every administrator a
   * failure on the morning the backups were switched on.
   */
  timerInstalledAt: Date | null = null,
): Condition[] {
  if (!timerInstalled) return [];

  if (!lastRun && timerInstalledAt) {
    const sinceInstall = (now.getTime() - timerInstalledAt.getTime()) / 3_600_000;
    if (sinceInstall <= thresholds.backupMaxAgeHours) return [];
  }

  if (lastRun && lastRun.status !== 'ok') {
    const detail =
      lastRun.status === 'skipped_low_disk'
        ? `it was skipped for low disk (${lastRun.note ?? ''})`
        : `${lastRun.failed} project(s) failed: ${(lastRun.failed_projects ?? []).join(', ')}`;
    return [
      {
        unit: 'backup',
        kind: 'backup_failed',
        severity: 'fail',
        message: `The nightly backup finished at ${lastRun.finished_at} but ${detail}.`,
      },
    ];
  }

  const finished = lastRun ? Date.parse(lastRun.finished_at) : Number.NaN;
  const ageHours = Number.isNaN(finished) ? Infinity : (now.getTime() - finished) / 3_600_000;
  if (ageHours > thresholds.backupMaxAgeHours) {
    return [
      {
        unit: 'backup',
        kind: 'backup_missed',
        severity: 'fail',
        message: lastRun
          ? `No nightly backup has completed since ${lastRun.finished_at}.`
          : 'No nightly backup has completed yet, although the timer is installed.',
      },
    ];
  }
  return [];
}

/** CPU percent of one core between two cumulative usage readings. */
export function cpuPercent(
  previousUsec: number | null,
  currentUsec: number,
  elapsedMs: number,
): number | null {
  if (previousUsec === null || elapsedMs <= 0 || currentUsec < previousUsec) return null;
  return Math.round(((currentUsec - previousUsec) / 1000 / elapsedMs) * 1000) / 10;
}
