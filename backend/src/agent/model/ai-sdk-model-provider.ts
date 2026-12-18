import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import {
  asSchema,
  defaultSettingsMiddleware,
  generateObject,
  generateText,
  jsonSchema,
  NoObjectGeneratedError,
  stepCountIs,
  tool,
  wrapLanguageModel,
} from 'ai';
import type { LanguageModel } from 'ai';
import type { AppConfig } from '../../core/config/configuration';
import { isLoopbackUrl } from '../../core/enums';
import {
  applyClaudeIdentityHeaders,
  withClaudeIdentity,
} from '../../modules/settings/oauth/claude-oauth-identity';
import { CLAUDE_OAUTH_DEFAULT_MODEL } from '../../modules/settings/oauth/claude-oauth';
import { CODEX_OAUTH_DEFAULT_MODEL } from '../../modules/settings/oauth/codex-oauth';
import {
  CODEX_CALL_TIMEOUT_MS,
  applyCodexIdentityHeaders,
  collapseCodexStream,
  shapeCodexBody,
} from '../../modules/settings/oauth/codex-transport';
import { assemblePrompt, } from './prompt-assembly';
import {
  ModelProviderError,
  type ModelProvider,
  type ModelResult,
  type PromptPart,
  type StructuredRequest,
  type ToolLoopOutcome,
  type ToolLoopRequest,
} from './model-provider.interface';

/**
 * The Vercel AI SDK provider (ADR-03, ADR-020).
 *
 * The SDK is the only vendor-specific thing in the codebase, and it is confined
 * to this file. Two bindings are supported: a hosted provider, and any
 * OpenAI-compatible endpoint - which is what serves a customer who forbids
 * external AI, since a self-hosted open-weight model behind that interface needs
 * no other change.
 *
 * This class is never bound directly. `ModelModule` wraps it in
 * `GuardedModelProvider`, so no content reaches the SDK without passing the AI
 * data boundary first.
 */
/**
 * The provider details this class needs, independent of where they came from.
 *
 * Introduced so an organisation's stored configuration can build a provider
 * without pretending to be an AppConfig (ADR-023). The environment remains the
 * default, which is what the second constructor argument being optional means.
 */
export interface ModelProviderSettings {
  readonly provider: 'anthropic' | 'openai-compatible' | 'claude-oauth' | 'codex-oauth';
  readonly model?: string;
  readonly baseUrl?: string;
  readonly apiKey: string;
  /**
   * For `claude-oauth` only: returns a current access token. Called on every
   * request rather than once, because a subscription token lasts hours and the
   * provider is cached for longer than that.
   */
  readonly accessToken?: () => Promise<string>;
  /**
   * For `codex-oauth` only: returns a current access token and the ChatGPT account
   * it belongs to. Called on every request, for the same reason as `accessToken`.
   */
  readonly codexCredentials?: () => Promise<{ accessToken: string; accountId?: string }>;
  /**
   * The stored connection's own id. Codex uses it as the session identifier and
   * prompt-cache key, so repeated calls from one connection share a cache.
   */
  readonly connectionId?: string;
  /**
   * Whether the endpoint enforces a JSON schema itself (json_schema). False for
   * DeepSeek, which only accepts json_object. Falls back to the environment's
   * AI_STRUCTURED_OUTPUTS when unset, so a portal-configured organisation follows
   * the deployment default unless it says otherwise.
   */
  readonly structuredOutputs?: boolean;
  /**
   * Scopes an agent-backed endpoint's long-term memory, sent as
   * X-Hermes-Session-Key / X-Hermes-Session-Id. An agent that keeps state across
   * calls accumulates what it learns under this key; an ordinary model endpoint
   * does not read these headers and is unaffected.
   */
  readonly sessionKey?: string;
}

export class AiSdkModelProvider implements ModelProvider {
  private readonly logger = new Logger(AiSdkModelProvider.name);
  private readonly language: LanguageModel;

  /**
   * True when no key was configured and a loopback placeholder was sent instead.
   *
   * Kept so a 401 can distinguish "your key was refused" from "there was no key
   * to send". They read identically otherwise, and the second is the common case
   * on a host running 9router or Hermes, which authenticate — unlike ollama and
   * llama.cpp, for which a keyless row is correct.
   */
  private usingPlaceholderKey = false;

