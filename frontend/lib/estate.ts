/**
 * Presentation rules for the private-cloud estate (ADR-096 §6, §13): the
 * administrators' estate page and a project's usage row. Pure, so they are
 * tested without a browser.
 */

import type { StatusTone } from './format';

/** `310` -> `310 MiB`, `1536` -> `1.5 GiB`. Null reads as an em dash. */
export function formatMib(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (value >= 1024) {
    const gib = value / 1024;
    return `${gib >= 10 ? Math.round(gib) : Math.round(gib * 10) / 10} GiB`;
  }
  return `${Math.round(value)} MiB`;
}

/** Bytes as the larger unit that keeps the number readable. */
export function formatBytes(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  const rounded = size >= 10 || unit === 0 ? Math.round(size) : Math.round(size * 10) / 10;
  return `${rounded} ${units[unit]}`;
}

/**
 * Share of a cap in use, 0..100, or null when there is no cap (an instance
 * created before ADR-096 has none; showing a bar against nothing would lie).
 */
export function usagePercent(current: number | null, cap: number | null): number | null {
  if (current === null || cap === null || cap <= 0) return null;
  return Math.min(100, Math.max(0, Math.round((current / cap) * 100)));
}

/** Bar colour: calm under 75%, amber to 90%, red above. */
export function usageTone(percent: number | null): StatusTone {
  if (percent === null) return 'neutral';
  if (percent >= 90) return 'failure';
  if (percent >= 75) return 'waiting';
  return 'success';
}

/** The words an alert kind is shown as. Unknown kinds fall back to the raw kind. */
const ALERT_LABELS: Record<string, string> = {
  instance_down: 'Instance down',
  memory_near_cap: 'Memory near its cap',
  oom_kill: 'Killed for memory',
  gevent_loop: 'Websocket process respawning',
  disk_warn: 'Disk filling up',
  disk_fail: 'Disk nearly full',
  backup_failed: 'Nightly backup failed',
  backup_missed: 'Nightly backup missed',
};

export function alertLabel(kind: string): string {
  return ALERT_LABELS[kind] ?? kind.replace(/_/g, ' ');
}

export function alertTone(severity: string, resolved: boolean): StatusTone {
  if (resolved) return 'idle';
  return severity === 'fail' ? 'failure' : 'waiting';
}

/**
 * The deploy webhook's last outcome, as stored by the API
 * (`deploy queued: staging @ 1a2b3c4` / `ignored: <reason>`), split into a tone
 * and the sentence to show.
 */
export function webhookOutcome(result: string | null): { tone: StatusTone; text: string } | null {
  if (!result) return null;
  if (result.startsWith('deploy queued')) return { tone: 'success', text: result };
  if (result.startsWith('ignored:')) return { tone: 'neutral', text: `Ignored — ${result.slice(8).trim()}` };
  return { tone: 'neutral', text: result };
}
