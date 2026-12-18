import { OAuthError, type OAuthTokens } from './oauth-common';
import { OAuthTokenSource, type TokenVault } from './oauth-token-source';

const HOUR = 60 * 60 * 1000;
const NOW = 10 * HOUR;

const fresh = (n: number): OAuthTokens => ({
  accessToken: `access-${n}`,
  refreshToken: `refresh-${n}`,
  expiresAt: NOW + 24 * HOUR,
});
/** Inside the 4-hour refresh window but not yet expired. */
const stale = (n: number): OAuthTokens => ({
  accessToken: `access-${n}`,
  refreshToken: `refresh-${n}`,
  expiresAt: NOW + 1 * HOUR,
});
const expired = (n: number): OAuthTokens => ({
  accessToken: `access-${n}`,
  refreshToken: `refresh-${n}`,
  expiresAt: NOW - 1,
});

/** An in-memory vault with a real mutex, so lock ordering is actually exercised. */
class MemoryVault implements TokenVault {
  reads = 0;
  writes = 0;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(public stored: OAuthTokens) {}

  async read(): Promise<OAuthTokens> {
    this.reads += 1;
    return this.stored;
  }

  withLock<T>(
    _rowId: string,
    work: (io: {
      read: () => Promise<OAuthTokens>;
      write: (tokens: OAuthTokens) => Promise<void>;
    }) => Promise<T>,
  ): Promise<T> {
    const run = this.tail.then(() =>
      work({
        read: async () => this.stored,
        write: async (tokens) => {
          this.writes += 1;
          this.stored = tokens;
        },
      }),
    );
    this.tail = run.catch(() => undefined);
    return run;
  }
}

const source = (
  vault: TokenVault,
  refresh = jest.fn(async (_stored: OAuthTokens) => fresh(2)),
  leadMs = 4 * HOUR,
) => ({
  tokens: new OAuthTokenSource(vault, { refresh, leadMs, providerName: 'Test', now: () => NOW }),
  refresh,
});

describe('OAuthTokenSource', () => {
  it('returns a current token without refreshing, and reads the store once', async () => {
    const vault = new MemoryVault(fresh(1));
    const { tokens, refresh } = source(vault);

    expect(await tokens.accessToken('r')).toBe('access-1');
    expect(await tokens.accessToken('r')).toBe('access-1');
    expect(refresh).not.toHaveBeenCalled();
    expect(vault.reads).toBe(1);
  });

  it('refreshes inside the lead window and stores the new tokens', async () => {
    const vault = new MemoryVault(stale(1));
    const { tokens, refresh } = source(vault);

    expect(await tokens.accessToken('r')).toBe('access-2');
    expect(refresh).toHaveBeenCalledWith(expect.objectContaining({ refreshToken: 'refresh-1' }));
    expect(vault.stored.accessToken).toBe('access-2');
    expect(vault.writes).toBe(1);
  });

  it('turns a burst of parallel calls into one refresh', async () => {
    const vault = new MemoryVault(stale(1));
    const { tokens, refresh } = source(vault);

    const answers = await Promise.all(
      Array.from({ length: 10 }, () => tokens.accessToken('r')),
    );

    expect(new Set(answers)).toEqual(new Set(['access-2']));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('uses a refresh another process finished while waiting for the lock', async () => {
    const vault = new MemoryVault(stale(1));
    const { tokens, refresh } = source(vault);

    // The first call caches the stale tokens, then another process refreshes.
    const first = tokens.accessToken('r');
    vault.stored = fresh(9);
    expect(await first).toBe('access-9');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('two separate sources (two processes) refresh once between them', async () => {
    const vault = new MemoryVault(stale(1));
    const a = source(vault);
    const b = source(vault);

    const [x, y] = await Promise.all([a.tokens.accessToken('r'), b.tokens.accessToken('r')]);

    expect(x).toBe('access-2');
    expect(y).toBe('access-2');
    expect(a.refresh.mock.calls.length + b.refresh.mock.calls.length).toBe(1);
  });

  it('asks for a new sign-in when the refresh token was rejected', async () => {
    const vault = new MemoryVault(expired(1));
    const refresh = jest.fn(async (_stored: OAuthTokens): Promise<OAuthTokens> => {
      throw new OAuthError('refused', true);
    });
    const { tokens } = source(vault, refresh);

    await expect(tokens.accessToken('r')).rejects.toMatchObject({
      reauthRequired: true,
      message: expect.stringContaining('Connect the account again'),
    });
  });

  it('keeps using a still-valid token when a refresh fails for a transient reason', async () => {
    const vault = new MemoryVault(stale(1));
    const refresh = jest.fn(async (_stored: OAuthTokens): Promise<OAuthTokens> => {
      throw new OAuthError('HTTP 503', false);
    });
    const { tokens } = source(vault, refresh);

    expect(await tokens.accessToken('r')).toBe('access-1');
  });

  it('fails when a transient error meets an already expired token', async () => {
    const vault = new MemoryVault(expired(1));
    const refresh = jest.fn(async (_stored: OAuthTokens): Promise<OAuthTokens> => {
      throw new OAuthError('HTTP 503', false);
    });
    const { tokens } = source(vault, refresh);

    await expect(tokens.accessToken('r')).rejects.toThrow('HTTP 503');
  });

  it('re-reads the store after invalidate', async () => {
    const vault = new MemoryVault(fresh(1));
    const { tokens } = source(vault);

    await tokens.accessToken('r');
    vault.stored = fresh(5);
    tokens.invalidate('r');

    expect(await tokens.accessToken('r')).toBe('access-5');
  });

  it('uses the lead time it was given: a token 1 hour from expiry is fine with a 10-minute lead', async () => {
    const vault = new MemoryVault(stale(1));
    const { tokens, refresh } = source(vault, undefined, 10 * 60 * 1000);

    expect(await tokens.accessToken('r')).toBe('access-1');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('refreshes when inside a short lead and carries the stored fields to the refresher', async () => {
    const withAccount = { ...stale(1), accountId: 'acct-1' };
    const vault = new MemoryVault({ ...withAccount, expiresAt: NOW + 5 * 60 * 1000 });
    const { tokens, refresh } = source(vault, undefined, 10 * 60 * 1000);

    await tokens.accessToken('r');
    expect(refresh).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'acct-1' }));
  });

  it('names the provider in the sign-in-again message', async () => {
    const vault = new MemoryVault(expired(1));
    const refresh = jest.fn(async (_stored: OAuthTokens): Promise<OAuthTokens> => {
      throw new OAuthError('refused', true);
    });
    const { tokens } = source(vault, refresh);

    await expect(tokens.accessToken('r')).rejects.toThrow('The Test sign-in has expired');
  });
});