  /**
   * True when this endpoint is asked for JSON without a schema (`json_object`).
   *
   * Set for an OpenAI-compatible endpoint with structured outputs off, which is
   * the mode DeepSeek and an agent-backed endpoint are configured in. It changes
   * what generateStructured has to say for itself: in `json_schema` mode the
   * endpoint is told the shape, in `json_object` mode nobody has told it
   * anything, so the prompt must.
   */
  private jsonObjectMode = false;

  readonly id: string;
  readonly model: string;
  readonly callsExternalService = true;

  constructor(
    private readonly config: AppConfig,
    settings?: ModelProviderSettings,
  ) {
    const effective: ModelProviderSettings = settings ?? {
      // Narrowed by the caller: ModelModule builds this class only when the
      // configured provider is not "mock".
      provider: config.ai.provider as 'anthropic' | 'openai-compatible',
      model: config.ai.model,
      baseUrl: config.ai.baseUrl,
      apiKey: config.ai.apiKey ?? '',
    };

    this.id = effective.provider;

    const model = effective.model?.trim() || defaultModelFor(effective.provider);
    if (!model) {
      throw new ModelProviderError(
        effective.provider,
        'An OpenAI-compatible endpoint needs a model name: the setting describes a wire ' +
          'format, not a vendor, so there is nothing sensible to default to. DeepSeek uses ' +
          'deepseek-chat, OpenAI gpt-4o-mini, Groq llama-3.3-70b-versatile.',
        false,
      );
    }

    this.model = model;
    this.language = this.resolveModel({ ...effective, model: this.model });
  }

  /**
   * The Codex endpoint takes no temperature (its models reason, and the transport
   * drops the field). Leaving it out here stops the SDK warning about it on every
   * call.
   */
  private temperatureSetting(): { temperature?: number } {
    return this.id === 'codex-oauth' ? {} : { temperature: this.config.ai.temperature };
  }

