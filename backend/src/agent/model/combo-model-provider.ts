import { Logger } from '@nestjs/common';
import { AiBoundaryRefusalError } from '../../core/ai-boundary/boundary-types';

/** Minimal Redis interface the combo provider uses, so stubs can satisfy it in tests. */
export interface ComboRedis {
  incr(key: string): Promise<number>;
  decr(key: string): Promise<number>;
  set(key: string, value: string | number): Promise<unknown>;
  mget(...keys: string[]): Promise<(string | null)[]>;
  eval(script: string, numkeys: number, ...args: (string | number)[]): Promise<unknown>;
}
import type { ComboStrategy } from '../../core/enums';
import {
  ModelProviderError,
  type ModelProvider,
  type ModelResult,
  type StructuredRequest,
  type ToolLoopOutcome,
  type ToolLoopRequest,
} from './model-provider.interface';

/** One member of a combo, carrying what failure reports need to name it. */
export interface ComboMember {
  readonly label: string;
  readonly provider: ModelProvider;
}

/**
 * A named group of providers with a routing strategy (ADR-056).
 *
 * Implements ModelProvider so it plugs into the same chain slot as a single
 * provider row: the resolver builds it, wraps it in GuardedModelProvider, and
 * the agent layer never knows it reached a group rather than one provider.
 *
 * Four strategies:
 *   failover    — ordered; next member only on the previous one's failure
 *   round_robin — evenly distributed in turn, counter stored in Redis
 *   random      — uniformly random each call; no external state
 *   least_load  — member with the fewest in-flight requests (Redis counters)
 *
 * Redis keys are namespaced by combo id so each combo has its own state:
 *   combo:{id}:rr_counter        — integer, incremented atomically per call
 *   combo:{id}:load:{memberIdx}  — integer, incremented on enter / decremented on exit
 */
export class ComboModelProvider implements ModelProvider {
  private readonly logger = new Logger(ComboModelProvider.name);

  constructor(
    /** Stable identifier — the combo row's UUID. Used as the Redis namespace. */
    private readonly comboId: string,
    private readonly name: string,
    private readonly strategy: ComboStrategy,
    private readonly members: readonly ComboMember[],
    /** Null for strategies that need no shared state (failover, random). */
    private readonly redis: ComboRedis | null,
  ) {
    if (members.length === 0) {
      throw new ModelProviderError(
        'combo',
        `Combo "${name}" has no members. Add at least one provider to it.`,
        false,
      );
    }
    if ((strategy === 'round_robin' || strategy === 'least_load') && !redis) {
      throw new ModelProviderError(
        'combo',
        `Combo "${name}" uses ${strategy}, which requires Redis. ` +
          'Make sure Redis is configured for this deployment.',
        false,
      );
    }
  }

  /** The first member's identity, by convention matching FailoverModelProvider. */
  get id(): string {
    return this.members[0].provider.id;
  }

  get model(): string {
    return this.members[0].provider.model;
  }

  get callsExternalService(): boolean {
    return this.members.some((m) => m.provider.callsExternalService);
  }

  async generateStructured<T>(request: StructuredRequest<T>): Promise<ModelResult<T>> {
    return this.route('structured generation', (p) => p.generateStructured(request));
  }

  async runToolLoop(request: ToolLoopRequest): Promise<ModelResult<ToolLoopOutcome>> {
    return this.route('tool loop', (p) => p.runToolLoop(request));
  }

  // ---------------------------------------------------------------------------

  private async route<T>(
    operation: string,
    run: (provider: ModelProvider) => Promise<ModelResult<T>>,
  ): Promise<ModelResult<T>> {
    switch (this.strategy) {
      case 'failover':
        return this.failover(operation, run);
      case 'round_robin':
        return this.roundRobin(operation, run);
      case 'random':
        return this.random(operation, run);
      case 'least_load':
        return this.leastLoad(operation, run);
    }
  }

  /**
   * Ordered failover — identical to FailoverModelProvider but scoped to combo
   * members. The outer chain's failover is still active, so a combo that
   * exhausts all its members can still move on to the next chain entry.
   */
  private async failover<T>(
    operation: string,
    run: (provider: ModelProvider) => Promise<ModelResult<T>>,
  ): Promise<ModelResult<T>> {
    const failures: { member: ComboMember; error: Error }[] = [];

    for (const member of this.members) {
      try {
        const result = await run(member.provider);
        if (failures.length > 0) {
          this.logger.log(
            `Combo "${this.name}" ${operation} succeeded on "${member.label}" ` +
              `after ${failures.length} member(s) failed`,
          );
        }
        return result;
      } catch (error) {
        if (error instanceof AiBoundaryRefusalError) throw error;
        if (!comboMovesOn(error)) throw error;
        failures.push({ member, error: error as Error });
        this.logger.warn(
          `Combo "${this.name}" member "${member.label}" failed ${operation}: ` +
            `${(error as Error).message}. Trying next.`,
        );
      }
    }
    throw this.exhausted(failures);
  }

