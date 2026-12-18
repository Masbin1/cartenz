import { Logger } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { DatabaseService } from '../../../core/database/database.service';
import { modelSettings } from '../../../core/database/schema';
import type { SecretsProvider } from '../../../core/secrets/secrets.provider';
import type { OAuthTokens } from './oauth-common';
import type { TokenVault } from './oauth-token-source';

export function serialiseTokens(tokens: OAuthTokens): string {
  return JSON.stringify(tokens);
}

export function parseTokens(value: string, providerName: string): OAuthTokens {
  const data = JSON.parse(value) as Partial<OAuthTokens>;
  if (
    typeof data.accessToken !== 'string' ||
    typeof data.refreshToken !== 'string' ||
    typeof data.expiresAt !== 'number'
  ) {
    throw new Error(`The stored ${providerName} sign-in is unreadable. Connect the account again.`);
  }
  return data as OAuthTokens;
}

export interface VaultIdentity {
  /** Shown in messages: "Claude", "Codex". */
  readonly providerName: string;
  /** Namespaces the advisory lock, so two providers' row ids can never collide. */
  readonly lockNamespace: string;
  /** The purpose recorded on each sealed secret, e.g. `model-oauth-claude`. */
  readonly secretPurpose: string;
}

/**
 * Tokens in the secrets store, serialised by a Postgres advisory lock.
 *
 * The row keeps a `secret_ref`; a refresh writes a new sealed secret, points the
 * row at it inside the transaction that holds the lock, and destroys the old one
 * once the transaction has committed. Nothing here bumps the row's revision: a
 * refresh happens every few hours and must not invalidate every built provider.
 *
 * Shared by every subscription sign-in. For Codex the lock matters more than for
 * Claude: OpenAI revokes the whole session when a rotated refresh token is
 * presented twice, so two processes must never refresh the same connection at
 * once.
 */
export class PgTokenVault implements TokenVault {
  private readonly logger: Logger;

  constructor(
    private readonly database: DatabaseService,
    private readonly secrets: SecretsProvider,
    private readonly identity: VaultIdentity,
  ) {
    this.logger = new Logger(`${identity.providerName}TokenVault`);
  }

  private async currentRef(rowId: string, db = this.database.db): Promise<string> {
    const [row] = await db
      .select({ ref: modelSettings.secretRef })
      .from(modelSettings)
      .where(eq(modelSettings.id, rowId))
      .limit(1);
    if (!row?.ref) {
      throw new Error(`That ${this.identity.providerName} connection no longer exists.`);
    }
    return row.ref;
  }

  async read(rowId: string): Promise<OAuthTokens> {
    return parseTokens(
      await this.secrets.read(await this.currentRef(rowId)),
      this.identity.providerName,
    );
  }

  async withLock<T>(
    rowId: string,
    work: (io: {
      read: () => Promise<OAuthTokens>;
      write: (tokens: OAuthTokens) => Promise<void>;
    }) => Promise<T>,
  ): Promise<T> {
    let superseded: string | null = null;
    let written: string | null = null;

    try {
      const result = await this.database.db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`${this.identity.lockNamespace}:${rowId}`}))`,
        );

        return work({
          read: async () =>
            parseTokens(
              await this.secrets.read(await this.currentRef(rowId, tx)),
              this.identity.providerName,
            ),
          write: async (tokens) => {
            const previous = await this.currentRef(rowId, tx);
            const sealed = await this.secrets.write({
              projectId: null,
              purpose: this.identity.secretPurpose,
              value: serialiseTokens(tokens),
            });
            written = sealed.ref;
            await tx
              .update(modelSettings)
              .set({ secretRef: sealed.ref, updatedAt: new Date() })
              .where(eq(modelSettings.id, rowId));
            superseded = previous;
          },
        });
      });

      if (superseded) {
        await this.secrets.destroy(superseded).catch((error: Error) => {
          this.logger.warn(`Could not destroy a superseded sign-in secret: ${error.message}`);
        });
      }
      return result;
    } catch (error) {
      // The transaction rolled back, so the row still points at the old secret
      // and the new one is an orphan.
      if (written) await this.secrets.destroy(written).catch(() => undefined);
      throw error;
    }
  }
}