  private resolveModel(settings: ModelProviderSettings & { model: string }): LanguageModel {
    if (settings.provider === 'claude-oauth') {
      const currentToken = settings.accessToken;
      if (!currentToken) {
        throw new ModelProviderError(
          settings.provider,
          'This Claude connection has no sign-in attached. Connect the account again in Settings.',
        );
      }

      const anthropic = createAnthropic({
        // The SDK insists on a credential at construction. This value is never
        // sent: the fetch below replaces the header with a fresh token.
        authToken: 'replaced-per-request',
        fetch: async (input, init) => {
          const headers = new Headers(init?.headers);
          headers.delete('x-api-key');
          headers.set('authorization', `Bearer ${await currentToken()}`);
          applyClaudeIdentityHeaders(headers);
          const body = typeof init?.body === 'string' ? withClaudeIdentity(init.body) : init?.body;
          return fetch(input, { ...init, headers, body });
        },
      });
      return anthropic(settings.model);
    }

    if (settings.provider === 'codex-oauth') {
      const credentials = settings.codexCredentials;
      if (!credentials) {
        throw new ModelProviderError(
          settings.provider,
          'This Codex connection has no sign-in attached. Connect the account again in AI providers.',
        );
      }
      const sessionKey = settings.connectionId ?? 'cartenz';

      const openai = createOpenAI({
        // Required at construction and never sent: the fetch below replaces it.
        apiKey: 'replaced-per-request',
        baseURL: 'https://chatgpt.com/backend-api/codex',
        fetch: async (input, init) => {
          const { accessToken, accountId } = await credentials();
          const headers = new Headers(init?.headers);
          headers.set('authorization', `Bearer ${accessToken}`);
          applyCodexIdentityHeaders(headers, { accountId, sessionKey });
          const body =
            typeof init?.body === 'string' ? shapeCodexBody(init.body, sessionKey) : init?.body;

          // The call is held open while the stream is read, so it needs a limit of
          // its own as well as the caller's.
          const limit = AbortSignal.timeout(CODEX_CALL_TIMEOUT_MS);
          const signal = init?.signal ? AbortSignal.any([init.signal, limit]) : limit;

          const response = await fetch(input, { ...init, headers, body, signal });
          return collapseCodexStream(response);
        },
      });
      // The Responses API, not chat completions: it is the only one the endpoint serves.
      //
      // The endpoint stores nothing, and the SDK has to be told so. Left to its
      // default it assumes the server remembers earlier steps and refers to them
      // by id, which the transport has to strip; the encrypted reasoning the model
      // produced is then lost between the steps of a tool loop. With `store: false`
      // the SDK sends the reasoning back itself.
      return wrapLanguageModel({
        model: openai.responses(settings.model),
        middleware: defaultSettingsMiddleware({
          settings: { providerOptions: { openai: { store: false } } },
        }),
      });
    }

    // A gateway on this machine may have no key to give. The SDK still wants a
    // string, so it gets a placeholder that never leaves the loopback interface;
    // a gateway that does authenticate will reject it and say so, which is a
    // better failure than refusing to start.
    const local = isLoopbackUrl(settings.baseUrl);
    const apiKey = settings.apiKey || (local ? 'not-required-for-a-local-gateway' : '');
    this.usingPlaceholderKey = !settings.apiKey && local;

    if (!apiKey) {
      throw new ModelProviderError(
        settings.provider,
        `No API key is set for "${settings.provider}". Configure one in the ` +
          'settings, set AI_API_KEY, or choose the mock provider to ' +
          'run without calling a model.',
      );
    }

    if (settings.provider === 'anthropic') {
      const anthropic = createAnthropic({
        apiKey,
        ...(settings.baseUrl ? { baseURL: settings.baseUrl } : {}),
      });
      return anthropic(settings.model);
    }

    if (!settings.baseUrl) {
      throw new ModelProviderError(
        settings.provider,
        'An openai-compatible provider needs a base URL, for example ' +
          'https://api.openai.com/v1.',
      );
    }

    const structuredOutputsEnabled =
      settings.structuredOutputs ?? this.config.ai.structuredOutputs;
    this.jsonObjectMode = !structuredOutputsEnabled;

    const compatible = createOpenAICompatible({
      name: 'linkederp-self-hosted',
      apiKey,
      baseURL: settings.baseUrl,
      /**
       * Ask the endpoint to enforce the plan's JSON schema when it can
       * (Claude, OpenAI), because a plan is a structured value and the SDK's
       * prompt-only fallback was unreliable against a schema this large.
       *
       * DeepSeek cannot: its API rejects `response_format: json_schema` and
       * accepts only `json_object`, so a deployment pointed at DeepSeek sets
       * AI_STRUCTURED_OUTPUTS=false and the schema is enforced by the SDK's own
       * validation instead. Setting it true against a model that refuses it
       * fails loudly on the first task, which is the honest failure.
       */
      supportsStructuredOutputs: structuredOutputsEnabled,
      /**
       * Scopes an agent-backed endpoint's memory to the caller's session key.
       * An ordinary model endpoint ignores unknown headers, so this is inert
       * everywhere else and is only sent when a key was supplied.
       */
      ...(settings.sessionKey
        ? {
            headers: {
              'X-Hermes-Session-Key': settings.sessionKey,
              'X-Hermes-Session-Id': settings.sessionKey,
            },
          }
        : {}),
      transformRequestBody: structuredOutputsEnabled
        ? withExplicitStream
        : withJsonObjectMode,
    });
    return compatible(settings.model);
  }

  /**
   * Builds the SDK call's message input from prompt parts (ADR-042).
   *
   * With no image attachment this returns `{ prompt: <text> }` exactly as
   * before — the text-only path is byte-for-byte unchanged, so every existing
   * task produces the same request. When one or more parts carry an image, it
   * returns a single user `message` whose content is the assembled text followed
   * by one image block per attachment, which both the Anthropic and
   * OpenAI-compatible bindings accept and a multimodal model can see.
   *
   * The image bytes are the operator's own pasted input (ADR-042 point 5), the
   * same trust class as the prompt; they are not repository egress and do not
   * pass the text data boundary.
   */
  private buildInput(
    parts: readonly PromptPart[],
    nonce: string,
  ):
    | { prompt: string }
    | { messages: { role: 'user'; content: unknown[] }[] } {
    const prompt = assemblePrompt(parts, nonce);
    const images = parts.filter(
      (part): part is PromptPart & { image: NonNullable<PromptPart['image']> } =>
        part.image !== undefined,
    );

    if (images.length === 0) {
      return { prompt: prompt.text };
    }

    const content: unknown[] = [{ type: 'text', text: prompt.text }];
    for (const part of images) {
      content.push({
        type: 'image',
        image: `data:${part.image.mimeType};base64,${part.image.base64}`,
      });
    }

    return { messages: [{ role: 'user', content }] };
  }

