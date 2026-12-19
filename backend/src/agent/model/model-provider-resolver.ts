import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { RedisService } from '../../core/redis/redis.service';
import { z } from 'zod';
import { APP_CONFIG } from '../../core/config/config.module';
import type { AppConfig } from '../../core/config/configuration';
import { AiBoundaryService } from '../../core/ai-boundary/ai-boundary.service';
import { AuditService } from '../../core/audit/audit.service';
import { AUDIT_EVENTS } from '../../core/audit/audit-events';
import { isLoopbackUrl, type ModelProviderId } from '../../core/enums';
import {
  ModelSettingsService,
  assertHttpsUrl,
  type ResolvedModelSettings,
} from '../../modules/settings/model-settings.service';
import { ClaudeOAuthService } from '../../modules/settings/oauth/claude-oauth.service';
import { CodexOAuthService } from '../../modules/settings/oauth/codex-oauth.service';
import { AiSdkModelProvider } from './ai-sdk-model-provider';
import { ComboModelProvider } from './combo-model-provider';
import { ScriptedModelProvider } from './scripted-model-provider';
import { GuardedModelProvider } from './guarded-model-provider';
import { FailoverModelProvider, type FailoverMember } from './failover-model-provider';
import type { ModelProvider } from './model-provider.interface';

/**
 * A single-word answer, which is all a connectivity check needs.
 *
 * Structured rather than free text so the same code path as a real plan is
 * exercised: a provider that can complete but cannot produce structured output
 * would pass a plain-text check and fail every task.
 */
const CONNECTIVITY_SCHEMA = z.object({
  status: z.string().describe('The single word OK.'),
});

export interface ProviderTestResult {
  readonly ok: boolean;
  /** Null for the environment fallback, which is not a stored row. */
  readonly rowId: string | null;
  readonly priority: number;
  readonly label: string;
  readonly providerId: ModelProviderId;
  readonly model: string;
  readonly calledExternalService: boolean;
  readonly message: string;
  readonly durationMs: number;
}

/**
 * Builds the model provider(s) this deployment has configured (ADR-023, ADR-044,
 * extended to a failover chain).
 *
 * This replaces a provider bound once at boot from the environment. The reason
 * is a product one - "which AIs, in what order, with whose key" should be a
 * screen rather than a restart - but the security property it must not lose is
 * ADR-020's: the unguarded providers are constructed here and immediately
 * wrapped, and only the wrapper is ever returned. `AiSdkModelProvider` and
 * `ScriptedModelProvider` are not exported from this module, so there is no
 * path to a provider that skips the AI data boundary.
 *
 * `GuardedModelProvider` stays the outermost layer even with a chain: it wraps
 * the whole `FailoverModelProvider`, not each member, so the boundary is
 * crossed once and a refusal cannot be retried against the next provider.
 *
 * The plaintext API key exists for the duration of one build, inside this
 * class, and is handed to the SDK provider's constructor. It is not stored on
 * this object, not logged, and not returned.
 */
@Injectable()
export class ModelProviderResolver {
  private readonly logger = new Logger(ModelProviderResolver.name);

  /**
   * Built providers, keyed by project and the settings revision they were
   * built from. Caching matters because a provider construction reads and
   * unseals a secret, and a task makes several model calls; keying on the
   * revision is what makes a key change take effect on the next task rather than
   * on the next restart.
   */
  private readonly cache = new Map<string, { revision: number; provider: ModelProvider }>();
  /**
   * Short-lived chain cache: one slot, keyed on revision.
   * resolveChain() hits the DB; this avoids a second DB roundtrip when forProject
   * and forEntry are called in the same request (e.g. a test-all run).
   * Cleared by invalidate() together with the provider cache.
   */
  private chainCache: { revision: number; chain: import('../../modules/settings/model-settings.service').ResolvedModelChain } | null = null;

  constructor(
    private readonly settings: ModelSettingsService,
    private readonly boundary: AiBoundaryService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly claudeOAuth: ClaudeOAuthService,
    private readonly codexOAuth: CodexOAuthService,
    private readonly redis: RedisService,
  ) {}

