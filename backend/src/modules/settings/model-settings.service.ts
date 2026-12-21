import { BadRequestException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { DatabaseService } from '../../core/database/database.service';
import { modelCombos, modelComboMembers, modelSettings } from '../../core/database/schema';
import { AuditService } from '../../core/audit/audit.service';
import { AUDIT_EVENTS } from '../../core/audit/audit-events';
import { SECRETS_PROVIDER, type SecretsProvider } from '../../core/secrets/secrets.provider';
import { APP_CONFIG } from '../../core/config/config.module';
import type { AppConfig } from '../../core/config/configuration';
import {
  COMBO_STRATEGIES,
  isLoopbackUrl,
  isOAuthProvider,
  MODEL_PROVIDER_IDS,
  MODEL_PROVIDERS_REQUIRING_KEY,
  type ComboStrategy,
  type ModelProviderId,
} from '../../core/enums';

/** What the deployment has configured, as the resolver needs it. */
export interface ResolvedModelSettings {
  /** Null for the environment fallback, which is not a stored row. */
  readonly id: string | null;
  readonly priority: number;
  readonly label: string;
  readonly providerId: ModelProviderId;
  readonly model: string | null;
  readonly baseUrl: string | null;
  readonly structuredOutputs: boolean | null;
  readonly secretRef: string | null;
  /** Changes on every write, so a cached provider can be invalidated. */
  readonly revision: number;
  /** True when this came from the environment rather than from a stored row. */
  readonly fromEnvironment: boolean;
}

/** One combo resolved for the resolver. */
export interface ResolvedCombo {
  readonly id: string;
  readonly priority: number;
  readonly name: string;
  readonly strategy: ComboStrategy;
  readonly members: readonly ResolvedModelSettings[];
  readonly revision: number;
}

/** The ordered chain the resolver builds providers from. */
export interface ResolvedModelChain {
  /**
   * Standalone provider rows (no comboId). The resolver builds one provider per
   * entry and merges them with combo entries by priority order.
   */
  readonly members: readonly ResolvedModelSettings[];
  /** Combo groups to build alongside the flat members. */
  readonly combos: readonly ResolvedCombo[];
  /** Summed across all entries (members + combos + their members). */
  readonly revision: number;
  readonly fromEnvironment: boolean;
}

/**
 * One provider row as the portal is shown it. Deliberately has no field that
 * could carry the key.
 *
 * The key is write-only across this boundary: `hasApiKey` is the only thing said
 * about it, and there is no endpoint that returns it. That is not politeness, it
 * is the requirement that backend secrets never reach the frontend - and the way
 * to satisfy it reliably is for the shape sent to the browser to have nowhere to
 * put one.
 */
export interface PublicModelProviderRow {
  readonly id: string;
  readonly priority: number;
  readonly label: string;
  readonly enabled: boolean;
  readonly providerId: ModelProviderId;
  readonly model: string | null;
  readonly baseUrl: string | null;
  readonly hasApiKey: boolean;
  /** How this row authenticates. An OAuth row has no key to edit, only a sign-in to repeat. */
  readonly authKind: 'api-key' | 'oauth';
  readonly structuredOutputs: boolean | null;
  /**
   * Set when the stored configuration is accepted but likely to fail: a loopback
   * endpoint with no key. Null when there is nothing to say.
   */
  readonly warning: string | null;
  readonly updatedAt: string | null;
  /** Admin has enabled this row for explicit user selection in the workspace. */
  readonly userSelectable: boolean;
  /** Label shown to users when userSelectable is true. */
  readonly displayLabel: string | null;
  /** Allowed model ids for user picks. Empty = all catalogue models. */
  readonly allowedModels: string[];
}

/** The deployment's configured providers, or the environment it falls back to. */
export interface ModelProviderList {
  readonly rows: readonly PublicModelProviderRow[];
  readonly fromEnvironment: boolean;
  readonly environmentSummary: string | null;
}

/** One member entry in a combo (junction record). */
export interface PublicComboMember {
  readonly id: string;        // junction row id
  readonly rowId: string;     // model_settings row id
  readonly rowLabel: string;
  readonly providerId: ModelProviderId;
  readonly modelId: string;
  readonly position: number;
}

/** A combo row as the portal sees it. */
export interface PublicComboRow {
  readonly id: string;
  readonly priority: number;
  readonly name: string;
  readonly strategy: ComboStrategy;
  readonly enabled: boolean;
  readonly revision: number;
  readonly updatedAt: string | null;
  readonly members: readonly PublicComboMember[];
  readonly userSelectable: boolean;
  readonly displayLabel: string | null;
}

export interface AddComboInput {
  readonly name: string;
  readonly strategy: ComboStrategy;
  readonly priority?: number;
}

export interface UpdateComboInput {
  readonly name?: string;
  readonly strategy?: ComboStrategy;
  readonly enabled?: boolean;
  readonly userSelectable?: boolean;
  readonly displayLabel?: string | null;
}

export interface AddModelProviderInput {
  readonly providerId: ModelProviderId;
  readonly model?: string | null;
  readonly baseUrl?: string | null;
  /** Absent or empty means no key is stored for the new row. */
  readonly apiKey?: string;
  readonly label?: string | null;
  readonly structuredOutputs?: boolean | null;
  /** Defaults to true: a row is part of the chain unless told otherwise. */
  readonly enabled?: boolean;
}

export interface UpdateModelProviderInput {
  readonly providerId?: ModelProviderId;
  readonly model?: string | null;
  readonly baseUrl?: string | null;
  /**
   * Absent means "keep the key already stored", which is what a person editing
   * the model name expects. An explicit empty string clears it.
   */
  readonly apiKey?: string;
  readonly label?: string | null;
  readonly structuredOutputs?: boolean | null;
  readonly enabled?: boolean;
}

/** The fields `assertValid` needs, whichever of addRow/updateRow is calling it. */
interface ValidatableProviderInput {
  readonly providerId: ModelProviderId;
  readonly model?: string | null;
  readonly baseUrl?: string | null;
  readonly apiKey?: string;
  readonly label?: string | null;
}

type StoredRow = typeof modelSettings.$inferSelect;

/**
 * The deployment's model provider configuration (ADR-023, ADR-044).
 *
 * Exists so that "which AIs are tried, in what order, and with whose key" is one
 * screen a person can change, instead of environment variables and a restart.
 * The environment remains the fallback, which keeps single-tenant deployments
 * working exactly as before. One global chain: region is an access boundary,
 * not a configuration one.
 */
@Injectable()
export class ModelSettingsService {
  private readonly logger = new Logger(ModelSettingsService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly audit: AuditService,
    @Inject(SECRETS_PROVIDER) private readonly secrets: SecretsProvider,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Every configured row, in the shape the portal may see. */
  async list(): Promise<ModelProviderList> {
    const rows = await this.database.db
      .select()
      .from(modelSettings)
      .orderBy(modelSettings.priority);

    if (rows.length === 0) {
      return {
        rows: [],
        fromEnvironment: true,
        environmentSummary:
          this.config.ai.provider + (this.config.ai.model ? `/${this.config.ai.model}` : ''),
      };
    }

    return {
      rows: rows.map((row) => this.toPublicRow(row)),
      fromEnvironment: false,
      environmentSummary: null,
    };
  }

  /**
   * The ordered chain the resolver builds providers from.
   *
   * Disabled rows are left out here rather than filtered later, so "what will be
   * called" has one answer. A deployment with no enabled rows falls back to the
   * environment, which is what it did before this table held more than one.
   */
  /**
   * The ordered chain.
   *
   * Loads all three tables in parallel, so there is one DB roundtrip regardless
   * of how many combos are configured. The resolver caches the built providers
   * keyed on the returned revision; this method is cheap enough to call on every
   * request and hand the revision to the cache check.
   */
  async resolveChain(): Promise<ResolvedModelChain> {
    // Single parallel fetch: all three tables in one roundtrip
    const [rows, allCombos, junctionRows] = await Promise.all([
      this.database.db.select().from(modelSettings).orderBy(modelSettings.priority),
      this.database.db.select().from(modelCombos).orderBy(modelCombos.priority),
      this.database.db.select().from(modelComboMembers).orderBy(modelComboMembers.position),
    ]);

    const enabled = rows.filter((row) => row.enabled);
    const enabledCombos = allCombos.filter((c) => c.enabled);

    if (enabled.length === 0 && enabledCombos.length === 0) {
      return {
        members: [
          {
            id: null,
            priority: 1,
            label: 'Server configuration',
            providerId: this.config.ai.provider,
            model: this.config.ai.model ?? null,
            baseUrl: this.config.ai.baseUrl ?? null,
            structuredOutputs: null,
            secretRef: null,
            revision: 0,
            fromEnvironment: true,
          },
        ],
        combos: [],
        revision: 0,
        fromEnvironment: true,
      };
    }

    // Build a map for fast junction lookup
    const settingsMap = new Map(rows.map((r) => [r.id, r]));

    const resolvedCombos: ResolvedCombo[] = enabledCombos.map((combo) => {
      const members: ResolvedModelSettings[] = junctionRows
        .filter((j) => j.comboId === combo.id)
        .flatMap((j): ResolvedModelSettings[] => {
          const row = settingsMap.get(j.rowId);
          if (!row) return [];
          return [{
            id: row.id,
            priority: row.priority,
            label: row.label ?? row.providerId,
            providerId: row.providerId as ModelProviderId,
            model: j.modelId,
            baseUrl: row.baseUrl,
            structuredOutputs: row.structuredOutputs,
            secretRef: row.secretRef,
            revision: row.revision,
            fromEnvironment: false as const,
          }];
        });
      return {
        id: combo.id,
        priority: combo.priority,
        name: combo.name,
        strategy: combo.strategy as ComboStrategy,
        members,
        revision: combo.revision,
      };
    });

    const totalRevision =
      enabled.reduce((t, row) => t + row.revision, 0) +
      enabledCombos.reduce((t, c) => t + c.revision, 0);

    return {
      members: enabled.map((row) => ({
        id: row.id,
        priority: row.priority,
        label: row.label ?? row.providerId,
        providerId: row.providerId as ModelProviderId,
        model: row.model,
        baseUrl: row.baseUrl,
        structuredOutputs: row.structuredOutputs,
        secretRef: row.secretRef,
        revision: row.revision,
        fromEnvironment: false,
      })),
      combos: resolvedCombos,
      revision: totalRevision || 1,
      fromEnvironment: false,
    };
  }

  /**
   * The primary (priority-1 enabled) provider, for the workspace badge.
   *
   * Returns the row's public fields plus the provider type, or null when no row
   * is configured and the deployment falls back to its environment variable.
   */
  /**
   * The primary (priority-1 enabled) provider — workspace badge.
   * Uses LIMIT 1 WHERE enabled rather than loading all rows.
   */
  async primary(): Promise<{ id: string; label: string; providerId: ModelProviderId; model: string | null } | null> {
    const [row] = await this.database.db
      .select({ id: modelSettings.id, label: modelSettings.label, providerId: modelSettings.providerId, model: modelSettings.model })
      .from(modelSettings)
      .where(eq(modelSettings.enabled, true))
      .orderBy(modelSettings.priority)
      .limit(1);

    if (!row) return null;
    return {
      id: row.id,
      label: row.label ?? row.providerId,
      providerId: row.providerId as ModelProviderId,
      model: row.model,
    };
  }

  // ---------------------------------------------------------------------------
  // Combo management
  // ---------------------------------------------------------------------------

  /** Load members for a specific set of combo ids — avoids full table scan. */
  private async loadOnceComboMembers(comboIds: string[]): Promise<Map<string, PublicComboMember[]>> {
    if (comboIds.length === 0) return new Map();
    const [junctionRows, settingsRows] = await Promise.all([
      this.database.db.select().from(modelComboMembers)
        .where(inArray(modelComboMembers.comboId, comboIds))
        .orderBy(modelComboMembers.position),
      this.database.db
        .select({ id: modelSettings.id, label: modelSettings.label, providerId: modelSettings.providerId })
        .from(modelSettings),
    ]);
    const settingsMap = new Map(settingsRows.map((r) => [r.id, r]));
    const result = new Map<string, PublicComboMember[]>();
    for (const member of junctionRows) {
      const row = settingsMap.get(member.rowId);
      if (!row) continue;
      const list = result.get(member.comboId) ?? [];
      list.push({
        id: member.id,
        rowId: member.rowId,
        rowLabel: row.label ?? row.providerId,
        providerId: row.providerId as ModelProviderId,
        modelId: member.modelId,
        position: member.position,
      });
      result.set(member.comboId, list);
    }
    return result;
  }

  /** Every combo with its members — single parallel fetch. */
  async listCombos(): Promise<PublicComboRow[]> {
    const [combos, junctionRows, settingsRows] = await Promise.all([
      this.database.db.select().from(modelCombos).orderBy(modelCombos.priority),
      this.database.db.select().from(modelComboMembers).orderBy(modelComboMembers.position),
      this.database.db
        .select({ id: modelSettings.id, label: modelSettings.label, providerId: modelSettings.providerId })
        .from(modelSettings),
    ]);

    const settingsMap = new Map(settingsRows.map((r) => [r.id, r]));
    const membersMap = new Map<string, PublicComboMember[]>();
    for (const member of junctionRows) {
      const row = settingsMap.get(member.rowId);
      if (!row) continue;
      const list = membersMap.get(member.comboId) ?? [];
      list.push({
        id: member.id,
        rowId: member.rowId,
        rowLabel: row.label ?? row.providerId,
        providerId: row.providerId as ModelProviderId,
        modelId: member.modelId,
        position: member.position,
      });
      membersMap.set(member.comboId, list);
    }

    return combos.map((combo) => this.toPublicComboRow(combo, membersMap.get(combo.id) ?? []));
  }

  /** Builds a PublicComboRow from already-fetched data — no extra DB call. */
  private toPublicComboRow(
    combo: typeof modelCombos.$inferSelect,
    members: PublicComboMember[],
  ): PublicComboRow {
    return {
      id: combo.id,
      priority: combo.priority,
      name: combo.name,
      strategy: combo.strategy as ComboStrategy,
      enabled: combo.enabled,
      revision: combo.revision,
      updatedAt: combo.updatedAt?.toISOString() ?? null,
      members,
      userSelectable: combo.userSelectable,
      displayLabel: combo.displayLabel,
    };
  }

  async addCombo(_userId: string, input: AddComboInput): Promise<PublicComboRow> {
    if (!COMBO_STRATEGIES.includes(input.strategy as ComboStrategy)) {
      throw new BadRequestException(
        `strategy must be one of: ${COMBO_STRATEGIES.join(', ')}`,
      );
    }
    const priority = input.priority ?? (await this.nextPriority());
    const [combo] = await this.database.db
      .insert(modelCombos)
      .values({ name: input.name.trim(), strategy: input.strategy, priority, enabled: true, revision: 1 })
      .returning();
    // Return directly — no re-fetch needed; new combo has no members yet.
    return this.toPublicComboRow(combo, []);
  }

  async updateCombo(comboId: string, input: UpdateComboInput): Promise<PublicComboRow> {
    if (input.strategy && !COMBO_STRATEGIES.includes(input.strategy)) {
      throw new BadRequestException(`strategy must be one of: ${COMBO_STRATEGIES.join(', ')}`);
    }
    const [updated] = await this.database.db
      .update(modelCombos)
      .set({
        ...(input.name ? { name: input.name.trim() } : {}),
        ...(input.strategy ? { strategy: input.strategy } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.userSelectable !== undefined ? { userSelectable: input.userSelectable } : {}),
        ...(input.displayLabel !== undefined ? { displayLabel: input.displayLabel } : {}),
        revision: sql`revision + 1`,
        updatedAt: new Date(),
      })
      .where(eq(modelCombos.id, comboId))
      .returning();
    if (!updated) throw new NotFoundException('Combo not found.');
    // Reload only this combo's members — avoid full listCombos() re-fetch.
    const membersMap = await this.loadOnceComboMembers([comboId]);
    return this.toPublicComboRow(updated, membersMap.get(comboId) ?? []);
  }

  async removeCombo(comboId: string): Promise<void> {
    // CASCADE deletes members; just delete the combo row
    await this.database.db.delete(modelCombos).where(eq(modelCombos.id, comboId));
  }

  /** Add a (rowId, modelId) member to a combo. Idempotent. */
  async addComboMember(
    comboId: string,
    rowId: string,
    modelId: string,
  ): Promise<void> {
    const [combo] = await this.database.db
      .select({ id: modelCombos.id })
      .from(modelCombos)
      .where(eq(modelCombos.id, comboId))
      .limit(1);
    if (!combo) throw new NotFoundException('Combo not found.');

    const [row] = await this.database.db
      .select({ id: modelSettings.id })
      .from(modelSettings)
      .where(eq(modelSettings.id, rowId))
      .limit(1);
    if (!row) throw new NotFoundException('Provider row not found.');

    // Count existing members for position
    const existing = await this.database.db
      .select({ id: modelComboMembers.id })
      .from(modelComboMembers)
      .where(eq(modelComboMembers.comboId, comboId));

    await this.database.db
      .insert(modelComboMembers)
      .values({ comboId, rowId, modelId, position: existing.length })
      .onConflictDoNothing();

    // Bump combo revision so the resolver cache is invalidated
    await this.database.db
      .update(modelCombos)
      .set({ revision: sql`revision + 1`, updatedAt: new Date() })
      .where(eq(modelCombos.id, comboId));
  }

  /** Remove a specific (rowId, modelId) member from a combo. */
  async removeComboMember(comboId: string, rowId: string, modelId: string): Promise<void> {
    await this.database.db
      .delete(modelComboMembers)
      .where(
        sql`combo_id = ${comboId} AND row_id = ${rowId} AND model_id = ${modelId}`,
      );
    await this.database.db
      .update(modelCombos)
      .set({ revision: sql`revision + 1`, updatedAt: new Date() })
      .where(eq(modelCombos.id, comboId));
  }

  /**
   * All entries (rows + combos) that admin has enabled for user selection.
   * This is what populates the workspace model dropdown.
   */
  /**
   * User-selectable entries — workspace model dropdown.
   *
   * Filters at DB level (WHERE) rather than loading all rows and filtering in
   * memory, so only the small selectable set is transferred.
   */
  async available(): Promise<{
    rows: readonly PublicModelProviderRow[];
    combos: readonly PublicComboRow[];
  }> {
    const [selectableRows, selectableCombos] = await Promise.all([
      this.database.db
        .select()
        .from(modelSettings)
        .where(and(eq(modelSettings.userSelectable, true), eq(modelSettings.enabled, true)))
        .orderBy(modelSettings.priority),
      this.database.db
        .select()
        .from(modelCombos)
        .where(and(eq(modelCombos.userSelectable, true), eq(modelCombos.enabled, true)))
        .orderBy(modelCombos.priority),
    ]);

    // Load members only for selectable combos (usually 0–5 rows)
    const membersMap = await this.loadOnceComboMembers(selectableCombos.map((c) => c.id));

    return {
      rows: selectableRows.map((r) => this.toPublicRow(r)),
      combos: selectableCombos.map((combo) =>
        this.toPublicComboRow(combo, membersMap.get(combo.id) ?? []),
      ),
    };
  }

  /** Toggle userSelectable on a provider row. */
  async setRowSelectable(rowId: string, userSelectable: boolean, displayLabel?: string | null, allowedModels?: string[]): Promise<PublicModelProviderRow> {
    const [row] = await this.database.db
      .update(modelSettings)
      .set({
        userSelectable,
        ...(displayLabel !== undefined ? { displayLabel } : {}),
        ...(allowedModels !== undefined ? { allowedModels } : {}),
        revision: sql`revision + 1`,
        updatedAt: new Date(),
      })
      .where(eq(modelSettings.id, rowId))
      .returning();
    if (!row) throw new NotFoundException('Provider row not found.');
    return this.toPublicRow(row);
  }

  // ---------------------------------------------------------------------------
  // Provider row management
  // ---------------------------------------------------------------------------

  /**
   * Adds a provider row, sealing the key through the secrets provider.
   *
   * The key never lands in this table, never enters an audit payload and is
   * never returned. The audit row records that a key was set and by whom, which
   * is the part anyone reviewing the trail actually needs.
   */
  async addRow(userId: string, input: AddModelProviderInput): Promise<PublicModelProviderRow> {
    if (isOAuthProvider(input.providerId)) {
      throw new BadRequestException(
        `${input.providerId} is connected by signing in, not by entering a key. ` +
          'Use the Connect option for it.',
      );
    }

    this.assertValid(input);

    const keySupplied = typeof input.apiKey === 'string' && input.apiKey.length > 0;

    // Refused rather than stored half-configured: a provider that calls out with
    // no key produces a failure on the next task, at which point the person who
    // set it is gone and someone else is reading a stack trace.
    // A gateway on this machine may legitimately have no key - ollama and
    // llama.cpp have none to give - so the requirement is about reaching a third
    // party, not about the provider's name. Hermes and most local gateways do
    // authenticate, and say so plainly when a key is missing.
    const reachesAThirdParty =
      MODEL_PROVIDERS_REQUIRING_KEY.includes(input.providerId) &&
      !isLoopbackUrl(normalise(input.baseUrl));

    if (reachesAThirdParty && !keySupplied) {
      throw new BadRequestException(
        `${input.providerId} calls an external service, so it needs an API key. ` +
          'Enter one to save this configuration.',
      );
    }

    let secretRef: string | null = null;
    if (keySupplied) {
      const written = await this.secrets.write({
        projectId: null,
        purpose: `model-api-key-${input.providerId}`,
        value: input.apiKey as string,
      });
      secretRef = written.ref;
    }

    const nextPriority = await this.nextPriority();

    const [row] = await this.database.db
      .insert(modelSettings)
      .values({
        priority: nextPriority,
        label: normalise(input.label),
        enabled: input.enabled ?? true,
        providerId: input.providerId,
        model: normalise(input.model),
        baseUrl: normalise(input.baseUrl),
        structuredOutputs: input.structuredOutputs ?? null,
        secretRef,
        updatedByUserId: userId,
        updatedAt: new Date(),
      })
      .returning();

    await this.audit.record({
      event: AUDIT_EVENTS.MODEL_PROVIDER_CONFIGURED,
      userId,
      metadata: {
        rowId: row.id,
        priority: row.priority,
        providerId: input.providerId,
        model: row.model,
        baseUrl: row.baseUrl,
        // Named without "key" in them on purpose: the audit redaction filter
        // matches on field names, and it blanked these booleans when they were
        // called apiKeyChanged and apiKeyPresent. The filter was right to; the
        // fix is a name that describes the fact rather than the secret.
        credentialStored: secretRef !== null,
      },
    });

    this.logger.log(
      `Added model provider row ${row.id} (priority ${row.priority}, ${input.providerId})` +
        (keySupplied ? ', with a key' : ''),
    );

    return this.toPublicRow(row);
  }

  /**
   * Edits a stored row. Unset fields keep their current value; `apiKey` is the
   * one exception, where an explicit empty string clears the stored key.
   */
  async updateRow(
    rowId: string,
    userId: string,
    input: UpdateModelProviderInput,
  ): Promise<PublicModelProviderRow> {
    const existing = await this.storedRow(rowId);
    if (!existing) {
      throw new NotFoundException('That model provider row does not exist.');
    }

    const mergedProviderId = input.providerId ?? (existing.providerId as ModelProviderId);

    // A sign-in row keeps its kind and takes no key: its credential is a token
    // pair the sign-in flow maintains, and a pasted key would silently replace it.
    if (isOAuthProvider(existing.providerId) !== isOAuthProvider(mergedProviderId)) {
      throw new BadRequestException(
        'A signed-in provider cannot be changed to another kind, or the reverse. ' +
          'Remove it and add the other kind.',
      );
    }
    if (isOAuthProvider(existing.providerId) && typeof input.apiKey === 'string') {
      throw new BadRequestException(
        'This provider signs in rather than using a key. Connect the account again to change it.',
      );
    }
    const mergedModel = input.model !== undefined ? input.model : existing.model;
    const mergedBaseUrl = input.baseUrl !== undefined ? input.baseUrl : existing.baseUrl;
    const mergedLabel = input.label !== undefined ? input.label : existing.label;

    this.assertValid({
      providerId: mergedProviderId,
      model: mergedModel,
      baseUrl: mergedBaseUrl,
      apiKey: input.apiKey,
      label: mergedLabel,
    });

    const keySupplied = typeof input.apiKey === 'string' && input.apiKey.length > 0;
    const keyCleared = input.apiKey === '';

    const reachesAThirdParty =
      MODEL_PROVIDERS_REQUIRING_KEY.includes(mergedProviderId) &&
      !isLoopbackUrl(normalise(mergedBaseUrl));

    if (reachesAThirdParty && !keySupplied && (keyCleared || !existing.secretRef)) {
      throw new BadRequestException(
        `${mergedProviderId} calls an external service, so it needs an API key. ` +
          'Enter one to save this configuration.',
      );
    }

    let secretRef = existing.secretRef;

    if (keySupplied) {
      const written = await this.secrets.write({
        projectId: null,
        purpose: `model-api-key-${mergedProviderId}`,
        value: input.apiKey as string,
      });
      secretRef = written.ref;

      // Destroyed only after the replacement is sealed, so a failure mid-way
      // leaves the old key working rather than leaving the row with none.
      if (existing.secretRef && existing.secretRef !== secretRef) {
        await this.secrets.destroy(existing.secretRef).catch((error: Error) => {
          this.logger.warn(`Could not destroy the replaced key: ${error.message}`);
        });
      }
    } else if (keyCleared || mergedProviderId === 'mock') {
      if (existing.secretRef) {
        await this.secrets.destroy(existing.secretRef).catch(() => undefined);
      }
      secretRef = null;
    }

    const [row] = await this.database.db
      .update(modelSettings)
      .set({
        providerId: mergedProviderId,
        model: normalise(mergedModel),
        baseUrl: normalise(mergedBaseUrl),
        label: normalise(mergedLabel),
        enabled: input.enabled ?? existing.enabled,
        structuredOutputs:
          input.structuredOutputs !== undefined ? input.structuredOutputs : existing.structuredOutputs,
        secretRef,
        // Bumped in SQL rather than read-then-written, so two concurrent saves
        // cannot land on the same revision and share a cached provider.
        revision: sql`${modelSettings.revision} + 1`,
        updatedByUserId: userId,
        updatedAt: new Date(),
      })
      .where(eq(modelSettings.id, rowId))
      .returning();

    await this.audit.record({
      event: AUDIT_EVENTS.MODEL_PROVIDER_CONFIGURED,
      userId,
      metadata: {
        rowId: row.id,
        priority: row.priority,
        providerId: row.providerId,
        model: row.model,
        baseUrl: row.baseUrl,
        credentialReplaced: keySupplied,
        credentialStored: secretRef !== null,
      },
    });

    this.logger.log(
      `Updated model provider row ${row.id}` + (keySupplied ? ', with a new key' : ''),
    );

    return this.toPublicRow(row);
  }

  /**
   * Removes a row, destroying the key stored against it.
   *
   * Removing the last row is not a special case here: `resolveChain` already
   * falls back to the environment once there are no enabled rows left.
   */
  async removeRow(rowId: string, userId: string): Promise<void> {
    const existing = await this.storedRow(rowId);
    if (!existing) {
      throw new NotFoundException('That model provider row does not exist.');
    }

    if (existing.secretRef) {
      await this.secrets.destroy(existing.secretRef).catch((error: Error) => {
        this.logger.warn(`Could not destroy the stored key: ${error.message}`);
      });
    }

    await this.database.db.delete(modelSettings).where(eq(modelSettings.id, rowId));

    await this.audit.record({
      event: AUDIT_EVENTS.MODEL_PROVIDER_CLEARED,
      userId,
      metadata: { rowId, providerId: existing.providerId, priority: existing.priority },
    });
  }

  /**
   * Rewrites priorities to match the given order.
   *
   * Two passes inside one transaction: every row is moved to a high temporary
   * priority first, then to its final one. A single pass trips the unique index
   * the moment two rows swap places.
   */
  async reorder(userId: string, orderedIds: readonly string[]): Promise<ModelProviderList> {
    const rows = await this.database.db.select({ id: modelSettings.id }).from(modelSettings);

    const known = new Set(rows.map((row) => row.id));
    if (orderedIds.length !== known.size || orderedIds.some((id) => !known.has(id))) {
      throw new BadRequestException(
        'The new order must list every configured provider exactly once.',
      );
    }

    await this.database.db.transaction(async (tx) => {
      for (const [index, id] of orderedIds.entries()) {
        await tx
          .update(modelSettings)
          .set({ priority: 1000 + index })
          .where(eq(modelSettings.id, id));
      }

      for (const [index, id] of orderedIds.entries()) {
        await tx
          .update(modelSettings)
          .set({
            priority: index + 1,
            revision: sql`${modelSettings.revision} + 1`,
            updatedByUserId: userId,
            updatedAt: new Date(),
          })
          .where(eq(modelSettings.id, id));
      }
    });

    await this.audit.record({
      event: AUDIT_EVENTS.MODEL_PROVIDER_REORDERED,
      userId,
      metadata: { order: orderedIds },
    });

    return this.list();
  }

  /**
   * Unseals the key for a provider that is about to be built.
   *
   * The one place the plaintext exists, and the reason the method is named for
   * what it is: any new caller has to justify itself. The value must not be
   * logged, returned or put in an audit payload.
   */
  async readApiKey(settings: ResolvedModelSettings): Promise<string | undefined> {
    if (settings.fromEnvironment) return this.config.ai.apiKey;
    if (!settings.secretRef) return undefined;
    return this.secrets.read(settings.secretRef);
  }

  /**
   * Adds a provider whose credential was obtained by a sign-in.
   *
   * Takes a `secretRef` that already exists: the caller has sealed the token pair
   * and this table only records where it is, as it does for a key. Not reachable
   * from the add-provider form, which refuses these kinds.
   */
  async addOAuthRow(
    userId: string,
    input: {
      readonly providerId: ModelProviderId;
      readonly secretRef: string;
      readonly model?: string | null;
      readonly label?: string | null;
    },
  ): Promise<PublicModelProviderRow> {
    if (!isOAuthProvider(input.providerId)) {
      throw new BadRequestException(`${input.providerId} does not use a sign-in.`);
    }

    const nextPriority = await this.nextPriority();

    const [row] = await this.database.db
      .insert(modelSettings)
      .values({
        priority: nextPriority,
        label: normalise(input.label),
        enabled: true,
        providerId: input.providerId,
        model: normalise(input.model),
        baseUrl: null,
        structuredOutputs: null,
        secretRef: input.secretRef,
        updatedByUserId: userId,
        updatedAt: new Date(),
      })
      .returning();

    await this.audit.record({
      event: AUDIT_EVENTS.MODEL_PROVIDER_CONFIGURED,
      userId,
      metadata: {
        rowId: row.id,
        priority: row.priority,
        providerId: input.providerId,
        model: row.model,
        authKind: 'oauth',
        credentialStored: true,
      },
    });

    this.logger.log(
      `Added signed-in model provider row ${row.id} (priority ${row.priority}, ${input.providerId})`,
    );

    return this.toPublicRow(row);
  }

  private async nextPriority(): Promise<number> {
    const [rows, combos] = await Promise.all([
      this.database.db.select({ priority: modelSettings.priority }).from(modelSettings),
      this.database.db.select({ priority: modelCombos.priority }).from(modelCombos),
    ]);
    const allPriorities = [...rows, ...combos].map((r) => r.priority);
    return allPriorities.reduce((max, p) => Math.max(max, p), 0) + 1;
  }

  private async storedRow(rowId: string): Promise<StoredRow | undefined> {
    const [row] = await this.database.db
      .select()
      .from(modelSettings)
      .where(eq(modelSettings.id, rowId))
      .limit(1);

    return row;
  }

  private toPublicRow(row: StoredRow): PublicModelProviderRow {
    const hasApiKey = row.secretRef !== null;

    return {
      id: row.id,
      priority: row.priority,
      label: row.label ?? row.providerId,
      enabled: row.enabled,
      providerId: row.providerId as ModelProviderId,
      model: row.model,
      baseUrl: row.baseUrl,
      hasApiKey,
      authKind: isOAuthProvider(row.providerId) ? 'oauth' : 'api-key',
      structuredOutputs: row.structuredOutputs,
      warning: this.keylessLoopbackWarning(row.baseUrl, hasApiKey),
      updatedAt: row.updatedAt?.toISOString() ?? null,
      userSelectable: row.userSelectable,
      displayLabel: row.displayLabel,
      allowedModels: row.allowedModels ?? [],
    };
  }

  /**
   * What to tell someone who saved a local endpoint without a key.
   *
   * Not a refusal: ollama and llama.cpp have no key to give, and refusing would
   * break a legitimate deployment. But 9router and Hermes authenticate, and
   * without this the failure arrives on the next task as "rejected the API key",
   * which sends people looking for a key that was never stored.
   */
  private keylessLoopbackWarning(baseUrl: string | null, hasKey: boolean): string | null {
    if (hasKey || !isLoopbackUrl(baseUrl)) return null;

    return (
      'No API token is stored. Local gateways differ: 9router and Hermes authenticate ' +
      'and will refuse the request, while ollama and llama.cpp need no token. If this ' +
      'endpoint authenticates, enter its token.'
    );
  }

  private assertValid(input: ValidatableProviderInput): void {
    if (!MODEL_PROVIDER_IDS.includes(input.providerId)) {
      throw new BadRequestException(
        `providerId must be one of: ${MODEL_PROVIDER_IDS.join(', ')}`,
      );
    }

    // The URL is where a mistake is most likely and most confusing: an endpoint
    // that does not resolve produces a failure at task time, far from here.
    if (input.providerId === 'openai-compatible') {
      const baseUrl = normalise(input.baseUrl);
      if (!baseUrl) {
        throw new BadRequestException(
          'An OpenAI-compatible endpoint needs a base URL. DeepSeek is ' +
            'https://api.deepseek.com, OpenAI https://api.openai.com/v1, ' +
            'Groq https://api.groq.com/openai/v1.',
        );
      }
      assertHttpsUrl(baseUrl);

      // Refused here rather than defaulted, because "openai-compatible" names a
      // wire format and not a vendor: DeepSeek, Groq and a self-hosted model share
      // no model names. Defaulting sent gpt-4o-mini to whatever endpoint was
      // configured, and a DeepSeek answering "Model Not Exist" reads exactly like
      // a rejected key.
      if (!normalise(input.model)) {
        throw new BadRequestException(
          'An OpenAI-compatible endpoint needs a model name. DeepSeek uses ' +
            'deepseek-chat, OpenAI gpt-4o-mini, Groq llama-3.3-70b-versatile.',
        );
      }
    }

    const model = normalise(input.model);
    if (model && model.length > 200) {
      throw new BadRequestException('model is longer than 200 characters');
    }

    if (typeof input.apiKey === 'string' && input.apiKey.length > 8192) {
      throw new BadRequestException('apiKey is longer than 8192 characters');
    }

    const label = normalise(input.label);
    if (label && label.length > 120) {
      throw new BadRequestException('label is longer than 120 characters');
    }
  }
}

function normalise(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/**
 * Refuses a base URL that is not HTTPS, or that is not a URL at all.
 *
 * `http://localhost` is allowed because a self-hosted model on the same host is
 * a real deployment and there is no network to intercept. Any other plaintext
 * endpoint would send the prompt - which carries repository source - in the
 * clear, and the key with it.
 *
 * This is a transport rule and not an SSRF control: a private-network host over
 * https satisfies it, and a loopback port that is not a model gateway satisfies
 * the localhost branch. Anything fetching a caller-supplied URL needs its own
 * answer to "which host may this reach" - see `discoverModels`, which refuses
 * redirects for exactly that reason.
 */
export function assertHttpsUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BadRequestException(`"${value}" is not a valid URL.`);
  }

  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackUrl(value))) {
    throw new BadRequestException(
      'The base URL must use https, because the prompt carries repository source ' +
        'code and the API key travels with it. Plain http is accepted only for ' +
        'localhost, where there is no network to intercept.',
    );
  }
}