  async generateStructured<T>(request: StructuredRequest<T>): Promise<ModelResult<T>> {
    const nonce = randomUUID().slice(0, 8);
    const input = this.buildInput(request.parts, nonce);
    const startedAt = Date.now();

    /**
     * In `json_object` mode the schema never reaches the endpoint, so the prompt
     * carries it (ADR-023). Two things depend on this and both were failing:
     *
     * - DeepSeek refuses `response_format: json_object` outright unless the
     *   prompt contains the word "json", answering HTTP 400 "Prompt must contain
     *   the word 'json' in some form". Nothing in the planning prompts said it,
     *   so every DeepSeek plan failed, and a 400 does not fail over.
     * - An agent-backed endpoint is not told the shape by anything else and
     *   replies in prose, which cannot be parsed into a plan.
     *
     * In `json_schema` mode this is not added: the endpoint has the schema and
     * enforces it, and repeating it would only spend tokens.
     */
    const system = this.jsonObjectMode
      ? `${request.system}\n\n${await jsonObjectInstruction(request.schema, request.schemaName)}`
      : request.system;

    /**
     * The schema is passed opaquely and the result asserted back.
     *
     * generateObject infers its return type from the schema, and the plan schema
     * is nested deeply enough that TypeScript gives up (TS2589). Only the
     * compile-time inference is lost: the SDK still validates the model's output
     * against the schema at runtime, which is where it matters, and the caller's
     * own type comes from StructuredRequest<T>.
     */
    const options = {
      model: this.language,
      system,
      ...input,
      schema: request.schema,
      schemaName: request.schemaName,
      ...this.temperatureSetting(),
      maxOutputTokens: request.maxTokens ?? this.config.ai.maxOutputTokens,
      abortSignal: AbortSignal.timeout(this.config.ai.requestTimeoutMs),
      /**
       * Recovers the object from an endpoint that answered with one and said
       * something either side of it — a sentence of introduction, a markdown
       * fence, a closing offer to help. An agent-backed endpoint does this even
       * when told not to, and the SDK parses the whole response or nothing.
       *
       * It only ever narrows the text to a JSON object it found: the schema is
       * still validated afterwards, so this cannot turn a wrong answer into an
       * accepted one.
       */
      experimental_repairText: async ({ text }: { text: string }) => extractJsonObject(text),
    };

    // Retries only for NoObjectGeneratedError: the model answered but the SDK
    // could not validate the JSON against the schema. At temperature 0 a single
    // miss is usually a one-off — the same request against the same gateway has
    // come back clean on the very next attempt in testing — but the deployment's
    // cheap round-robin backends answer an empty object often enough that two
    // attempts still exhausted, failing a task that a third would have passed.
    // Every other failure (a rejected key, a missing model, a timeout) is not
    // this and fails on the first try, as before.
    //
    // A retry is not a reroll of the same question. At temperature 0 the same
    // request tends to produce the same bad answer, which is why three identical
    // attempts still exhausted against these endpoints. Each retry after the
    // first carries what was actually wrong — the text the model sent, truncated
    // — and tells it to emit one JSON object and nothing else. The schema is
    // restated by jsonObjectInstruction in every attempt; what changes is that
    // the model is told its previous answer was unusable.
    const maxAttempts = this.config.ai.structuredMaxAttempts;
    let lastText = '';

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const attemptInput =
        attempt === 1
          ? input
          : this.buildInput(
              [
                ...request.parts,
                {
                  label: 'Your previous answer was not usable',
                  untrusted: false,
                  content:
                    'Your previous reply could not be parsed as the JSON object this ' +
                    'request requires, so the task has not started. ' +
                    (lastText
                      ? `What you sent began: ${lastText.slice(0, 400)}\n\n`
                      : 'You sent nothing. ') +
                    'Reply now with ONE JSON object that matches the required shape ' +
                    'exactly. No prose before or after it, no markdown fence, no ' +
                    'partial object, and every required field present.',
                },
              ],
              randomUUID().slice(0, 8),
            );

      try {
        // The cast is on the argument rather than the schema field: narrowing the
        // field alone makes TypeScript select a different overload and reject the
        // whole call.
        const result = (await generateObject({
          ...options,
          ...attemptInput,
        } as never)) as unknown as {
          object: unknown;
          usage?: { inputTokens?: number; outputTokens?: number };
        };

        return {
          value: result.object as T,
          usage: {
            inputTokens: result.usage?.inputTokens ?? 0,
            outputTokens: result.usage?.outputTokens ?? 0,
            durationMs: Date.now() - startedAt,
          },
          boundaryFindings: [],
          redactionCount: 0,
          steps: 1,
        };
      } catch (error) {
        const canRetry = attempt < maxAttempts && NoObjectGeneratedError.isInstance(error);
        if (!canRetry) throw this.toProviderError(error);
        lastText = NoObjectGeneratedError.isInstance(error) ? (error.text ?? '') : '';
        this.logger.warn(
          `${this.id}/${this.model} produced a response that did not match the schema; ` +
            `retrying (attempt ${attempt + 1}/${maxAttempts})`,
        );
      }
    }