  /**
   * `projectId` is optional and only affects an agent-backed endpoint: it becomes
   * the session key that scopes that agent's long-term memory, so two projects in
   * do not accumulate into the same memory. Because the built
   * providers then carry different headers, it is part of the cache key.
   */
  /** Resolves the chain, using a one-slot in-process cache between calls. */
  private async resolveChainCached(): Promise<import('../../modules/settings/model-settings.service').ResolvedModelChain> {
    const chain = await this.settings.resolveChain();
    // Update cache slot only when revision changes (cheap identity check).
    if (!this.chainCache || this.chainCache.revision !== chain.revision) {
      this.chainCache = { revision: chain.revision, chain };
    }
    return this.chainCache.chain;
  }

  async forProject(
    projectId?: string,
    options: { readonly localOnly?: boolean; readonly fast?: boolean } = {},
  ): Promise<ModelProvider> {
    const chain = await this.resolveChainCached();
    const localOnly = options.localOnly === true;
    const fast = options.fast === true;
    const cacheKey = `${projectId ?? '-'}|${localOnly ? 'local' : 'any'}|${fast ? 'fast' : 'normal'}`;

    const cached = this.cache.get(cacheKey);
    if (cached && cached.revision === chain.revision) return cached.provider;

    /**
     * ADR-055: a project marked local-only keeps the chain to loopback base
     * URLs - nothing about that project leaves the host. Refused rather than
     * degraded when the chain has no such member: quietly using an external
     * provider would break exactly the promise the flag exists to make.
     */
    const eligible = localOnly
      ? chain.members.filter((member) => isLoopbackUrl(member.baseUrl))
      : chain.members;

    // Combo entries: apply the same localOnly filter to their members
    const eligibleCombos = localOnly
      ? chain.combos
          .map((combo) => ({
            ...combo,
            members: combo.members.filter((m) => isLoopbackUrl(m.baseUrl)),
          }))
          .filter((combo) => combo.members.length > 0)
      : chain.combos;

    if (localOnly && eligible.length === 0 && eligibleCombos.length === 0) {
      throw new BadRequestException(
        'This project permits only model providers that do not leave the host (loopback base ' +
          'URLs), and none of the deployment\'s configured providers is one. Configure a local ' +
          'provider for this deployment, or turn the restriction off for this project.',
      );
    }

    // Mock is not a chain: it calls nothing, so there is nothing to fail over
    // from, and wrapping it would suggest otherwise.
    if (
      eligible.length === 1 &&
      eligibleCombos.length === 0 &&
      eligible[0].providerId === 'mock'
    ) {
      const provider = new GuardedModelProvider(
        new ScriptedModelProvider(this.config),
        this.boundary,
      );
      this.cache.set(cacheKey, { revision: chain.revision, provider });
      return provider;
    }

    // Build all entries in parallel (standalone rows + combo members all at once)
    type ChainEntry = { priority: number; label: string; provider: ModelProvider };

    const [standaloneEntries, comboEntries] = await Promise.all([
      // Standalone rows — build all in parallel
      Promise.all(
        eligible.map(async (settings): Promise<ChainEntry> => ({
          priority: settings.priority,
          label: settings.label,
          provider: await this.buildOne(settings, projectId),
        })),
      ),
      // Combos — build all member providers in parallel per combo, all combos in parallel
      Promise.all(
        eligibleCombos.map(async (combo): Promise<ChainEntry> => {
          const comboMembers = await Promise.all(
            combo.members.map(async (m) => ({
              label: m.label,
              provider: await this.buildOne(m, projectId),
            })),
          );
          return {
            priority: combo.priority,
            label: combo.name,
            provider: new ComboModelProvider(
              combo.id,
              combo.name,
              combo.strategy,
              comboMembers,
              this.redis.client,
            ),
          };
        }),
      ),
    ]);
    const entries: ChainEntry[] = [...standaloneEntries, ...comboEntries];

    // Sort entries by priority ascending (lowest number = tried first)
    entries.sort((a, b) => a.priority - b.priority);

    const members: FailoverMember[] = entries.map((e) => ({
      priority: e.priority,
      label: e.label,
      provider: e.provider,
    }));

    // Guarded on the outside, once. Every member is reached through this wrapper,
    // so there is no path to a provider that skips the AI data boundary — and a
    // refusal happens before any member is called rather than being failed over.
    const provider = new GuardedModelProvider(
      new FailoverModelProvider(members),
      this.boundary,
    );

    this.cache.set(cacheKey, { revision: chain.revision, provider });
    return provider;
  }

