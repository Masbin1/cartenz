import {
  CODEX_OAUTH,
  CODEX_OAUTH_DEFAULT_MODEL,
  CODEX_OAUTH_MODELS,
  buildCodexAuthorizationRequest,
  codexNeedsRefresh,
  exchangeCodexAuthorizationCode,
  readCodexAccount,
  refreshCodexTokens,
} from './codex-oauth';
import { OAuthError, type OAuthTokens } from './oauth-common';

/** A JWT whose payload is `claims`. Unsigned: the module does not verify it. */
const jwt = (claims: Record<string, unknown>): string =>
  `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;

const ID_TOKEN = jwt({
  email: 'person@example.com',
  'https://api.openai.com/auth': { chatgpt_account_id: 'acct-123' },
});

const reply = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const tokenBody = (extra: Record<string, unknown> = {}) => ({
  access_token: 'access-1',
  refresh_token: 'refresh-1',
  id_token: ID_TOKEN,
  expires_in: 3600,
  ...extra,
});

describe('buildCodexAuthorizationRequest', () => {
  it('sends the Codex client identity, PKCE and the fixed localhost return address', () => {
    const request = buildCodexAuthorizationRequest();
    const url = new URL(request.url);

    expect(url.origin + url.pathname).toBe(CODEX_OAUTH.authorizeUrl);
    expect(url.searchParams.get('client_id')).toBe(CODEX_OAUTH.clientId);
    expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:1455/auth/callback');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toBeTruthy();
    expect(url.searchParams.get('state')).toBe(request.state);
    expect(url.searchParams.get('originator')).toBe('codex_cli_rs');
    expect(url.searchParams.get('scope')).toContain('offline_access');
  });

  it('never puts the verifier in the address', () => {
    const request = buildCodexAuthorizationRequest();
    expect(request.url).not.toContain(request.codeVerifier);
  });

  it('issues a different state and verifier each time', () => {
    const a = buildCodexAuthorizationRequest();
    const b = buildCodexAuthorizationRequest();
    expect(a.state).not.toBe(b.state);
    expect(a.codeVerifier).not.toBe(b.codeVerifier);
  });
});

describe('readCodexAccount', () => {
  it('reads the account id and email from the ID token', () => {
    expect(readCodexAccount(ID_TOKEN)).toEqual({
      accountId: 'acct-123',
      email: 'person@example.com',
    });
  });

  it('falls back to a top-level account_id', () => {
    expect(readCodexAccount(jwt({ account_id: 'acct-9' }))).toEqual({ accountId: 'acct-9' });
  });

  it.each([undefined, null, 42, '', 'not-a-jwt', 'a.%%%.c', jwt({})])(
    'returns nothing for %p without throwing',
    (value) => {
      expect(readCodexAccount(value).accountId).toBeUndefined();
    },
  );
});

describe('exchangeCodexAuthorizationCode', () => {
  const params = {
    code: 'the-code',
    state: 'S',
    expectedState: 'S',
    codeVerifier: 'the-verifier',
  };

  it('posts a form body to the token endpoint and returns tokens with the account', async () => {
    const fetchImpl = jest.fn(async () => reply(200, tokenBody()));
    const tokens = await exchangeCodexAuthorizationCode(params, fetchImpl, 1_000);

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(CODEX_OAUTH.tokenUrl);
    expect((init.headers as Record<string, string>)['Content-Type']).toBe(
      'application/x-www-form-urlencoded',
    );
    const form = new URLSearchParams(init.body as string);
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('code')).toBe('the-code');
    expect(form.get('code_verifier')).toBe('the-verifier');
    expect(form.get('redirect_uri')).toBe(CODEX_OAUTH.redirectUri);
    expect(init.redirect).toBe('error');

    expect(tokens).toEqual({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: 1_000 + 3_600_000,
      accountId: 'acct-123',
      email: 'person@example.com',
    });
  });

  it('accepts a code with no state, and refuses a different state', async () => {
    const ok = jest.fn(async () => reply(200, tokenBody()));
    await expect(
      exchangeCodexAuthorizationCode({ ...params, state: null }, ok),
    ).resolves.toBeTruthy();

    const never = jest.fn();
    await expect(
      exchangeCodexAuthorizationCode({ ...params, state: 'OTHER' }, never),
    ).rejects.toThrow('does not match');
    expect(never).not.toHaveBeenCalled();
  });

  it('refuses a response with no ChatGPT account, naming the cause', async () => {
    const fetchImpl = jest.fn(async () =>
      reply(200, tokenBody({ id_token: jwt({ email: 'x@y.z' }) })),
    );
    await expect(exchangeCodexAuthorizationCode(params, fetchImpl)).rejects.toThrow(
      'no ChatGPT account',
    );
  });

  it('does not echo the response body in the error', async () => {
    const fetchImpl = jest.fn(async () => reply(400, { error: 'leaks the-verifier' }));
    const failure = await exchangeCodexAuthorizationCode(params, fetchImpl).catch((e) => e);

    expect(failure).toBeInstanceOf(OAuthError);
    expect(failure.message).toContain('HTTP 400');
    expect(failure.message).not.toContain('leaks');
    expect(failure.reauthRequired).toBe(false);
  });

  it('rejects an incomplete token response', async () => {
    const fetchImpl = jest.fn(async () => reply(200, { access_token: 'a' }));
    await expect(exchangeCodexAuthorizationCode(params, fetchImpl)).rejects.toThrow('incomplete');
  });
});

describe('refreshCodexTokens', () => {
  const stored: OAuthTokens = {
    accessToken: 'old-access',
    refreshToken: 'old-refresh',
    expiresAt: 0,
    accountId: 'acct-123',
    email: 'person@example.com',
  };

  it('posts the refresh token as a form and keeps the account when the response omits it', async () => {
    const fetchImpl = jest.fn(async () =>
      reply(200, { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 }),
    );
    const tokens = await refreshCodexTokens(stored, fetchImpl, 5_000);

    const form = new URLSearchParams(
      (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body as string,
    );
    expect(form.get('grant_type')).toBe('refresh_token');
    expect(form.get('refresh_token')).toBe('old-refresh');
    expect(tokens).toMatchObject({
      accessToken: 'new-access',
      refreshToken: 'new-refresh',
      accountId: 'acct-123',
      email: 'person@example.com',
      expiresAt: 5_000 + 3_600_000,
    });
  });

  it('keeps the old refresh token when the response has no new one', async () => {
    const fetchImpl = jest.fn(async () => reply(200, { access_token: 'n', expires_in: 60 }));
    expect((await refreshCodexTokens(stored, fetchImpl)).refreshToken).toBe('old-refresh');
  });

  it.each([400, 401])('treats HTTP %i as a revoked sign-in', async (status) => {
    const fetchImpl = jest.fn(async () => reply(status, {}));
    await expect(refreshCodexTokens(stored, fetchImpl)).rejects.toMatchObject({
      reauthRequired: true,
    });
  });

  it('treats a server error as transient', async () => {
    const fetchImpl = jest.fn(async () => reply(503, {}));
    await expect(refreshCodexTokens(stored, fetchImpl)).rejects.toMatchObject({
      reauthRequired: false,
    });
  });
});

describe('codexNeedsRefresh', () => {
  it('refreshes only inside the short lead window', () => {
    const tokens: OAuthTokens = { accessToken: 'a', refreshToken: 'r', expiresAt: 1_000_000 };
    expect(codexNeedsRefresh(tokens, tokens.expiresAt - CODEX_OAUTH.refreshLeadMs - 1)).toBe(false);
    expect(codexNeedsRefresh(tokens, tokens.expiresAt - CODEX_OAUTH.refreshLeadMs)).toBe(true);
    expect(codexNeedsRefresh(tokens, tokens.expiresAt + 1)).toBe(true);
  });
});

describe('the model catalogue', () => {
  it('lists unique ids and includes the default', () => {
    const ids = CODEX_OAUTH_MODELS.map((model) => model.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain(CODEX_OAUTH_DEFAULT_MODEL);
  });

  it('lists no extended-context, review or image variants', () => {
    for (const { id } of CODEX_OAUTH_MODELS) {
      expect(id).not.toMatch(/\[1m\]|-review|image|transcribe/);
    }
  });
});