    // Unreachable: the loop always returns or throws.
    throw new ModelProviderError(this.id, `${this.id} rejected the request.`, false);
  }

  async runToolLoop(request: ToolLoopRequest): Promise<ModelResult<ToolLoopOutcome>> {
    const nonce = randomUUID().slice(0, 8);
    const input = this.buildInput(request.parts, nonce);
    const startedAt = Date.now();

    let toolCalls = 0;
    let haltReason: string | undefined;

    /**
     * The SDK's tools are thin adapters over the executor the agent supplied.
     * They decide nothing: whether a call may run is the permission validator's
     * answer, reached through `request.execute`.
     */
    const tools = Object.fromEntries(
      request.tools.map((definition) => [
        definition.name,
        tool({
          description: definition.description,
          inputSchema: jsonSchema(definition.parameters),
          execute: async (args: unknown) => {
            // The budget is enforced here rather than trusted to stepCountIs: a
            // single step can contain several tool calls.
            if (toolCalls >= request.maxToolCalls) {
              haltReason = `the tool-call budget of ${request.maxToolCalls} was exhausted`;
              return { error: haltReason };
            }

            toolCalls += 1;
            const outcome = await request.execute(
              definition.name,
              (args ?? {}) as Record<string, unknown>,
            );

            if (outcome.halt) {
              haltReason = outcome.haltReason ?? 'the platform halted the loop';
            }

            return outcome.result;
          },
        }),
      ]),
    );

    try {
      // The input is a union of { prompt } | { messages }; generateText accepts
      // either, but the union spread defeats its overload selection, so the
      // options are assembled and cast — the same accommodation generateObject
      // needs above. Only the compile-time shape is loosened; the SDK validates
      // the request at runtime.
      const textOptions = {
        model: this.language,
        system: request.system,
        ...input,
        tools,
        stopWhen: stepCountIs(request.maxSteps),
        /**
         * The last permitted step is answered without tools. Otherwise a loop
         * that is still exploring when the budget runs out ends on a tool call,
         * says nothing, and the whole run - every token of it - is reported as
         * "produced no answer". Withholding the tools on that one step makes the
         * model write up what it found, which is what a person wanted from a run
         * that read 29 things. Only when there is more than one step: a
         * single-step budget is a request for exactly one tool-capable turn.
         */
        ...(request.maxSteps > 1
          ? {
              prepareStep: ({ stepNumber }: { stepNumber: number }) =>
                stepNumber >= request.maxSteps - 1
                  ? {
                      toolChoice: 'none' as const,
                      // Told, not just deprived of tools: a model that does not
                      // know this is its last turn writes "I will check X next"
                      // and stops, which leaves the answer hanging. Stating what
                      // is still open is what lets the next message in the
                      // conversation pick the work up where this run ended.
                      system: `${request.system}\n\n${FINAL_STEP_INSTRUCTION}`,
                    }
                  : undefined,
            }
          : {}),
        ...this.temperatureSetting(),
        maxOutputTokens: request.maxTokens ?? this.config.ai.maxOutputTokens,
        abortSignal: AbortSignal.timeout(this.config.ai.requestTimeoutMs),
      };
      const result = await generateText(textOptions as never);

      const steps = result.steps?.length ?? 1;
      if (steps >= request.maxSteps && !haltReason) {
        haltReason = `the step budget of ${request.maxSteps} was exhausted`;
      }

      /**
       * An upstream that answers HTTP 200 with an empty closing message is not a
       * platform failure by any check above - no thrown error, no timeout, no
       * schema mismatch - so without this it is reported as a normal finish with
       * an empty `summary`. The caller (chat loop, implementation loop) then has
       * nothing to save or narrate and the task completes as if the model had
       * simply chosen not to answer. Observed against a gateway that load-balances
       * one model name across several upstreams: one of them returns
       * `content: ""` with a normal finish, so the same task succeeds or returns
       * nothing depending on which upstream the request landed on.
       *
       * Caught here, at the one place this provider's response is still in hand,
       * rather than by every caller re-deriving "empty is wrong" from a value
       * with no memory of why it is empty. Retryable and reported as a real
       * provider fault so `FailoverModelProvider` moves on to the next member of
       * the chain instead of the task completing with nothing.
       *
       * The condition is the FINAL step, not the whole run: a step that called a
       * tool and said nothing is normal, and the bug is a closing step that
       * neither called a tool nor produced text. A run halted for a budget or an
       * approval is exempt - it legitimately has nothing more to say.
       */
      const finalStep = result.steps?.at(-1);
      const finalStepWasEmpty =
        (finalStep?.toolCalls?.length ?? 0) === 0 && (result.text ?? '').trim().length === 0;

      if (!haltReason && finalStepWasEmpty) {
        throw new ModelProviderError(
          this.id,
          'The model returned an empty response with no tool calls and no halt reason ' +
            '(an upstream answered but said nothing).',
          true,
          undefined,
          false,
          this.model,
        );
      }

      /**
       * `totalUsage`, not `usage`: in AI SDK 6 `usage` is the LAST step's alone.
       * A tool loop re-sends the whole conversation on every step, so the last
       * step was a small fraction of what the run cost - a 12-step task was
       * recorded at about a tenth of the tokens the gateway billed, and the
       * numbers this platform reports about its own spending were the ones a
       * person would use to decide whether a change saved anything.
       */
      const usage = (result as { totalUsage?: typeof result.usage }).totalUsage ?? result.usage;

      return {
        value: { summary: result.text ?? '', toolCalls, haltReason },
        usage: {
          inputTokens: usage?.inputTokens ?? 0,
          outputTokens: usage?.outputTokens ?? 0,
          durationMs: Date.now() - startedAt,
        },
        boundaryFindings: [],
        redactionCount: 0,
        steps,
      };
    } catch (error) {
      throw this.toProviderError(error);
    }
  }

  /**
   * Maps an SDK failure to a domain error.
   *
   * The distinction that matters is retryable or not: a rate limit or a timeout
   * is worth another attempt, an invalid key or a refused request is not, and
   * retrying the latter wastes a task's budget to reach the same answer.
   */
  private toProviderError(error: unknown): ModelProviderError {
    /**
     * Already a domain error: re-wrapping it loses the `retryable` and
     * `schemaMismatch` flags that this class exists to carry, and those are
     * exactly what the failover chain reads to decide whether to move on. A
     * guard inside the loop that throws ModelProviderError has already said what
     * it meant; passing it through unchanged is what keeps that meaning.
     */
    if (error instanceof ModelProviderError) return error;

    const message = error instanceof Error ? error.message : String(error);
    const name = error instanceof Error ? error.name : '';
    const status = readStatusCode(error);

    const retryable =
      name === 'TimeoutError' ||
      status === 429 ||
      (status !== undefined && status >= 500) ||
      /rate.?limit|overloaded|ECONNRESET|ETIMEDOUT/i.test(message);

    this.logger.error(
      `${this.id}/${this.model} failed${retryable ? ' (retryable)' : ''}` +
        `${status ? ` [HTTP ${status}]` : ''}: ${message}`,
    );

    return new ModelProviderError(
      this.id,
      this.explain(status, retryable, error),
      retryable,
      status,
      NoObjectGeneratedError.isInstance(error) || name === 'ZodError',
      this.model,
    );
  }

  /**
   * Turns a provider failure into something a person can act on.
   *
   * The prompt is never quoted: it has been through the AI data boundary but is
   * still the customer's source code. What is quoted is the provider's own error
   * *message* - "Model Not Exist", "Authentication Fails" - which is a fact about
   * the configuration and contains nothing of the request.
   *
   * This distinction is why the previous version was replaced. It suppressed
   * everything, and so reported a wrong model name, an expired key and an
   * unsupported feature identically as "the provider rejected the request",
   * which is true and useless.
   */
  private explain(status: number | undefined, retryable: boolean, error: unknown): string {
    const detail = readProviderMessage(error);
    const suffix = detail ? ` The provider said: ${detail}` : '';

    if (retryable) {
      return status === 429
        ? `${this.id} rate limited the request.${suffix}`
        : `${this.id} was unavailable.${suffix}`;
    }

    /**
     * The model answered; the platform could not accept the answer. Neither
     * sentence below is true of it: this is not a rejected request and not a
     * rejected key, and the failure report said exactly that — "Priority 1
     * (deepseek): openai-compatible rejected the request" — while the log line
     * directly above said "No object generated: could not parse the response".
     * The person reading the failure was sent after a credential problem that
     * does not exist.
     *
     * By this point `error` is never already a ModelProviderError — the caller
     * returns one straight through before reaching here — so this checks the
     * SDK's own error type instead.
     */
    if (NoObjectGeneratedError.isInstance(error) || (error as Error)?.name === 'ZodError') {
      return (
        `${this.id} answered, but not in the JSON this platform needs for a plan` +
        `${detail ? ` (the provider said: ${detail})` : ''}.`
      );
    }

    switch (status) {
      case 401:
        return this.usingPlaceholderKey
          ? `${this.id} refused the request because no key is stored. A placeholder is ` +
            'sent for a local endpoint, and this gateway authenticates. Enter a token ' +
            `in the settings.${suffix}`
          : `${this.id} rejected the API key.${suffix}`;
      case 403:
        return `The API key was accepted but is not allowed to use ${this.model}.${suffix}`;
      case 402:
        return `The ${this.id} account has no credit remaining.${suffix}`;
      case 404:
        return (
          `${this.id} has no model called "${this.model}", or the base URL is wrong.` +
          `${suffix}`
        );
      case 400:
        return (
          `${this.id} refused the request as malformed. The usual causes are a model ` +
          `name that endpoint does not have, or a model that cannot return structured ` +
          `output - which this platform requires, because a plan is a structured value.` +
          `${suffix}`
        );
      default:
        return `${this.id} rejected the request${status ? ` (HTTP ${status})` : ''}.${suffix}`;
    }
  }
}

