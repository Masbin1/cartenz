import { createHash } from 'crypto';
import {
  CLAUDE_OAUTH,
  CLAUDE_OAUTH_DEFAULT_MODEL,
  CLAUDE_OAUTH_MODELS,
  OAuthError,
  buildAuthorizationRequest,
  createPkce,
  exchangeAuthorizationCode,
  needsRefresh,
  parseAuthorizationInput,
  refreshClaudeTokens,
} from './claude-oauth';

type Call = { url: string; init: RequestInit };

/** A stand-in for fetch that records what was sent and answers with a fixed reply. */
function stubFetch(status: number, body: unknown) {
  const calls: Call[] = [];
  const fn = async (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  return { fn, calls };
}

const sentBody = (call: Call): Record<string, string> => JSON.parse(String(call.init.body));

describe('createPkce', () => {
  it('derives the challenge from the verifier with S256', () => {
    const { codeVerifier, codeChallenge } = createPkce();
    const expected = createHash('sha256').update(codeVerifier).digest('base64url');
    expect(codeChallenge).toBe(expected);
  });

  it('uses a verifier long enough for PKCE and a fresh value each time', () => {
    const first = createPkce();
    const second = createPkce();
    expect(first.codeVerifier.length).toBeGreaterThanOrEqual(43);
    expect(first.codeVerifier).not.toBe(second.codeVerifier);
    expect(first.state).not.toBe(second.state);
  });
});

describe('buildAuthorizationRequest', () => {
  it('builds an authorisation URL carrying PKCE, the scopes and the state', () => {
    const request = buildAuthorizationRequest();
    const url = new URL(request.url);

    expect(`${url.origin}${url.pathname}`).toBe(CLAUDE_OAUTH.authorizeUrl);
    expect(url.searchParams.get('client_id')).toBe(CLAUDE_OAUTH.clientId);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('state')).toBe(request.state);
    expect(url.searchParams.get('scope')).toBe(CLAUDE_OAUTH.scopes.join(' '));
    expect(url.searchParams.get('redirect_uri')).toBe(CLAUDE_OAUTH.manualRedirectUri);
  });

  it('does not put the verifier in the URL', () => {
    const request = buildAuthorizationRequest();
    expect(request.url).not.toContain(request.codeVerifier);
  });
});

describe('parseAuthorizationInput', () => {
  it('reads the code#state form the page displays', () => {
    expect(parseAuthorizationInput('  abc123#st4te  ')).toEqual({ code: 'abc123', state: 'st4te' });
  });

  it('accepts a code with no state', () => {
    expect(parseAuthorizationInput('abc123')).toEqual({ code: 'abc123', state: null });
  });

  it('reads a pasted callback URL', () => {
    const parsed = parseAuthorizationInput('http://localhost:54545/callback?code=abc&state=xyz');
    expect(parsed).toEqual({ code: 'abc', state: 'xyz' });
  });

  it('refuses empty input and a URL with no code', () => {
    expect(() => parseAuthorizationInput('   ')).toThrow(OAuthError);
    expect(() => parseAuthorizationInput('http://localhost/callback?state=x')).toThrow(OAuthError);
  });
});

