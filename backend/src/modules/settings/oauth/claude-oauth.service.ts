import { randomUUID } from 'crypto';
import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../../../core/database/database.service';
import { RedisService } from '../../../core/redis/redis.service';
import { SECRETS_PROVIDER, type SecretsProvider } from '../../../core/secrets/secrets.provider';
import { ModelSettingsService, type PublicModelProviderRow } from '../model-settings.service';
import {
  CLAUDE_OAUTH,
  CLAUDE_OAUTH_DEFAULT_MODEL,
  OAuthError,
  buildAuthorizationRequest,
  exchangeAuthorizationCode,
  parseAuthorizationInput,
  refreshClaudeTokens,
  type OAuthTokens,
} from './claude-oauth';
import { OAuthTokenSource } from './oauth-token-source';
import { PgTokenVault, serialiseTokens } from './pg-token-vault';

/** How long a person has to finish signing in before the pending request is dropped. */
const PENDING_TTL_SECONDS = 10 * 60;
const PENDING_PREFIX = 'oauth:claude:pending:';

interface PendingSignIn {
  readonly userId: string;
  readonly state: string;
  readonly codeVerifier: string;
}

/**
 * Signing a Claude subscription in, and keeping the resulting token fresh.
 *
 * Two halves. `start` and `complete` are the sign-in, driven from the portal: the
 * person is sent to Anthropic, copies a code back, and a provider row is created.
 * `accessToken` is what a model call uses afterwards.
 *
 * Nothing here logs a token, a code or a verifier, and no value returned to the
 * browser contains one: `start` returns a URL, `complete` returns a row.
 */
@Injectable()
export class ClaudeOAuthService {
  private readonly logger = new Logger(ClaudeOAuthService.name);
  private readonly tokens: OAuthTokenSource;

  constructor(
    database: DatabaseService,
    private readonly redis: RedisService,
    @Inject(SECRETS_PROVIDER) private readonly secrets: SecretsProvider,
    private readonly modelSettings: ModelSettingsService,
  ) {
    this.tokens = new OAuthTokenSource(
      new PgTokenVault(database, secrets, {
        providerName: 'Claude',
        lockNamespace: 'claude-oauth',
        secretPurpose: 'model-oauth-claude',
      }),
      {
        providerName: 'Claude',
        leadMs: CLAUDE_OAUTH.refreshLeadMs,
        refresh: (stored) => refreshClaudeTokens(stored.refreshToken),
      },
    );
  }

  /** A current access token for a connected row. Called on every model request. */
  accessToken(rowId: string): Promise<string> {
    return this.tokens.accessToken(rowId);
  }

  async start(userId: string): Promise<{ flowId: string; authorizeUrl: string }> {
    const request = buildAuthorizationRequest();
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
      tokens = await exchangeAuthorizationCode({
        code: parsed.code,
        state: parsed.state,
        expectedState: pending.state,
        codeVerifier: pending.codeVerifier,
      });
    } catch (error) {
      if (error instanceof OAuthError) throw new BadRequestException(error.message);
      this.logger.warn(`Claude code exchange failed: ${(error as Error).message}`);
      throw new BadRequestException('Could not reach the sign-in service. Try again.');
    }

    const sealed = await this.secrets.write({
      projectId: null,
      purpose: 'model-oauth-claude',
      value: serialiseTokens(tokens),
    });

    try {
      return await this.modelSettings.addOAuthRow(userId, {
        providerId: 'claude-oauth',
        secretRef: sealed.ref,
        model: input.model?.trim() || CLAUDE_OAUTH_DEFAULT_MODEL,
        label: input.label?.trim() || 'Claude (subscription)',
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
