import { ComboModelProvider, type ComboMember, type ComboRedis } from './combo-model-provider';
import { ModelProviderError, type ModelProvider, type ModelResult } from './model-provider.interface';
import { AiBoundaryRefusalError } from '../../core/ai-boundary/boundary-types';

const OK: ModelResult<{ status: string }> = {
  value: { status: 'OK' },
  usage: { inputTokens: 1, outputTokens: 1, durationMs: 10 },
  boundaryFindings: [],
  redactionCount: 0,
  steps: 1,
};

function makeProvider(label: string, fails?: Error): ModelProvider {
  return {
    id: `provider-${label}`,
    model: `model-${label}`,
    callsExternalService: true,
    generateStructured: fails ? () => Promise.reject(fails) : () => Promise.resolve(OK as never),
    runToolLoop: fails ? () => Promise.reject(fails) : () => Promise.resolve(OK as never),
  };
}

function member(label: string, fails?: Error): ComboMember {
  return { label, provider: makeProvider(label, fails) };
}

function retryableError(label: string): ModelProviderError {
  return new ModelProviderError(label, `${label} is overloaded`, true);
}

function fatalError(label: string): ModelProviderError {
  return new ModelProviderError(label, `${label} bad request`, false, 400);
}

interface FakeRedis extends ComboRedis {
  eval(script: string, numkeys: number, ...args: string[]): Promise<number>;
  getLoads(): Record<string, number>;
  getCounter(): number;
}

function makeRedis(initial = 0): FakeRedis {
  let counter = initial;
  const loads: Record<string, number> = {};
  return {
    async incr(key: string): Promise<number> {
      if (key.includes(':load:')) { loads[key] = (loads[key] ?? 0) + 1; return loads[key]; }
      return ++counter;
    },
    async decr(key: string): Promise<number> {
      loads[key] = (loads[key] ?? 1) - 1; return loads[key];
    },
    async set(key: string, value: number): Promise<void> {
      if (key.includes(':load:')) loads[key] = value; else counter = value;
    },
    async mget(...keys: string[]): Promise<(string | null)[]> {
      return keys.map((k) => (loads[k] !== undefined ? String(loads[k]) : null));
    },
    async eval(script: string, _numkeys: number, key: string, nStr?: string): Promise<number> {
      if (nStr !== undefined) {
        // Round-robin: INCR then (v-1) % n
        counter++;
        const n = parseInt(nStr, 10);
        return (counter - 1) % n;
      } else {
        // Least-load decrement: DECR with floor 0
        loads[key] = Math.max(0, (loads[key] ?? 1) - 1);
        return loads[key];
      }
      void script;
    },
    getLoads: () => loads,
    getCounter: () => counter,
  };
}