describe('exchangeAuthorizationCode', () => {
  const now = 1_000_000;
  const reply = {
    access_token: 'access-1',
    refresh_token: 'refresh-1',
    expires_in: 3600,
    scope: 'user:inference',
  };

  it('posts the code and verifier as JSON and returns absolute expiry', async () => {
    const { fn, calls } = stubFetch(200, reply);
    const tokens = await exchangeAuthorizationCode(
      { code: 'c0de', state: 'S', expectedState: 'S', codeVerifier: 'verifier' },
      fn,
      now,
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(CLAUDE_OAUTH.tokenUrl);
    expect(calls[0].init.redirect).toBe('error');
    expect(sentBody(calls[0])).toMatchObject({
      grant_type: 'authorization_code',
      client_id: CLAUDE_OAUTH.clientId,
      code: 'c0de',
      code_verifier: 'verifier',
    });
    expect(tokens).toEqual({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: now + 3600 * 1000,
      scope: 'user:inference',
    });
  });

  it('refuses a state that belongs to another sign-in, without calling the service', async () => {
    const { fn, calls } = stubFetch(200, reply);
    await expect(
      exchangeAuthorizationCode(
        { code: 'c0de', state: 'OTHER', expectedState: 'S', codeVerifier: 'v' },
        fn,
        now,
      ),
    ).rejects.toThrow(/does not match/);
    expect(calls).toHaveLength(0);
  });

  it('reports a refusal without echoing the response body', async () => {
    const { fn } = stubFetch(400, { error: 'invalid_grant', echoed: 'c0de' });
    const failed = exchangeAuthorizationCode(
      { code: 'c0de', state: null, expectedState: 'S', codeVerifier: 'v' },
      fn,
      now,
    );
    await expect(failed).rejects.toThrow(/HTTP 400/);
    await expect(failed).rejects.not.toThrow(/c0de/);
  });

  it('rejects an incomplete token response', async () => {
    const { fn } = stubFetch(200, { access_token: 'a' });
    await expect(
      exchangeAuthorizationCode(
        { code: 'c', state: null, expectedState: 'S', codeVerifier: 'v' },
        fn,
        now,
      ),
    ).rejects.toThrow(/incomplete/);
  });
});

describe('refreshClaudeTokens', () => {
  const now = 2_000_000;

  it('keeps the old refresh token when the service does not rotate it', async () => {
    const { fn, calls } = stubFetch(200, { access_token: 'new', expires_in: 7200 });
    const tokens = await refreshClaudeTokens('old-refresh', fn, now);

    expect(sentBody(calls[0])).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'old-refresh',
      client_id: CLAUDE_OAUTH.clientId,
    });
    expect(tokens.accessToken).toBe('new');
    expect(tokens.refreshToken).toBe('old-refresh');
    expect(tokens.expiresAt).toBe(now + 7200 * 1000);
  });

  it('takes a rotated refresh token when one is returned', async () => {
    const { fn } = stubFetch(200, {
      access_token: 'new',
      refresh_token: 'rotated',
      expires_in: 60,
    });
    expect((await refreshClaudeTokens('old', fn, now)).refreshToken).toBe('rotated');
  });

  it('asks for a new sign-in when the refresh token is rejected', async () => {
    for (const status of [400, 401]) {
      const { fn } = stubFetch(status, { error: 'invalid_grant' });
      await expect(refreshClaudeTokens('dead', fn, now)).rejects.toMatchObject({
        reauthRequired: true,
      });
    }
  });

  it('treats a server error as transient, not as a lost sign-in', async () => {
    const { fn } = stubFetch(503, {});
    await expect(refreshClaudeTokens('ok', fn, now)).rejects.toMatchObject({
      reauthRequired: false,
    });
  });
});

describe('needsRefresh', () => {
  const tokens = { accessToken: 'a', refreshToken: 'r', expiresAt: 10_000_000 };

  it('is false well before expiry and true inside the lead window', () => {
    expect(needsRefresh(tokens, tokens.expiresAt - CLAUDE_OAUTH.refreshLeadMs - 1)).toBe(false);
    expect(needsRefresh(tokens, tokens.expiresAt - CLAUDE_OAUTH.refreshLeadMs)).toBe(true);
    expect(needsRefresh(tokens, tokens.expiresAt + 1)).toBe(true);
  });
});

describe('the Claude model catalogue', () => {
  it('offers the default, so a connection made without a choice has a real model', () => {
    expect(CLAUDE_OAUTH_MODELS.map((model) => model.id)).toContain(CLAUDE_OAUTH_DEFAULT_MODEL);
  });

  it('has unique, non-empty ids, and never the name the service refused', () => {
    const ids = CLAUDE_OAUTH_MODELS.map((model) => model.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id.trim()).not.toBe('');
    expect(ids).not.toContain('claude-sonnet-4-5');
  });
});