/** The HTTP status an SDK error carries, when it carries one. */
function readStatusCode(error: unknown): number | undefined {
  const candidate = (error as { statusCode?: unknown })?.statusCode;
  return typeof candidate === 'number' ? candidate : undefined;
}

/**
 * The provider's own error message, from the JSON body these APIs return.
 *
 * Bounded and single-line. OpenAI-compatible providers answer with
 * `{"error": {"message": "Model Not Exist"}}`, which names the problem and
 * nothing about the request that caused it.
 */
function readProviderMessage(error: unknown): string | null {
  const body = (error as { responseBody?: unknown })?.responseBody;
  if (typeof body !== 'string' || body.length === 0) return null;

  let text: string | null = null;
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown }; message?: unknown };
    const candidate = parsed.error?.message ?? parsed.message;
    if (typeof candidate === 'string') text = candidate;
  } catch {
    // Not JSON. An HTML error page or a proxy's plain text says more about the
    // network than the provider, and is not worth quoting.
    return null;
  }

  if (!text) return null;

  const single = text.replace(/\s+/g, ' ').trim();
  return single.length > 200 ? `${single.slice(0, 200)}...` : single;
}

/**
 * The model used when a configuration names a provider but no model.
 *
 * Anthropic has one, because "anthropic" identifies a company whose current model
 * can be named. `openai-compatible` does not, because it identifies a *wire
 * format*, not a vendor: the endpoint may be OpenAI, DeepSeek, Groq, OpenRouter
 * or a model somebody is hosting themselves, and they share no model names.
 *
 * This previously returned `gpt-4o-mini` for all of them, which meant a DeepSeek
 * endpoint was asked for a model it has never heard of and answered "Model Not
 * Exist" - a failure that looked like a rejected key. Guessing here was worse
 * than refusing, so it refuses.
 */