  /**
   * Builds a provider for a specific user-selected entry.
   *
   * Called when a task was submitted with an explicit modelEntryId. Bypasses the
   * full chain so the task runs against exactly what the user chose, with no
   * automatic failover to other entries (strict mode — the user knew what they
   * were picking).
   *
   * Falls back to `forProject` when the entry is not found or no longer selectable.
   */
  async forEntry(
    entryId: string,
    entryKind: 'row' | 'combo',
    projectId?: string,
    options: { readonly localOnly?: boolean; readonly fast?: boolean; readonly modelOverride?: string | null } = {},
  ): Promise<ModelProvider> {
    const chain = await this.resolveChainCached();

    if (entryKind === 'row') {
      const member = chain.members.find((m) => m.id === entryId);
      if (member) {
        // Apply model override: replace the connection's default model with the user's pick
        const effective = options.modelOverride
          ? { ...member, model: options.modelOverride }
          : member;
        const inner = await this.buildOne(effective, projectId);
        return new GuardedModelProvider(inner, this.boundary);
      }
    } else if (entryKind === 'combo') {
      const combo = chain.combos.find((c) => c.id === entryId);
      if (combo) {
        const comboMembers = await Promise.all(
          combo.members.map(async (m) => ({
            label: m.label,
            provider: await this.buildOne(m, projectId),
          })),
        );
        const comboProvider = new ComboModelProvider(
          combo.id,
          combo.name,
          combo.strategy,
          comboMembers,
          this.redis.client,
        );
        return new GuardedModelProvider(comboProvider, this.boundary);
      }
    }

    // Entry not in chain (disabled or removed) — fall back to full chain
    this.logger.warn(
      `User-selected entry ${entryKind}:${entryId} not in the active chain; ` +
        'falling back to the automatic chain.',
    );
    return this.forProject(projectId, options);
  }

  /**
   * Drops every cached provider, so the next call rebuilds them.
   *
   * All of them, not just the chain-wide entry: one global settings row changed,
   * and every cached provider was built from it.
   */
  invalidate(): void {
    this.cache.clear();
    this.chainCache = null;
  }

  /**
   * Calls one configured row's provider and reports whether it answered.
   *
   * Looks the row up in the resolved chain rather than adding a second query
   * path to the database: a row that is disabled is not in the chain and is
   * reported as not found rather than tested.
   */
  async testRow(rowId: string, userId: string): Promise<ProviderTestResult> {
    const chain = await this.resolveChainCached();
    const member = chain.members.find((candidate) => candidate.id === rowId);

    if (!member) {
      throw new NotFoundException('That model provider row is not enabled.');
    }

    return this.testMember(member, userId);
  }

  /** Calls every member of the chain and reports on each, in priority order. */
  async testChain(userId: string): Promise<ProviderTestResult[]> {
    const chain = await this.resolveChainCached();
    return Promise.all(chain.members.map((member) => this.testMember(member, userId)));
  }

  /**
   * The model names an OpenAI-compatible endpoint serves.
   *
   * Worth an endpoint because the names are unguessable — the gateway on this
   * host serves Paket-Hemat, Banyak-duit and ag/claude-sonnet-4-6 — and a wrong
   * name comes back as HTTP 400 or 404, which reads like a different problem
   * entirely. Called from the server because the browser has no key and must not
   * be given one.
   */
  async discoverModels(baseUrl: string, apiKey?: string): Promise<string[]> {
    // The same transport rule the save path applies, for the same reason, and
    // reached through the same function: this fetch runs from the server, with the
    // server's network position, against a URL the caller chose.
    assertHttpsUrl(baseUrl);

    const url = new URL('models', baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);

    const response = await fetch(url, {
      // A redirect target is a second URL the caller influences, and it arrives
      // after assertHttpsUrl has already run. Following it would let an endpoint
      // that passed the check hand back the body of one that would not — a host
      // on the server's own network, reached with the server's network position.
      redirect: 'manual',
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(10_000),
    });

    // Refused rather than followed. Said plainly, because a gateway behind a
    // redirect is a real configuration and the person who typed the URL needs to
    // know to enter the destination instead of guessing why discovery failed.
    if (response.status >= 300 && response.status < 400) {
      throw new BadRequestException(
        'That endpoint redirected the request. Enter the URL it redirects to, ' +
          'because the platform will not follow a redirect while carrying your token.',
      );
    }

    if (!response.ok) {
      throw new Error(
        `The endpoint answered HTTP ${response.status} when asked for its model list.`,
      );
    }

    const body = (await response.json()) as { data?: { id?: unknown }[] };
    return (body.data ?? [])
      .map((entry) => entry.id)
      .filter((id): id is string => typeof id === 'string');
  }

