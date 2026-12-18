import { randomUUID } from 'crypto';
import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../../../core/database/database.service';
import { RedisService } from '../../../core/redis/redis.service';
import { SECRETS_PROVIDER, type SecretsProvider } from '../../../core/secrets/secrets.provider';
import { ModelSettingsService, type PublicModelProviderRow } from '../model-settings.service';
import {
  CODEX_OAUTH,
  CODEX_OAUTH_DEFAULT_MODEL,
  buildCodexAuthorizationRequest,
  exchangeCodexAuthorizationCode,
  refreshCodexTokens,
} from './codex-oauth';
import { OAuthError, parseAuthorizationInput, type OAuthTokens } from './oauth-common';
import { OAuthTokenSource } from './oauth-token-source';
import { PgTokenVault, serialiseTokens } from './pg-token-vault';

/** How long a person has to finish signing in before the pending request is dropped. */
const PENDING_TTL_SECONDS = 10 * 60;
const PENDING_PREFIX = 'oauth:codex:pending:';

interface PendingSignIn {
  readonly userId: string;
  readonly state: string;
  readonly codeVerifier: string;
}

/** What one model request needs: the bearer token and the account it belongs to. */
export interface CodexCredentials {
  readonly accessToken: string;
  readonly accountId?: string;
}

/**
 * Signing a ChatGPT subscription in through Codex, and keeping the token fresh.
 *
 * The same two halves as `ClaudeOAuthService`. `start` and `complete` are the
 * sign-in: the person is sent to OpenAI, ends on a page that fails to load (the
 * address OpenAI returns to is fixed to the Codex CLI's own localhost port), and
 * pastes that page's address back. `credentials` is what a model call uses.
 *
 * Nothing here logs a token, a code or a verifier, and no value returned to the
 * browser contains one.
 */
@Injectable()
export class CodexOAuthService {
  private readonly logger = new Logger(CodexOAuthService.name);
  private readonly tokens: OAuthTokenSource;

  constructor(
    database: DatabaseService,
    private readonly redis: RedisService,
    @Inject(SECRETS_PROVIDER) private readonly secrets: SecretsProvider,
    private readonly modelSettings: ModelSettingsService,
  ) {
    this.tokens = new OAuthTokenSource(
      new PgTokenVault(database, secrets, {
        providerName: 'Codex',
        lockNamespace: 'codex-oauth',
        secretPurpose: 'model-oauth-codex',
      }),
      {
        providerName: 'ChatGPT',
        leadMs: CODEX_OAUTH.refreshLeadMs,
        refresh: (stored) => refreshCodexTokens(stored),
      },
    );
  }

  /** A current token and account for a connected row. Called on every model request. */
  async credentials(rowId: string): Promise<CodexCredentials> {
    const current = await this.tokens.current(rowId);
    return { accessToken: current.accessToken, accountId: current.accountId };
  }

  async start(userId: string): Promise<{ flowId: string; authorizeUrl: string }> {
    const request = buildCodexAuthorizationRequest();
    const flowId = randomUUID();
    const pending: PendingSignIn = {
      userId,
      state: request.state,
      codeVerifier: request.codeVerifier,
    };

    await this.redis.client.set(
      `${PENDING_PREFIX}${flowId}`,
      JSON.stringify(pending),
      'EX',
      PENDING_TTL_SECONDS,
    );

    return { flowId, authorizeUrl: request.url };
  }

  async complete(
    userId: string,
    input: {
      readonly flowId: string;
      readonly codeInput: string;
      readonly label?: string;
      readonly model?: string;
    },
  ): Promise<PublicModelProviderRow> {
    const pending = await this.takePending(input.flowId);
    if (!pending || pending.userId !== userId) {
      // The same answer for "expired", "already used" and "someone else's", so the
      // response does not say which.
      throw new BadRequestException(
        'This sign-in has expired or was already used. Start the connection again.',
      );
    }

    let tokens: OAuthTokens;
    try {
      const parsed = parseAuthorizationInput(input.codeInput);
      tokens = await exchangeCodexAuthorizationCode({
        code: parsed.code,
        state: parsed.state,
        expectedState: pending.state,
        codeVerifier: pending.codeVerifier,
      });
    } catch (error) {
      if (error instanceof OAuthError) throw new BadRequestException(error.message);
      this.logger.warn(`Codex code exchange failed: ${(error as Error).message}`);
      throw new BadRequestException('Could not reach the sign-in service. Try again.');
    }

    const sealed = await this.secrets.write({
      projectId: null,
      purpose: 'model-oauth-codex',
      value: serialiseTokens(tokens),
    });

    try {
      return await this.modelSettings.addOAuthRow(userId, {
        providerId: 'codex-oauth',
        secretRef: sealed.ref,
        model: input.model?.trim() || CODEX_OAUTH_DEFAULT_MODEL,
        label: input.label?.trim() || tokens.email || 'ChatGPT (Codex)',
      });
    } catch (error) {
      await this.secrets.destroy(sealed.ref).catch(() => undefined);
      throw error;
    }
  }

  /** Reads and deletes in one step, so a request can be completed once. */
  private async takePending(flowId: string): Promise<PendingSignIn | null> {
    const key = `${PENDING_PREFIX}${flowId}`;
    const replies = await this.redis.client.multi().get(key).del(key).exec();
    const value = replies?.[0]?.[1];
    if (typeof value !== 'string') return null;
    try {
      return JSON.parse(value) as PendingSignIn;
    } catch {
      return null;
    }
  }
}