function defaultModelFor(provider: ModelProviderSettings['provider']): string | null {
  if (provider === 'claude-oauth') return CLAUDE_OAUTH_DEFAULT_MODEL;
  if (provider === 'codex-oauth') return CODEX_OAUTH_DEFAULT_MODEL;
  return provider === 'anthropic' ? 'claude-sonnet-4-5' : null;
}

/**
 * States `stream: false` rather than leaving it to the endpoint's default.
 *
 * The OpenAI specification treats a missing `stream` as false, and the SDK's
 * non-streaming calls omit it. Not every gateway agrees: a local 9router returns
 * Server-Sent Events when the field is absent, which reaches the SDK as "Invalid
 * JSON response" on an HTTP 200 — a failure that reads like a broken model rather
 * than a disagreement about a default.
 *
 * Saying so costs nothing against a gateway that already assumed it. This
 * provider never streams: generateObject for the plan, generateText for the tool
 * loop. If streaming is ever added, this must become conditional.
 */
function withExplicitStream(body: Record<string, unknown>): Record<string, unknown> {
  return 'stream' in body ? body : { ...body, stream: false };
}

/**
 * Asks for JSON explicitly when the endpoint cannot enforce a schema.
 *
 * With `supportsStructuredOutputs: false` the SDK sends no `response_format` at
 * all and falls back to prompting alone, which an agent-backed endpoint answers
 * in prose — the object parse then fails and the task dies at planning. The
 * endpoint may not accept `json_schema`, but `json_object` is the weaker mode
 * that says "return JSON" without a schema, and the SDK still validates the
 * parsed value against the schema afterwards. Verified against a live Hermes
 * endpoint, which returns a complete, parseable plan under json_object and
 * prose without it.
 */
