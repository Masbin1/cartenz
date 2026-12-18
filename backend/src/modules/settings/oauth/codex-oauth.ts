import {
  OAuthError,
  createPkce,
  isDue,
  type AuthorizationRequest,
  type FetchLike,
  type OAuthTokens,
} from './oauth-common';

/**
 * OAuth sign-in for a ChatGPT subscription through the Codex route, following the
 * flow 9router implements (open-sse/providers/registry/codex.js and
 * src/lib/oauth/providers/codex.js, MIT licence, Copyright (c) 2024-2026 decolua
 * and contributors).
 *
 * IMPORTANT - what this does and does not do. OpenAI offers no OAuth client for
 * third-party applications to use a ChatGPT subscription. This flow signs in with
 * the client identifier of OpenAI's own Codex CLI, so the sign-in and every
 * request made with the token present as that CLI. That is a provider-terms risk
 * (an account may be restricted), accepted in writing by the product owner. It
 * sits beside the Claude equivalent in this `oauth/` folder so it is visible and
 * can be switched off in one place.
 *
 * Pure, as `claude-oauth.ts` is: it builds the authorisation URL and talks to the
 * token endpoint, and holds no state, so it is tested with a stubbed `fetch`.
 */

export const CODEX_OAUTH = {
  clientId: 'app_EMoamEEZ73f0CkXaXp7hrann',
  authorizeUrl: 'https://auth.openai.com/oauth/authorize',
  tokenUrl: 'https://auth.openai.com/oauth/token',
  /**
   * The address the Codex client identifier is registered to return to. It is
   * fixed: OpenAI refuses any other. A portal on a server cannot receive it, so
   * the browser ends on a page that fails to load, and the person pastes that
   * page's address back. The address bar still carries the code.
   */
  redirectUri: 'http://localhost:1455/auth/callback',
  scope: 'openid profile email offline_access',
  /**
   * Access tokens last about an hour. 9router found that refreshing far ahead of
   * expiry rotated the refresh token on every call, and that presenting a rotated
   * token again revokes the whole OpenAI session (the account is signed out
   * everywhere). So refresh only when close to expiry.
   */
  refreshLeadMs: 10 * 60 * 1000,
} as const;

/**
 * The models a ChatGPT subscription serves through Codex, from 9router's "codex"
 * provider. Only models that use the ordinary Responses transport are listed:
 * 9router marks a further group `responsesLite`, which needs a different request
 * shape, and the image and transcription entries are not chat models. A person can
 * still enter another name.
 *
 * Goes stale as models are released; refresh it from 9router when a name is
 * refused.
 */
export const CODEX_OAUTH_MODELS = [
  { id: 'gpt-6.2-astra', name: 'GPT 6.2 Astra' },
  { id: 'gpt-6-astra', name: 'GPT 6.0 Astra' },
  { id: 'gpt-5.6-sol', name: 'GPT 5.6 Sol' },
  { id: 'gpt-5.6-terra', name: 'GPT 5.6 Terra' },
  { id: 'gpt-5.6-luna', name: 'GPT 5.6 Luna' },
  { id: 'gpt-daybreak-blue-latest', name: 'GPT Daybreak Blue' },
  { id: 'gpt-reserve', name: 'GPT Reserve' },
] as const;

/** Used when none is chosen. */
export const CODEX_OAUTH_DEFAULT_MODEL = 'gpt-5.6-terra';

export function buildCodexAuthorizationRequest(
  redirectUri: string = CODEX_OAUTH.redirectUri,
): AuthorizationRequest {
  const { codeVerifier, codeChallenge, state } = createPkce();
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: CODEX_OAUTH.clientId,
    redirect_uri: redirectUri,
    scope: CODEX_OAUTH.scope,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    // These three are what the Codex CLI sends; the authorisation server shapes
    // the sign-in page and the token it issues from them.
    id_token_add_organizations: 'true',
    codex_cli_simplified_flow: 'true',
    originator: 'codex_cli_rs',
    state,
  });
  return { url: `${CODEX_OAUTH.authorizeUrl}?${params.toString()}`, state, codeVerifier };
}

/** The part of an OpenAI ID token this module reads. Not a verification. */
export interface CodexAccountInfo {
  readonly accountId?: string;
  readonly email?: string;
}

