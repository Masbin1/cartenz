import { OAuthError, isDue, type OAuthTokens } from './oauth-common';

/**
 * Where a connection's tokens live, and how to serialise work on them.
 *
 * An interface so the refresh logic below can be tested without a database. The
 * production implementation is in `claude-oauth.service.ts`.
 */
export interface TokenVault {
  /** The stored tokens. Throws if the connection no longer exists. */
  read(rowId: string): Promise<OAuthTokens>;

  /**
   * Runs `work` while holding an exclusive lock on this connection that is shared
   * by every process, and gives it a reader and a writer that act inside that
   * lock.
   *
   * Cross-process on purpose: the worker and the portal both call models, and a
   * refresh token can rotate, so two processes refreshing at once would present
   * a token the other has just retired. 9router's equivalent is a per-process
   * map, which does not cover that case.
   */
  withLock<T>(
    rowId: string,
    work: (io: {
      read: () => Promise<OAuthTokens>;
      write: (tokens: OAuthTokens) => Promise<void>;
    }) => Promise<T>,
  ): Promise<T>;
}

/**
 * Exchanges the stored tokens for new ones. It receives the whole record, not just
 * the refresh token, so a provider can carry fields a refresh response omits (the
 * account identifier, for one) across to the new record.
 */
type Refresher = (stored: OAuthTokens) => Promise<OAuthTokens>;

export interface TokenSourceOptions {
  readonly refresh: Refresher;
  /** Refresh this long before expiry. Providers differ: hours for one, minutes for another. */
  readonly leadMs: number;
  /** Named in the message shown when a person must sign in again, e.g. "Claude". */
  readonly providerName: string;
  readonly now?: () => number;
}

/**
 * Hands out a current access token for a connection, refreshing it when it is
 * close to expiry.
 *
 * Three layers keep the number of refreshes to the minimum:
 *  1. A per-process cache, so most calls touch neither the database nor the
 *     network.
 *  2. A single in-flight refresh per connection within a process, so a burst of
 *     parallel model calls produces one refresh rather than one each.
 *  3. The cross-process lock, inside which the stored tokens are read again, so
 *     a refresh another process has just completed is used rather than repeated.
 */
export class OAuthTokenSource {
  private readonly cache = new Map<string, OAuthTokens>();
  private readonly inflight = new Map<string, Promise<OAuthTokens>>();

  private readonly refresh: Refresher;
  private readonly leadMs: number;
  private readonly providerName: string;
  private readonly now: () => number;

  constructor(
    private readonly vault: TokenVault,
    options: TokenSourceOptions,
  ) {
    this.refresh = options.refresh;
    this.leadMs = options.leadMs;
    this.providerName = options.providerName;
    this.now = options.now ?? Date.now;
  }

  private due(tokens: OAuthTokens): boolean {
    return isDue(tokens, this.leadMs, this.now());
  }

  async accessToken(rowId: string): Promise<string> {
    return (await this.current(rowId)).accessToken;
  }

  /**
   * The current token record, refreshed if it is close to expiry. For a provider
   * whose requests carry more than the bearer token (Codex sends the account id).
   */
  async current(rowId: string): Promise<OAuthTokens> {
    let tokens = this.cache.get(rowId);
    if (!tokens) {
      tokens = await this.vault.read(rowId);
      this.cache.set(rowId, tokens);
    }
    if (!this.due(tokens)) return tokens;

    const pending = this.inflight.get(rowId);
    if (pending) return pending;

    const started = this.renew(rowId).finally(() => this.inflight.delete(rowId));
    this.inflight.set(rowId, started);
    return started;
  }

  /** Forget what is cached, so the next call reads the store. Used when a row changes. */
  invalidate(rowId: string): void {
    this.cache.delete(rowId);
  }

  private renew(rowId: string): Promise<OAuthTokens> {
    return this.vault.withLock(rowId, async (io) => {
      const stored = await io.read();

      // Another process refreshed while this one waited for the lock.
      if (!this.due(stored)) {
        this.cache.set(rowId, stored);
        return stored;
      }

      try {
        const renewed = await this.refresh(stored);
        await io.write(renewed);
        this.cache.set(rowId, renewed);
        return renewed;
      } catch (error) {
        if (error instanceof OAuthError && error.reauthRequired) {
          this.cache.delete(rowId);
          throw new OAuthError(
            `The ${this.providerName} sign-in has expired or was revoked. Connect the account again in AI providers.`,
            true,
          );
        }
        // A transient failure. If the token has not actually expired yet, keep
        // using it rather than failing a call that would have worked.
        if (stored.expiresAt > this.now()) return stored;
        throw error;
      }
    });
  }
}
