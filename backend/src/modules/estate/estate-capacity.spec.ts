import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decideBudget,
  EstateCapacityService,
  parseCgroupLimit,
  parseKeyedFile,
  type InstanceUsage,
} from './estate-capacity.service';
import type { AppConfig } from '../../core/config/configuration';

const MIB = 1024 * 1024;

function instance(overrides: Partial<InstanceUsage>): InstanceUsage {
  return {
    unit: 'odoo-x.service',
    name: 'x',
    counted: true,
    memoryCurrentBytes: 100 * MIB,
    memoryMaxBytes: 900 * MIB,
    memoryHighBytes: 700 * MIB,
    cpuUsageUsec: 0,
    oomKills: 0,
    processes: 4,
    ...overrides,
  };
}

describe('decideBudget (ADR-096 §4)', () => {
  it('admits an instance that fits', () => {
    const decision = decideBudget([instance({})], 900, 2560, 900);
    expect(decision).toMatchObject({ allowed: true, committedMb: 900, requestedMb: 900 });
    expect(decision.message).toBeNull();
  });

  it('refuses one that does not, and says why', () => {
    const decision = decideBudget(
      [instance({ name: 'a' }), instance({ name: 'b' })],
      900,
      2560,
      900,
    );
    expect(decision.allowed).toBe(false);
    expect(decision.committedMb).toBe(1800);
    expect(decision.message).toMatch(/1800 MiB of the 2560 MiB budget/);
  });

  it('counts an uncapped instance at the assumed size, never as free', () => {
    const decision = decideBudget(
      [instance({ memoryMaxBytes: null }), instance({ memoryMaxBytes: null })],
      900,
      2560,
      900,
    );
    expect(decision.committedMb).toBe(1800);
    expect(decision.allowed).toBe(false);
  });

  it('ignores previews and stopped instances', () => {
    const decision = decideBudget(
      [
        instance({ name: 'preview-abc', counted: false }),
        instance({ name: 'stopped', processes: 0 }),
        instance({ name: 'running', memoryMaxBytes: 600 * MIB }),
      ],
      900,
      2560,
      900,
    );
    expect(decision.committedMb).toBe(600);
    expect(decision.allowed).toBe(true);
  });

  it('is off when the budget is 0', () => {
    const many = Array.from({ length: 10 }, (_, i) => instance({ name: `i${i}` }));
    expect(decideBudget(many, 900, 0, 900).allowed).toBe(true);
  });
});

describe('cgroup parsing', () => {
  it('reads max as no limit and a number as bytes', () => {
    expect(parseCgroupLimit('max\n')).toBeNull();
    expect(parseCgroupLimit('')).toBeNull();
    expect(parseCgroupLimit('943718400\n')).toBe(943718400);
  });

  it('reads keyed files', () => {
    expect(parseKeyedFile('usage_usec 123\nuser_usec 100\n')).toEqual({
      usage_usec: 123,
      user_usec: 100,
    });
    expect(parseKeyedFile('low 0\noom_kill 2\n').oom_kill).toBe(2);
  });
});

describe('EstateCapacityService.instances', () => {
  const config = {
    estate: { memoryBudgetMb: 2560, uncappedInstanceMb: 900, dedicatedProfileMb: 900 },
  } as unknown as AppConfig;

  async function unit(root: string, name: string, files: Record<string, string>): Promise<void> {
    await mkdir(join(root, name), { recursive: true });
    for (const [file, content] of Object.entries(files)) {
      await writeFile(join(root, name, file), content);
    }
  }

  it('reads odoo-* units from a cgroup tree and ignores everything else', async () => {
    const root = await mkdtemp(join(tmpdir(), 'estate-'));
    await unit(root, 'odoo-acme.service', {
      'memory.current': '157286400\n',
      'memory.max': '943718400\n',
      'memory.high': '734003200\n',
      'cpu.stat': 'usage_usec 5000000\nuser_usec 4000000\n',
      'memory.events': 'low 0\nhigh 3\nmax 0\noom 1\noom_kill 1\n',
      'cgroup.procs': '101\n102\n103\n',
    });
    await unit(root, 'odoo-legacy.service', {
      'memory.current': '209715200\n',
      'memory.max': 'max\n',
      'cgroup.procs': '201\n',
    });
    await unit(root, 'odoo-preview-0123456789abcdef.service', {
      'memory.current': '1\n',
      'cgroup.procs': '',
    });
    await unit(root, 'cartenz-api.service', { 'memory.current': '1\n' });
    await unit(root, 'odoo-broken.service', {});

    const service = new EstateCapacityService(config);
    const found = await service.instances(root);
    const byName = Object.fromEntries(found.map((item) => [item.name, item]));

    expect(Object.keys(byName).sort()).toEqual(['acme', 'legacy', 'preview-0123456789abcdef']);
    expect(byName.acme).toMatchObject({
      memoryCurrentBytes: 157286400,
      memoryMaxBytes: 943718400,
      cpuUsageUsec: 5000000,
      oomKills: 1,
      processes: 3,
      counted: true,
    });
    expect(byName.legacy.memoryMaxBytes).toBeNull();
    expect(byName['preview-0123456789abcdef'].counted).toBe(false);
    expect(byName['preview-0123456789abcdef'].processes).toBe(0);
  });

  it('returns an empty estate when the tree does not exist', async () => {
    const service = new EstateCapacityService(config);
    await expect(service.instances('/nonexistent/cgroup')).resolves.toEqual([]);
  });
});