/**
 * Appended to the system prompt on a tool loop's last permitted step, the one
 * sent without tools. The person reads this answer and may say "continue";
 * the next task sees it in the conversation context (ADR-074), so it must say
 * what is done and what is not, never promise work this run cannot do.
 */
export const FINAL_STEP_INSTRUCTION = [
  '# Last step',
  'This is your last step in this run: no tool is available any more. Answer now from what you',
  'have already read. State plainly: what you found; what you could not check yet; and the next',
  'check to run if the person asks you to continue. Do not say you will do something next in',
  'this reply - this run ends with it.',
].join('\n');

function withJsonObjectMode(body: Record<string, unknown>): Record<string, unknown> {
  const withStream = withExplicitStream(body);
  // A caller that already set a response_format knows better than this default.
  if ('response_format' in withStream) return withStream;
  /**
   * The tool loop is not a JSON-mode call and must not be turned into one. It
   * asks for tool calls and a closing sentence, not an object, and its prompt
   * never mentions JSON - which is exactly what DeepSeek rejects with HTTP 400
   * when `json_object` is set. This used to be applied to every request through
   * the model, so an implementation or chat turn on a `json_object` provider
   * failed before it began.
   */
  if (Array.isArray(withStream.tools) && withStream.tools.length > 0) return withStream;
  return { ...withStream, response_format: { type: 'json_object' } };
}

/**
 * What a `json_object` endpoint has to be told, because nothing else tells it.
 *
 * The schema is rendered into the prompt rather than described, so the answer is
 * judged against the same shape the SDK validates. The word "json" is present by
 * construction, which is what DeepSeek's request validator looks for.
 */
async function jsonObjectInstruction(
  schema: StructuredRequest<unknown>['schema'],
  schemaName: string,
): Promise<string> {
  // The schema is a zod type nested deeply enough that asSchema's inference
  // gives up (TS2589), exactly as generateObject does above. Only inference is
  // lost: asSchema still renders the zod schema into its JSON Schema at runtime.
  const resolved = await Promise.resolve(asSchema<unknown>(schema as never).jsonSchema);

  return [
    '# Response format',
    'Answer with a single JSON object and nothing else. No sentence before it, no',
    'sentence after it, no markdown code fence, no explanation: the entire response',
    'must parse as JSON.',
    '',
    `The object must satisfy this JSON schema (${schemaName}):`,
    JSON.stringify(resolved),
  ].join('\n');
}

/**
 * The first complete JSON object in a response that also contains other text.
 *
 * Scans rather than matching a pattern, because a plan's own strings contain
 * braces - a regular expression stops at the first `}` inside a code snippet and
 * yields something that parses but is not the object. Quoted text and escapes are
 * tracked so a brace inside a string does not change the depth.
 *
 * Returns null when there is no object to find, which leaves the SDK's original
 * parse failure as the reported error rather than replacing it with a worse one.
 */
function extractJsonObject(text: string): string | null {
  const start = text.indexOf('{');
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < text.length; index += 1) {
    const character = text[index];

    if (escaped) {
      escaped = false;
      continue;
    }

    if (inString) {
      if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }

    if (character === '"') inString = true;
    else if (character === '{') depth += 1;
    else if (character === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }

  return null;
}
