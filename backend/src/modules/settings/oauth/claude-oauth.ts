import {
  OAuthError,
  createPkce,
  isDue,
  parseAuthorizationInput,
  type AuthorizationRequest,
  type FetchLike,
  type OAuthTokens,
} from './oauth-common';

export { OAuthError, createPkce, parseAuthorizationInput };
export type { AuthorizationRequest, OAuthTokens };

/**
 * OAuth sign-in for a Claude subscription (Claude Pro / Max), following the flow
 * the 9router project implements (open-sse/providers/registry/claude.js and
 * src/lib/oauth/services/claude.js, MIT licence, Copyright (c) 2024-2026 decolua
 * and contributors).
 *
 * IMPORTANT - what this does and does not do. Anthropic offers no OAuth client
 * for third-party applications to use a subscription. This flow signs in with the
 * client identifier of Anthropic's own Claude Code CLI, so the sign-in and every
 * request made with the resulting token present as that CLI. That is a
 * provider-terms risk (an account may be restricted), accepted in writing by the
 * product owner. It is kept together in this `oauth/` folder so that it is visible
 * and can be switched off in one place.
 *
 * This module is pure: it builds the authorisation URL and talks to the token
 * endpoint, and holds no state. Persistence, locking and refresh scheduling live
 * in the connection service, so this file can be tested with a stubbed `fetch`.
 */

export const CLAUDE_OAUTH = {
  clientId: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
  authorizeUrl: 'https://claude.ai/oauth/authorize',
  tokenUrl: 'https://api.anthropic.com/v1/oauth/token',
  /**
   * The page that displays the authorisation code for the person to copy back.
   * A server-hosted portal cannot receive a callback on the person's own
   * localhost, so the code is pasted instead. Not verified against the live
   * authorisation server; confirmed only when a real sign-in is attempted.
   */
  manualRedirectUri: 'https://console.anthropic.com/oauth/code/callback',
  scopes: ['org:create_api_key', 'user:profile', 'user:inference'],
  /** Refresh this long before expiry (9router: refreshLeadMs 14,400,000 = 4 h). */
  refreshLeadMs: 4 * 60 * 60 * 1000,
} as const;

/**
 * The models a Claude subscription serves, as 9router lists them for its "claude"
 * provider (open-sse/providers/registry/claude.js, MIT licence, Copyright (c)
 * 2024-2026 decolua and contributors).
 *
 * A fixed list rather than a query, so a person picks one and never types a name.
 * It goes stale as models are released: the first default taken from elsewhere was
 * refused by the service ("model: claude-sonnet-4-5"), which is the failure this
 * list exists to prevent. Refresh it from 9router when that happens; a person can
 * still enter any other name.
 */
export const CLAUDE_OAUTH_MODELS = [
  { id: 'claude-fable-5-2', name: 'Claude Fable 5.2' },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  { id: 'claude-opus-5', name: 'Claude Opus 5' },
  { id: 'claude-fable-5', name: 'Claude Fable 5' },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
  { id: 'claude-sonnet-5', name: 'Claude Sonnet 5' },
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' },
  { id: 'claude-haiku-4-5-20251001', name: 'Claude 4.5 Haiku' },
] as const;

/** Used when none is chosen. A middle model: capable, and not the most costly. */
export const CLAUDE_OAUTH_DEFAULT_MODEL = 'claude-sonnet-5-5';

export function buildAuthorizationRequest(
  redirectUri: string = CLAUDE_OAUTH.manualRedirectUri,
): AuthorizationRequest {
  const { codeVerifier, codeChallenge, state } = createPkce();
  const params = new URLSearchParams({
    code: 'true',
    client_id: CLAUDE_OAUTH.clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: CLAUDE_OAUTH.scopes.join(' '),
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    state,
  });
  return { url: `${CLAUDE_OAUTH.authorizeUrl}?${params.toString()}`, state, codeVerifier };
}

async function postJson(
  url: string,
  body: Record<string, string>,
  fetchImpl: FetchLike,
): Promise<Response> {
  return fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
    // A redirect would send the body, which carries a secret, to another host.
    redirect: 'error',
    // A refresh runs while a database lock is held, so it must not wait forever.
    signal: AbortSignal.timeout(15_000),
  });
}

function toTokens(payload: unknown, fallbackRefresh?: string, now: number = Date.now()): OAuthTokens {
  const data = (payload ?? {}) as Record<string, unknown>;
  const accessToken = typeof data.access_token === 'string' ? data.access_token : '';
  const refreshToken =
    typeof data.refresh_token === 'string' && data.refresh_token
      ? data.refresh_token
      : (fallbackRefresh ?? '');
  const expiresIn = typeof data.expires_in === 'number' ? data.expires_in : 0;

  if (!accessToken || !refreshToken || expiresIn <= 0) {
    throw new OAuthError('The sign-in service returned an incomplete token response.', false);
  }

  return {
    accessToken,
    refreshToken,
    expiresAt: now + expiresIn * 1000,
    ...(typeof data.scope === 'string' ? { scope: data.scope } : {}),
  };
}

/**
 * Failure text for a person to read. The response body is deliberately not
 * included: a token endpoint can echo request fields, and the request carries the
 * code and verifier.
 */
function failure(action: string, status: number): string {
  return `${action} was refused by the sign-in service (HTTP ${status}).`;
}

export async function exchangeAuthorizationCode(
  params: {
    readonly code: string;
    /** The state parsed from the pasted input, if any. */
    readonly state: string | null;
    /** The state issued with the authorisation request. */
    readonly expectedState: string;
    readonly codeVerifier: string;
    readonly redirectUri?: string;
  },
  fetchImpl: FetchLike = fetch,
  now: number = Date.now(),
): Promise<OAuthTokens> {
  // A pasted code with no state is accepted (the page can show the code alone),
  // but one carrying a different state belongs to some other sign-in.
  if (params.state !== null && params.state !== params.expectedState) {
    throw new OAuthError('The sign-in does not match this request. Start again.', false);
  }

  const response = await postJson(
    CLAUDE_OAUTH.tokenUrl,
    {
      code: params.code,
      state: params.state ?? params.expectedState,
      grant_type: 'authorization_code',
      client_id: CLAUDE_OAUTH.clientId,
      redirect_uri: params.redirectUri ?? CLAUDE_OAUTH.manualRedirectUri,
      code_verifier: params.codeVerifier,
    },
    fetchImpl,
  );

  if (!response.ok) throw new OAuthError(failure('The code exchange', response.status), false);
  return toTokens(await response.json(), undefined, now);
}

export async function refreshClaudeTokens(
  refreshToken: string,
  fetchImpl: FetchLike = fetch,
  now: number = Date.now(),
): Promise<OAuthTokens> {
  const response = await postJson(
    CLAUDE_OAUTH.tokenUrl,
    {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: CLAUDE_OAUTH.clientId,
    },
    fetchImpl,
  );

  if (!response.ok) {
    // 400 and 401 mean the refresh token itself was rejected: signing in again is
    // the only remedy. Anything else is treated as transient and retried later.
    const dead = response.status === 400 || response.status === 401;
    throw new OAuthError(failure('The token refresh', response.status), dead);
  }
  return toTokens(await response.json(), refreshToken, now);
}

/** True when the access token is expired or inside the refresh lead window. */
export function needsRefresh(tokens: OAuthTokens, now: number = Date.now()): boolean {
  return isDue(tokens, CLAUDE_OAUTH.refreshLeadMs, now);
}
