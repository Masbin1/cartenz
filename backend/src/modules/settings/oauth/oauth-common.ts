import { createHash, randomBytes } from 'crypto';

/**
 * Pieces shared by every subscription sign-in (Claude, Codex): the token record,
 * the error that says whether a person must sign in again, PKCE, and reading
 * what a person pastes back. No provider specifics belong here.
 */

/** The tokens held for one connection. Both are secrets and are never logged. */
export interface OAuthTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  /** Absolute time, epoch milliseconds, at which the access token stops working. */
  readonly expiresAt: number;
  readonly scope?: string;
  /**
   * The provider's own identifier for the account, when requests must carry it
   * (Codex sends it as a header). Absent for providers that do not need it.
   */
  readonly accountId?: string;
  /** Shown to a person to tell two connections apart. Never used to authorise. */
  readonly email?: string;
}

export interface AuthorizationRequest {
  /** Send the person here. */
  readonly url: string;
  /** Must be returned with the code; checked to defeat a forged callback. */
  readonly state: string;
  /** Kept server-side until the code comes back. Never sent to the browser. */
  readonly codeVerifier: string;
}

export class OAuthError extends Error {
  constructor(
    message: string,
    /** True when the stored refresh token is no longer usable and the person must sign in again. */
    readonly reauthRequired: boolean,
  ) {
    super(message);
    this.name = 'OAuthError';
  }
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

const base64Url = (bytes: Buffer): string => bytes.toString('base64url');

/** A fresh PKCE verifier, its S256 challenge, and a state value. */
export function createPkce(): { codeVerifier: string; codeChallenge: string; state: string } {
  const codeVerifier = base64Url(randomBytes(32));
  const codeChallenge = base64Url(createHash('sha256').update(codeVerifier).digest());
  const state = base64Url(randomBytes(32));
  return { codeVerifier, codeChallenge, state };
}

/**
 * What the person pastes back. The page shows `code#state`; a callback URL carries
 * `?code=...&state=...`. Both are accepted, because which one a person copies
 * depends on where they stopped.
 */
export function parseAuthorizationInput(input: string): { code: string; state: string | null } {
  const text = input.trim();
  if (!text) throw new OAuthError('No authorisation code was provided.', false);

  if (/^https?:\/\//i.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      throw new OAuthError('That is not a valid callback URL.', false);
    }
    const code = url.searchParams.get('code');
    if (!code) throw new OAuthError('The callback URL has no authorisation code.', false);
    return { code, state: url.searchParams.get('state') };
  }

  const [code, state] = text.split('#');
  return { code, state: state ? state : null };
}


/** True when the access token is expired or inside the refresh lead window. */
export function isDue(tokens: OAuthTokens, leadMs: number, now: number = Date.now()): boolean {
  return tokens.expiresAt - now <= leadMs;
}