/**
 * Reads the account identifier and email from the ID token.
 *
 * The token is not verified, and does not need to be: it came from OpenAI's token
 * endpoint over TLS in answer to this server's own request, and these two values
 * only choose a header and a label. Nothing is authorised from them.
 */
export function readCodexAccount(idToken: unknown): CodexAccountInfo {
  if (typeof idToken !== 'string') return {};
  const part = idToken.split('.')[1];
  if (!part) return {};
  try {
    const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    const auth = (payload['https://api.openai.com/auth'] ?? {}) as Record<string, unknown>;
    const accountId = auth.chatgpt_account_id ?? payload.account_id;
    return {
      ...(typeof accountId === 'string' && accountId ? { accountId } : {}),
      ...(typeof payload.email === 'string' && payload.email ? { email: payload.email } : {}),
    };
  } catch {
    return {};
  }
}

async function postForm(
  body: Record<string, string>,
  fetchImpl: FetchLike,
): Promise<Response> {
  return fetchImpl(CODEX_OAUTH.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(body).toString(),
    // A redirect would send the body, which carries a secret, to another host.
    redirect: 'error',
    // A refresh runs while a database lock is held, so it must not wait forever.
    signal: AbortSignal.timeout(15_000),
  });
}

function toTokens(payload: unknown, previous?: OAuthTokens, now: number = Date.now()): OAuthTokens {
  const data = (payload ?? {}) as Record<string, unknown>;
  const accessToken = typeof data.access_token === 'string' ? data.access_token : '';
  const refreshToken =
    typeof data.refresh_token === 'string' && data.refresh_token
      ? data.refresh_token
      : (previous?.refreshToken ?? '');
  const expiresIn = typeof data.expires_in === 'number' ? data.expires_in : 0;

  if (!accessToken || !refreshToken || expiresIn <= 0) {
    throw new OAuthError('The sign-in service returned an incomplete token response.', false);
  }

  // A refresh response may omit the ID token; the account does not change, so the
  // stored identifier carries over.
  const account = readCodexAccount(data.id_token);
  const accountId = account.accountId ?? previous?.accountId;
  const email = account.email ?? previous?.email;

  return {
    accessToken,
    refreshToken,
    expiresAt: now + expiresIn * 1000,
    ...(accountId ? { accountId } : {}),
    ...(email ? { email } : {}),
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

export async function exchangeCodexAuthorizationCode(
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
  if (params.state !== null && params.state !== params.expectedState) {
    throw new OAuthError('The sign-in does not match this request. Start again.', false);
  }

  const response = await postForm(
    {
      grant_type: 'authorization_code',
      client_id: CODEX_OAUTH.clientId,
      code: params.code,
      redirect_uri: params.redirectUri ?? CODEX_OAUTH.redirectUri,
      code_verifier: params.codeVerifier,
    },
    fetchImpl,
  );

  if (!response.ok) throw new OAuthError(failure('The code exchange', response.status), false);
  const tokens = toTokens(await response.json(), undefined, now);
  if (!tokens.accountId) {
    // Without it every request would be refused, so say so now rather than on the
    // first task.
    throw new OAuthError(
      'The sign-in succeeded but returned no ChatGPT account. Make sure the account has a ChatGPT plan.',
      false,
    );
  }
  return tokens;
}

export async function refreshCodexTokens(
  stored: OAuthTokens,
  fetchImpl: FetchLike = fetch,
  now: number = Date.now(),
): Promise<OAuthTokens> {
  const response = await postForm(
    {
      grant_type: 'refresh_token',
      refresh_token: stored.refreshToken,
      client_id: CODEX_OAUTH.clientId,
      scope: CODEX_OAUTH.scope,
    },
    fetchImpl,
  );

  if (!response.ok) {
    // 400 and 401 mean the refresh token itself was rejected (including one that
    // was already used): signing in again is the only remedy. Anything else is
    // treated as transient and retried later.
    const dead = response.status === 400 || response.status === 401;
    throw new OAuthError(failure('The token refresh', response.status), dead);
  }
  return toTokens(await response.json(), stored, now);
}

export function codexNeedsRefresh(tokens: OAuthTokens, now: number = Date.now()): boolean {
  return isDue(tokens, CODEX_OAUTH.refreshLeadMs, now);
}
