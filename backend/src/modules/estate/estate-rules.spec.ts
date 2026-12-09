import {
  cpuPercent,
  EMPTY_HISTORY,
  evaluateBackup,
  evaluateDisk,
  evaluateUnit,
  parseLastBackupRun,
  type UnitHistory,
  type UnitSample,
} from './estate-rules';

const MIB = 1024 * 1024;

function sample(overrides: Partial<UnitSample> = {}): UnitSample {
  return {
    unit: 'odoo-acme.service',
    counted: true,
    processes: 4,
    memoryCurrentBytes: 200 * MIB,
    memoryMaxBytes: 900 * MIB,
    oomKills: 0,
    geventChildAgeS: 3600,
    prefork: true,
    ...overrides,
  };
}

function run(samples: UnitSample[]) {
  let history: UnitHistory = EMPTY_HISTORY;
  let last: ReturnType<typeof evaluateUnit> = { conditions: [], history };
  for (const item of samples) {
    last = evaluateUnit(item, history);
    history = last.history;
  }
  return last;
}

describe('evaluateUnit (ADR-096 §6)', () => {
  it('reports nothing for a healthy instance', () => {
    expect(run([sample(), sample()]).conditions).toEqual([]);
  });

  it('reports a unit with no process as down', () => {
    const { conditions } = run([sample({ processes: 0 })]);
    expect(conditions.map((c) => c.kind)).toEqual(['instance_down']);
  });

  it('ignores previews entirely', () => {
    expect(run([sample({ counted: false, processes: 0 })]).conditions).toEqual([]);
  });

  it('needs ten consecutive minutes near the cap, and resets when it drops', () => {
    const near = sample({ memoryCurrentBytes: 850 * MIB });
    expect(run(Array(9).fill(near)).conditions).toEqual([]);
    expect(run(Array(10).fill(near)).conditions.map((c) => c.kind)).toEqual(['memory_near_cap']);
    expect(run([...Array(9).fill(near), sample(), near]).conditions).toEqual([]);
  });

  it('never reports an uncapped instance as near its cap', () => {
    const uncapped = sample({ memoryMaxBytes: null, memoryCurrentBytes: 3000 * MIB });
    expect(run(Array(20).fill(uncapped)).conditions).toEqual([]);
  });

  it('reports a rise in OOM kills, not the count already there at start', () => {
    expect(run([sample({ oomKills: 3 })]).conditions).toEqual([]);
    const { conditions } = run([sample({ oomKills: 3 }), sample({ oomKills: 5 })]);
    expect(conditions.map((c) => c.kind)).toEqual(['oom_kill']);
    expect(conditions[0].message).toMatch(/killed 2 process/);
  });

  it('detects the gevent respawn loop on two young samples, as found on this host', () => {
    const young = sample({ geventChildAgeS: 0 });
    expect(run([young]).conditions).toEqual([]);
    const { conditions } = run([young, young]);
    expect(conditions.map((c) => c.kind)).toEqual(['gevent_loop']);
    expect(conditions[0].message).toMatch(/repair-odoo-gevent\.sh/);
  });

  it('treats a missing gevent child on a prefork instance as part of the loop', () => {
    const { conditions } = run([sample({ geventChildAgeS: null }), sample({ geventChildAgeS: 0 })]);
    expect(conditions.map((c) => c.kind)).toEqual(['gevent_loop']);
  });

  it('does not expect a gevent child from a threaded instance', () => {
    const threaded = sample({ prefork: false, geventChildAgeS: null });
    expect(run([threaded, threaded, threaded]).conditions).toEqual([]);
  });
});

describe('evaluateDisk', () => {
  it('warns at 85% and fails at 92%', () => {
    expect(evaluateDisk(80)).toEqual([]);
    expect(evaluateDisk(85).map((c) => c.kind)).toEqual(['disk_warn']);
    expect(evaluateDisk(92).map((c) => c.kind)).toEqual(['disk_fail']);
    expect(evaluateDisk(null)).toEqual([]);
  });
});

describe('backup conditions', () => {
  const now = new Date('2026-12-09T03:00:00Z');
  const ok = { finished_at: '2026-12-08T19:00:00Z', status: 'ok', ok: 2, failed: 0 };

  it('says nothing until the timer is installed', () => {
    expect(evaluateBackup(null, now, false)).toEqual([]);
  });

  it('is quiet after a recent successful run', () => {
    expect(evaluateBackup(ok, now, true)).toEqual([]);
  });

  it('reports a failed run with the projects that failed', () => {
    const failed = { ...ok, status: 'failed', ok: 1, failed: 1, failed_projects: ['acme'] };
    const [condition] = evaluateBackup(failed, now, true);
    expect(condition.kind).toBe('backup_failed');
    expect(condition.message).toMatch(/acme/);
  });

  it('reports a run skipped for low disk', () => {
    const skipped = { ...ok, status: 'skipped_low_disk', ok: 0, note: 'root filesystem 9% free' };
    expect(evaluateBackup(skipped, now, true)[0].message).toMatch(/low disk/);
  });

  it('reports a missed run after 26 hours, and a timer that never ran', () => {
    const old = { ...ok, finished_at: '2026-12-07T19:00:00Z' };
    expect(evaluateBackup(old, now, true).map((c) => c.kind)).toEqual(['backup_missed']);
    expect(evaluateBackup(null, now, true).map((c) => c.kind)).toEqual(['backup_missed']);
  });

  it('does not call a freshly installed timer missed before its first run was due', () => {
    const installedThisMorning = new Date(now.getTime() - 2 * 3_600_000);
    const installedLongAgo = new Date(now.getTime() - 30 * 3_600_000);

    expect(evaluateBackup(null, now, true, undefined, installedThisMorning)).toEqual([]);
    expect(
      evaluateBackup(null, now, true, undefined, installedLongAgo).map((c) => c.kind),
    ).toEqual(['backup_missed']);
  });

  it('reads the last complete line and skips a torn one', () => {
    const content = `${JSON.stringify(ok)}\n{"finished_at":"2026-12-09T0`;
    expect(parseLastBackupRun(content)?.finished_at).toBe(ok.finished_at);
    expect(parseLastBackupRun('')).toBeNull();
    expect(parseLastBackupRun(null)).toBeNull();
  });
});

describe('cpuPercent', () => {
  it('is percent of one core over the interval', () => {
    expect(cpuPercent(0, 30_000_000, 60_000)).toBe(50);
    expect(cpuPercent(null, 30_000_000, 60_000)).toBeNull();
    expect(cpuPercent(50, 10, 60_000)).toBeNull();
  });
});