  /**
   * Round robin — single Lua script: increment, wrap at member count, return slot.
   * One Redis roundtrip instead of two (incr + conditional set).
   */
  private async roundRobin<T>(
    operation: string,
    run: (provider: ModelProvider) => Promise<ModelResult<T>>,
  ): Promise<ModelResult<T>> {
    const key = `combo:${this.comboId}:rr_counter`;
    const n = this.members.length;
    // Lua: INCR then wrap atomically — no overflow risk, single round-trip
    const slot = await this.redis!.eval(
      `local v = redis.call('INCR', KEYS[1]) return (v - 1) % ARGV[1]`,
      1,
      key,
      String(n),
    );
    return this.tryFrom(Number(slot), operation, run);
  }

  /**
   * Random — picks a member uniformly at random, then falls over on failure.
   * No Redis state required.
   */
  private async random<T>(
    operation: string,
    run: (provider: ModelProvider) => Promise<ModelResult<T>>,
  ): Promise<ModelResult<T>> {
    const start = Math.floor(Math.random() * this.members.length);
    return this.tryFrom(start, operation, run);
  }

  /**
   * Least load — picks the member with the fewest in-flight requests, using
   * Redis GET for each member's counter. Falls back to round-robin on a tie.
   * Increments the winner's counter before the call, decrements after.
   */
  private async leastLoad<T>(
    operation: string,
    run: (provider: ModelProvider) => Promise<ModelResult<T>>,
  ): Promise<ModelResult<T>> {
    const keys = this.members.map((_, i) => `combo:${this.comboId}:load:${i}`);
    const values = await this.redis!.mget(...keys);
    const loads = values.map((v) => (v === null ? 0 : parseInt(v, 10)));

    const minLoad = Math.min(...loads);
    // Among ties pick randomly so one member does not absorb all spikes.
    const candidates = loads
      .map((load, i) => ({ i, load }))
      .filter((entry) => entry.load === minLoad)
      .map((entry) => entry.i);
    const start = candidates[Math.floor(Math.random() * candidates.length)];

    const loadKey = keys[start];
    await this.redis!.incr(loadKey);
    try {
      return await this.tryFrom(start, operation, run);
    } finally {
      // Atomic decrement with floor 0 — single Lua roundtrip, no negative drift.
      await (this.redis as unknown as {
        eval(script: string, numkeys: number, ...args: string[]): Promise<number>;
      }).eval(
        `local v = redis.call('DECR', KEYS[1]); if v < 0 then redis.call('SET', KEYS[1], '0') end; return v`,
        1,
        loadKey,
      );
    }
  }

  /**
   * Try members starting at `start`, wrapping around, stopping at the first
   * success. Used by round_robin, random, and least_load.
   */
  private async tryFrom<T>(
    start: number,
    operation: string,
    run: (provider: ModelProvider) => Promise<ModelResult<T>>,
  ): Promise<ModelResult<T>> {
    const n = this.members.length;
    const failures: { member: ComboMember; error: Error }[] = [];

    for (let offset = 0; offset < n; offset++) {
      const member = this.members[(start + offset) % n];
      try {
        const result = await run(member.provider);
        if (failures.length > 0) {
          this.logger.log(
            `Combo "${this.name}" ${operation} succeeded on "${member.label}" ` +
              `after ${failures.length} member(s) failed`,
          );
        }
        return result;
      } catch (error) {
        if (error instanceof AiBoundaryRefusalError) throw error;
        if (!comboMovesOn(error)) throw error;
        failures.push({ member, error: error as Error });
        this.logger.warn(
          `Combo "${this.name}" member "${member.label}" failed ${operation}: ` +
            `${(error as Error).message}. Trying next.`,
        );
      }
    }
    throw this.exhausted(failures);
  }

  private exhausted(failures: { member: ComboMember; error: Error }[]): ModelProviderError {
    const [primary, ...rest] = failures;
    const others = rest
      .map((f) => `${f.member.label}: ${f.error.message}`)
      .join('; ');
    const retryable =
      primary.error instanceof ModelProviderError ? primary.error.retryable : false;
    return new ModelProviderError(
      primary.member.provider.id,
      `Combo "${this.name}": every member failed. ` +
        `${primary.member.label}: ${primary.error.message}` +
        (others ? `. Then: ${others}` : ''),
      retryable,
      undefined,
      false,
      primary.member.provider.model,
    );
  }
}

/**
 * Same move-on logic as FailoverModelProvider.
 *
 * Copied rather than shared because combos and the outer chain have different
 * semantics: a combo's members are intentionally equivalent (same kind of work),
 * while the outer chain's members may differ in what they can do. The same
 * http-status table applies to both, but the coupling is deliberate.
 */
function comboMovesOn(error: unknown): boolean {
  const status = (error as { statusCode?: unknown })?.statusCode;
  if (typeof status === 'number') {
    if (status === 400) return false;
    if (status === 401 || status === 402 || status === 403 || status === 404) return true;
    if (status === 429 || status >= 500) return true;
  }
  const name = error instanceof Error ? error.name : '';
  if (name === 'TimeoutError') return true;
  if (error instanceof ModelProviderError && error.retryable) return true;
  if (error instanceof ModelProviderError && error.schemaMismatch) return true;
  if (name === 'ZodError' || name === 'NoObjectGeneratedError') return true;
  const message = error instanceof Error ? error.message : String(error);
  return /rate.?limit|overloaded|unavailable|ECONNREFUSED|ECONNRESET|ETIMEDOUT/i.test(message);
}