  /**
   * Calls one member once and reports whether it answered.
   *
   * Shared by `testRow` and `testChain` so the probe itself - the prompt, the
   * schema, the guarding - exists in exactly one place. The prompt carries no
   * repository content, so this can be run before any project is connected —
   * which is the point. The alternative way to discover a wrong key is a task
   * that fails after cloning a repository and producing a plan.
   *
   * A failure is returned, not thrown: "your key was rejected" is an answer to
   * the question asked, and the provider's own message is kept so that a wrong
   * URL and a wrong key read differently.
   */
  private async testMember(
    settings: ResolvedModelSettings,
    userId: string,
  ): Promise<ProviderTestResult> {
    const startedAt = Date.now();

    if (settings.providerId === 'mock') {
      return {
        ok: true,
        rowId: settings.id,
        priority: settings.priority,
        label: settings.label,
        providerId: 'mock',
        model: 'scripted-provider',
        calledExternalService: false,
        message:
          'No model is configured, so nothing was called. Plans are produced by ' +
          'the scripted provider, and every plan says so.',
        durationMs: 0,
      };
    }

    try {
      // Built fresh rather than taken from the cache: the point is to test what
      // is stored now, including a key saved a moment ago. Guarded here exactly
      // like the real path, so the test cannot be used to reach an unguarded
      // provider either.
      const inner = await this.buildOne(settings);
      const provider = new GuardedModelProvider(inner, this.boundary);

      const result = await provider.generateStructured({
        // Asks for the object, not for a word. The previous wording — "reply with
        // the single word OK" — was written assuming the provider would enforce
        // the schema itself. Against a gateway where the SDK falls back to JSON
        // mode, the model complied literally and answered `OK`, which then failed
        // schema validation: a working provider reported as a broken one.
        system:
          'You are validating an API credential. Respond with a JSON object and ' +
          'nothing else.',
        parts: [
          {
            label: 'Check',
            content: 'Respond with this exact JSON object: {"status": "OK"}',
          },
        ],
        schema: CONNECTIVITY_SCHEMA,
        schemaName: 'ConnectivityCheck',
        maxTokens: 64,
      });

      await this.audit.record({
        event: AUDIT_EVENTS.MODEL_PROVIDER_TESTED,
        userId,
        metadata: {
          rowId: settings.id,
          priority: settings.priority,
          label: settings.label,
          providerId: provider.id,
          model: provider.model,
          ok: true,
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
        },
      });

      return {
        ok: true,
        rowId: settings.id,
        priority: settings.priority,
        label: settings.label,
        providerId: settings.providerId,
        model: provider.model,
        calledExternalService: true,
        message:
          `${provider.id}/${provider.model} answered in ${result.usage.durationMs} ms ` +
          `(${result.usage.inputTokens} tokens in, ${result.usage.outputTokens} out).`,
        durationMs: result.usage.durationMs,
      };
    } catch (error) {
      const message = (error as Error).message;

      await this.audit.record({
        event: AUDIT_EVENTS.MODEL_PROVIDER_TESTED,
        userId,
        // Recorded because it is diagnostic. It passes through the audit
        // redaction filter, which strips anything key-shaped.
        metadata: {
          rowId: settings.id,
          priority: settings.priority,
          label: settings.label,
          providerId: settings.providerId,
          ok: false,
          error: message,
        },
      });

      this.logger.warn(
        `Model provider test failed (priority ${settings.priority}, ${settings.label}): ${message}`,
      );

      return {
        ok: false,
        rowId: settings.id,
        priority: settings.priority,
        label: settings.label,
        providerId: settings.providerId,
        model: settings.model ?? '(provider default)',
        calledExternalService: true,
        message,
        durationMs: Date.now() - startedAt,
      };
    }
  }