describe('ComboModelProvider', () => {
  describe('constructor', () => {
    it('throws when members is empty', () => {
      expect(
        () => new ComboModelProvider('id', 'name', 'failover', [], null),
      ).toThrow('no members');
    });

    it('throws when round_robin needs redis but none given', () => {
      expect(
        () => new ComboModelProvider('id', 'name', 'round_robin', [member('a')], null),
      ).toThrow('requires Redis');
    });

    it('throws when least_load needs redis but none given', () => {
      expect(
        () => new ComboModelProvider('id', 'name', 'least_load', [member('a')], null),
      ).toThrow('requires Redis');
    });
  });

  describe('failover strategy', () => {
    it('calls the first member and returns its result', async () => {
      const combo = new ComboModelProvider('id', 'C', 'failover', [member('a'), member('b')], null);
      const result = await combo.generateStructured({} as never);
      expect(result.value).toEqual({ status: 'OK' });
    });

    it('falls over to second member when first is retryable', async () => {
      const spy = jest.fn().mockResolvedValue(OK);
      const second: ComboMember = { label: 'b', provider: { ...makeProvider('b'), generateStructured: spy, runToolLoop: spy } };
      const combo = new ComboModelProvider('id', 'C', 'failover', [member('a', retryableError('a')), second], null);
      await combo.generateStructured({} as never);
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('does not fall over on a non-retryable 400 error', async () => {
      const combo = new ComboModelProvider('id', 'C', 'failover', [member('a', fatalError('a')), member('b')], null);
      await expect(combo.generateStructured({} as never)).rejects.toThrow('bad request');
    });

    it('rethrows AI boundary refusal without trying next', async () => {
      const refusal = new AiBoundaryRefusalError('test', 'test', []);
      const spy = jest.fn().mockResolvedValue(OK);
      const second: ComboMember = { label: 'b', provider: { ...makeProvider('b'), generateStructured: spy, runToolLoop: spy } };
      const combo = new ComboModelProvider('id', 'C', 'failover', [member('a', refusal), second], null);
      await expect(combo.generateStructured({} as never)).rejects.toBeInstanceOf(AiBoundaryRefusalError);
      expect(spy).not.toHaveBeenCalled();
    });

    it('reports combo name and all failures when exhausted', async () => {
      const combo = new ComboModelProvider('id', 'MyCombo', 'failover', [
        member('a', retryableError('a')),
        member('b', retryableError('b')),
      ], null);
      await expect(combo.generateStructured({} as never)).rejects.toThrow('MyCombo');
    });
  });

  describe('round_robin strategy', () => {
    it('distributes calls by counter mod length', async () => {
      const calls: string[] = [];
      const makeTracked = (label: string): ComboMember => ({
        label,
        provider: {
          ...makeProvider(label),
          generateStructured: async () => { calls.push(label); return OK as never; },
          runToolLoop: async () => { calls.push(label); return OK as never; },
        },
      });
      const redis = makeRedis(0); // starts at 0, incr gives 1 → idx 1 % 3
      const combo = new ComboModelProvider('id', 'C', 'round_robin',
        [makeTracked('a'), makeTracked('b'), makeTracked('c')], redis);

      await combo.generateStructured({} as never); // slot 0 → a
      await combo.generateStructured({} as never); // slot 1 → b
      await combo.generateStructured({} as never); // slot 2 → c
      expect(calls).toEqual(['a', 'b', 'c']);
    });

    it('falls over to next member on failure', async () => {
      const redis = makeRedis(0);
      const combo = new ComboModelProvider('id', 'C', 'round_robin',
        [member('a', retryableError('a')), member('b')], redis);
      const result = await combo.generateStructured({} as never);
      expect(result.value).toEqual({ status: 'OK' });
    });
  });

  describe('random strategy', () => {
    it('eventually calls different members (probabilistic)', async () => {
      const called = new Set<string>();
      const makeTracked = (label: string): ComboMember => ({
        label,
        provider: {
          ...makeProvider(label),
          generateStructured: async () => { called.add(label); return OK as never; },
          runToolLoop: async () => { called.add(label); return OK as never; },
        },
      });
      const combo = new ComboModelProvider('id', 'C', 'random',
        [makeTracked('a'), makeTracked('b'), makeTracked('c')], null);
      // 30 calls: chance all go to same member = (1/3)^29 ≈ negligible
      for (let i = 0; i < 30; i++) await combo.generateStructured({} as never);
      expect(called.size).toBeGreaterThan(1);
    });
  });

  describe('least_load strategy', () => {
    it('picks the member with the lowest load', async () => {
      const calls: string[] = [];
      const makeTracked = (label: string): ComboMember => ({
        label,
        provider: {
          ...makeProvider(label),
          generateStructured: async () => { calls.push(label); return OK as never; },
          runToolLoop: async () => { calls.push(label); return OK as never; },
        },
      });
      const redis = makeRedis();
      // Pre-seed loads: a=2, b=0, c=1 → b should be chosen
      await redis.incr(`combo:id:load:0`);
      await redis.incr(`combo:id:load:0`);
      await redis.incr(`combo:id:load:2`);

      const combo = new ComboModelProvider('id', 'C', 'least_load',
        [makeTracked('a'), makeTracked('b'), makeTracked('c')], redis);
      await combo.generateStructured({} as never);
      expect(calls[0]).toBe('b');
    });

    it('decrements load counter after call, even on failure', async () => {
      const redis = makeRedis();
      const combo = new ComboModelProvider('id', 'C', 'least_load',
        [member('a', retryableError('a')), member('b')], redis);
      await combo.generateStructured({} as never);
      const loads = redis.getLoads();
      // After the call completes the decrement should leave load at 0
      expect(Object.values(loads).every((v) => (v as number) <= 0)).toBe(true);
    });
  });
});