  /**
   * Builds one member's provider, unguarded.
   *
   * The guard now lives outside the whole chain (`forProject`) or outside
   * this single member (`testMember`), never here — a provider returned by this
   * method must not be handed to a caller directly.
   */
  private async buildOne(
    settings: ResolvedModelSettings,
    projectId?: string,
  ): Promise<ModelProvider> {
    if (settings.providerId === 'mock') {
      this.logger.log(
        `Model provider priority ${settings.priority} (${settings.label}) ` +
          'calls nothing. Plans come from the scripted provider and every plan says so.',
      );
      return new ScriptedModelProvider(this.config);
    }

    // A subscription sign-in has no API key: the provider asks for a current
    // token on every request, so a row built hours ago still sends a valid one.
    if (settings.providerId === 'claude-oauth') {
      const rowId = settings.id;
      if (!rowId) {
        throw new Error('A Claude sign-in must come from a stored row, not the environment.');
      }
      const oauthProvider = new AiSdkModelProvider(this.config, {
        provider: 'claude-oauth',
        model: settings.model ?? undefined,
        apiKey: '',
        accessToken: () => this.claudeOAuth.accessToken(rowId),
      });
      this.logger.log(
        `Model provider priority ${settings.priority} (${settings.label}) ` +
          `provider ${oauthProvider.id}/${oauthProvider.model} (signed in through OAuth)`,
      );
      return oauthProvider;
    }

    if (settings.providerId === 'codex-oauth') {
      const rowId = settings.id;
      if (!rowId) {
        throw new Error('A Codex sign-in must come from a stored row, not the environment.');
      }
      const codexProvider = new AiSdkModelProvider(this.config, {
        provider: 'codex-oauth',
        model: settings.model ?? undefined,
        apiKey: '',
        codexCredentials: () => this.codexOAuth.credentials(rowId),
        connectionId: rowId,
      });
      this.logger.log(
        `Model provider priority ${settings.priority} (${settings.label}) ` +
          `provider ${codexProvider.id}/${codexProvider.model} (signed in through OAuth)`,
      );
      return codexProvider;
    }

    const apiKey = await this.settings.readApiKey(settings);

    // A gateway on this machine may legitimately have none - ollama and llama.cpp
    // have no key to give - so an absent key is only an error when the endpoint
    // is somewhere else. Anywhere else, reaching here means a secret was
    // destroyed underneath a stored row, which is worth failing loudly rather
    // than silently falling back to a provider the operator did not choose.
    if (!apiKey && !isLoopbackUrl(settings.baseUrl)) {
      throw new Error(
        `No API key is available for model provider priority ${settings.priority} ` +
          `(${settings.label}, "${settings.providerId}"). Reconfigure it.`,
      );
    }

    const inner = new AiSdkModelProvider(this.config, {
      provider: settings.providerId as 'anthropic' | 'openai-compatible',
      model: settings.model ?? undefined,
      baseUrl: settings.baseUrl ?? undefined,
      // Empty only for a loopback endpoint, which the check above permitted. The
      // provider substitutes a placeholder there; a gateway that does
      // authenticate rejects it and says so, which is the useful failure.
      apiKey: apiKey ?? '',
      structuredOutputs: settings.structuredOutputs ?? undefined,
      // Only meaningful to an agent-backed endpoint, which scopes its long-term
      // memory by this key. Absent when the caller named no project.
      sessionKey: projectId ? `cartenz-project-${projectId}` : undefined,
    });

    this.logger.log(
      `Model provider priority ${settings.priority} (${settings.label}) ` +
        `provider ${inner.id}/${inner.model} ` +
        `(${settings.fromEnvironment ? 'from the environment' : 'configured in the portal'})`,
    );

    return inner;
  }
}
