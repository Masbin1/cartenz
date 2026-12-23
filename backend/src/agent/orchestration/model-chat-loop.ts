import { Inject, Injectable, Logger } from '@nestjs/common';
import { APP_CONFIG } from '../../core/config/config.module';
import type { AppConfig } from '../../core/config/configuration';
import {
  type ModelTool,
  type PromptPart,
  type ToolCallOutcome,
} from '../model/model-provider.interface';
import { buildSystemPrompt } from '../model/prompt-assembly';
import { buildModuleAnalysisInstruction } from '../module-migration/module-analysis-instruction';
import { ModelProviderResolver } from '../model/model-provider-resolver';
import { ToolRegistry } from '../tools/tool-registry';
import type { ExecutionMode } from '../executors/execution-mode';
import type { BoundaryFinding } from '../../core/ai-boundary/boundary-types';

/** A tool call, in the shape the loop hands back to its caller. */
export interface ChatLoopToolCall {
  readonly name: string;
  readonly input: Record<string, unknown>;
}

/**
 * Executes one tool call. Supplied by the workflow rather than implemented here,
 * exactly as the implementation loop's runner is (ADR-020): this class decides
 * nothing about whether a call may run. The platform's own execution path
 * applies the permission validator, the project's agent permissions and the
 * approval gate - so a chat write reaches `chat_edit` before anything changes.
 */
export type ChatLoopToolRunner = (
  call: ChatLoopToolCall,
) => Promise<{
  status: LoopToolResult;
  output: Record<string, unknown>;
  /** Why a refused call was refused. See the implementation loop's runner. */
  denialReason?: string;
}>;

/** Mirrors the implementation loop's tool status vocabulary. */
export type LoopToolResult = 'succeeded' | 'failed' | 'denied' | 'approval_required';

export interface ChatLoopInput {
  /** Scopes an agent-backed endpoint's memory to this project, when known. */
  readonly projectId?: string;
  /** This project may only use on-host models (ADR-055). */
  readonly localProviderOnly?: boolean;
  /** An Odoo module (.zip) was uploaded with this task (ADR-098). */
  readonly hasModule?: boolean;
  /** User-selected model entry (ADR-057). Null = auto-chain. */
  readonly modelEntryId?: string | null;
  readonly modelEntryKind?: 'row' | 'combo' | null;
  readonly modelOverride?: string | null;
  readonly prompt: string;
  readonly projectName: string;
  /** The project brief from its specification; the agent's standing context. */
  readonly projectBrief?: string | null;
  readonly taskReference: string;
  readonly branch: string;
  readonly odooVersion: string | null;
  readonly agentPermissions: Record<string, boolean>;
  /**
   * The execution mode this task runs in (ADR-028). Read tools are mode-gated,
   * so a chat on `odoo_online` is offered the Odoo read tools rather than a
   * filesystem it does not have.
   */
  readonly executionMode?: ExecutionMode | null;
  /**
   * Earlier turns of the conversation this task belongs to, if the caller has
   * them. Rendered after the current prompt so the model answers in context.
   */
  readonly conversationContext?: readonly PromptPart[];
  /**
   * The project's earlier requests across every conversation (ADR-080). An index,
   * not a transcript: enough to know what was discussed and how it ended, with
   * `read_project_history` for the full text.
   */
  readonly projectHistory?: readonly PromptPart[];
  /**
   * This task's own successful tool calls so far (ADR-092), when this is a
   * resumption after an approval suspended it mid-implementation. Empty on a
   * task's first pass.
   */
  readonly priorProgress?: readonly PromptPart[];
  /**
   * Documents attached to the task (ADR-030). Each is rendered as a prompt part
   * labelled with its filename and marked untrusted so the boundary redacts it.
   * An image attachment (ADR-042) additionally carries its bytes so a multimodal
   * model can see it.
   */
  readonly documents?: readonly {
    name: string;
    content: string;
    image?: { base64: string; mimeType: string };
  }[];
  /** Read-only Odoo source prefixes available to this task (ADR-031). */
  readonly odooSourcePrefixes?: readonly string[];
  readonly run: ChatLoopToolRunner;
}

export interface ChatLoopOutcome {
  /** The model's natural-language answer. */
  readonly answer: string;
  readonly toolCalls: number;
  readonly steps: number;
  /** Set when the loop stopped for a reason other than the model finishing. */
  readonly haltReason?: string;
  /** True when a tool needed an approval, so the task must suspend. */
  readonly suspended: boolean;
  readonly usage: { inputTokens: number; outputTokens: number; durationMs: number };
  readonly boundaryFindings: readonly BoundaryFinding[];
  readonly redactionCount: number;
  readonly providerId: string;
  readonly model: string;
  readonly calledExternalService: boolean;
}

/**
 * The conversational loop (ADR-029).
 *
 * The same machinery as ModelImplementationLoop, run without an approved plan:
 * the model reads the repository through tools and answers a question in plain
 * language. A write tool is offered but is gated behind the `chat_edit`
 * approval by the permission validator, so a chat task that writes suspends into
 * `waiting_approval` exactly as a change task does. On `odoo_online` the same
 * rule covers a record write, through the `odoo_record_write` action.
 */
@Injectable()
export class ChatLoop {
  private readonly logger = new Logger(ChatLoop.name);

  constructor(
    private readonly providers: ModelProviderResolver,
    private readonly registry: ToolRegistry,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async run(input: ChatLoopInput): Promise<ChatLoopOutcome> {
    // ADR-055: a local-only project keeps the conversation on on-host models;
    // the flag reached this input and was not passed on before.
    const provider = input.modelEntryId && input.modelEntryKind
      ? await this.providers.forEntry(input.modelEntryId!, input.modelEntryKind!, input.projectId, { fast: true, modelOverride: input.modelOverride })
      : await this.providers.forProject(input.projectId, { fast: true, localOnly: input.localProviderOnly });
    const tools = this.offeredTools(input.agentPermissions, input.executionMode ?? null);

    // An empty tool list is legitimate for a chat task: an `ai_project` has no
    // execution mode, so no mode-gated tool is offered, and the model answers
    // from the conversation itself (the project specification). Unlike the
    // implementation loop, there is no repository the model must reach, so an
    // empty list is not a configuration error - it is the read-only answer path.
    if (tools.length === 0) {
      this.logger.log(
        `Chat loop for ${input.taskReference}: no tools offered ` +
          `(execution mode: ${input.executionMode ?? 'not set'}); answering without tool access.`,
      );
    }

    const system = buildSystemPrompt({
      projectName: input.projectName,
      projectBrief: input.projectBrief,
      odooVersion: input.odooVersion,
      branch: input.branch,
      grantedTools: tools.map((tool) => tool.name),
      odooSourcePrefixes: input.odooSourcePrefixes,
    });

    let suspended = false;

    const execute = async (
      name: string,
      args: Record<string, unknown>,
    ): Promise<ToolCallOutcome> => {
      const outcome = await input.run({ name, input: args });

      if (outcome.status === 'approval_required') {
        // Halts the loop. The task suspends, a person decides, and a fresh run
        // re-enters the workflow. The model must not reason about a suspension
        // it cannot resolve.
        suspended = true;
        return {
          result: {
            status: 'approval_required',
            message:
              'This action requires a human approval. The task is now paused and you should stop.',
          },
          halt: true,
          haltReason: `${name} requires a human approval`,
        };
      }

      if (outcome.status === 'denied') {
        return {
          result: {
            status: 'denied',
            message: outcome.denialReason
              ? `The platform refused this call: ${outcome.denialReason}`
              : 'The platform refused this call. Do not retry it or work around it.',
            detail: outcome.output,
          },
        };
      }

      return { result: { status: outcome.status, ...outcome.output } };
    };

    const result = await provider.runToolLoop({
      system: `${system}\n\n${CHAT_INSTRUCTION}${
        input.executionMode === 'odoo_online' ? `\n\n${ODOO_ONLINE_CHAT_INSTRUCTION}` : ''
      }${
        // ADR-098: only when a module came with the task, and only here, where
        // the module tools can exist (odoo_online).
        input.executionMode === 'odoo_online' && input.hasModule
          ? `\n\n${buildModuleAnalysisInstruction()}`
          : ''
      }`,
      parts: this.buildParts(input),
      tools,
      execute,
      maxSteps: this.config.ai.maxSteps,
      maxToolCalls: this.config.ai.maxToolCalls,
      maxTokens: this.config.ai.maxTokensChat,
    });

    this.logger.log(
      `Chat loop for ${input.taskReference}: ${result.value.toolCalls} tool call(s), ` +
        `${result.steps} step(s)${result.value.haltReason ? `, halted because ${result.value.haltReason}` : ''}`,
    );

    return {
      answer: result.value.summary,
      toolCalls: result.value.toolCalls,
      steps: result.steps,
      haltReason: result.value.haltReason,
      suspended,
      usage: result.usage,
      boundaryFindings: result.boundaryFindings,
      redactionCount: result.redactionCount,
      providerId: provider.id,
      model: provider.model,
      calledExternalService: provider.callsExternalService,
    };
  }

  /**
   * The tools offered to the model.
   *
   * The same filter the implementation loop applies: `availableToModel` excludes
   * the tools the workflow drives itself (committing, pushing, validation), and
   * the permission check excludes what the project has not granted. A chat task
   * is offered read and write tools alike, so the model may read freely and, if
   * it is asked to change something, reach the `chat_edit` approval.
   */
  private offeredTools(
    agentPermissions: Record<string, boolean>,
    executionMode: ExecutionMode | null,
  ): ModelTool[] {
    return this.registry
      .all()
      .filter((tool) => tool.availableToModel)
      // A pull is a change-request operation; the validator refuses it in a
      // chat, so offering it would only spend the model's budget on a refusal.
      .filter((tool) => tool.name !== 'git_pull')
      .filter(
        (tool) =>
          tool.modes === undefined ||
          (executionMode !== null && tool.modes.includes(executionMode)),
      )
      .filter((tool) => agentPermissions[tool.permission] === true)
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      }));
  }

  private buildParts(input: ChatLoopInput): PromptPart[] {
    const parts: PromptPart[] = [
      { label: 'Conversation', content: input.prompt, untrusted: false },
    ];

    for (const part of input.conversationContext ?? []) {
      parts.push(part);
    }

    for (const part of input.priorProgress ?? []) {
      parts.push(part);
    }

    for (const part of input.projectHistory ?? []) {
      parts.push(part);
    }

    for (const document of input.documents ?? []) {
      parts.push({
        label: document.image ? `Attached image: ${document.name}` : `Attached document: ${document.name}`,
        content: document.content,
        untrusted: !document.image,
        ...(document.image ? { image: document.image } : {}),
      });
    }

    return parts;
  }
}

/**
 * The chat instruction.
 *
 * What earns its place here is the split between reading and writing: a chat
 * task may read anything, but a write pauses the task for a person. The model is
 * told the truth about that so it answers rather than edits when the question
 * does not ask for a change, and says what it would change when it does.
 *
 * Since ADR-053 an approved write does land: the platform commits it and pushes
 * it under the same rules a change task follows. The model is still told it does
 * not commit or push itself - it does not; the platform does, after a person has
 * approved the write - because a model that believes it can push reaches for
 * something it will be refused.
 */
const CHAT_INSTRUCTION = [
  '# This conversation',
  'You are answering a question about this project. Read freely - the repository',
  'is there to be understood. Answer in plain language, naming real files and',
  'symbols you have actually read.',
  '',
  'Rules for conversation and responses:',
  '- Always reply in Indonesian or English only, matching whichever the user used',
  '  (e.g. if the user speaks Indonesian, reply in Indonesian; if English, reply in',
  '  English). If the request is in neither, default to Indonesian.',
  '- When proposing or creating a new Odoo module, its technical name MUST strictly',
  '  follow the pattern `<project_name>_<app_name>_modifier` (e.g. `linkederp_sales_modifier`,',
  '  `al3_sales_modifier`, `<project>_inventory_modifier`). Do not invent arbitrary module names.',
  '',
  'How to work:',
  '- Earlier requests in this project - including requests made in other',
  '  conversations - are listed in the prompt under "Earlier conversations in this',
  '  project". Read that index before answering anything that refers to previous',
  '  work, and call read_project_history when you need a request or a whole',
  '  conversation in full. Never say a topic has not come up before checking it.',
  '- Read whatever you need with read_file, search_code, list_directory and',
  '  list_modules. Reading never requires approval.',
  '- If the answer needs a file changed, prefer to describe what you WOULD change',
  '  and why, rather than changing it. Any write requires a person\'s approval,',
  '  which pauses the task.',
  '- You may use a write tool (edit_file, update_file, create_file) if a change is',
  '  clearly wanted; the platform will pause for approval before anything is',
  '  written. When in doubt, explain instead of writing.',
  '- You never commit or push yourself. Once a person approves a write, the',
  '  platform commits it to the task branch and pushes it under the project\'s',
  '  own push rules.',
  '',
  '- Work efficiently: read only what you need to answer, and do not re-read a file you',
  '  already read in this same conversation.',
  '',
  'Finish with a SHORT, plain-language answer (a few sentences unless the person clearly',
  'asked for depth) — no code snippets, no file paths, no technical jargon unless the',
  'question itself was technical. A business user reading this should understand it',
  'without asking a follow-up. If they want more detail they will ask for it themselves;',
  'do not pre-empt that by explaining everything up front. If you would change',
  'something, say what and why in plain terms.',
].join('\n');

/**
 * What a chat adds when the project is an Odoo Online instance (ADR-064).
 *
 * The instruction above assumes a repository. On this mode there is none, and the
 * request people actually bring here is a data one - "buatkan sample data
 * product", "add ten demo customers". Without this, a model reading the generic
 * instruction answers that it has no such tool, which is what task_397329 hit.
 */
export const ODOO_ONLINE_CHAT_INSTRUCTION = [
  '# This project',
  'This is an Odoo Online instance. There is no repository and no source code here,',
  'so nothing above about files, modules or commits applies. What you have instead:',
  '',
  'Schema and views, on the live instance:',
  '- odoo_list_models, odoo_list_fields: read the schema. No approval needed.',
  '- odoo_create_field, odoo_add_field_to_view: create customization.',
  '- odoo_create_model: create a whole new custom model (its display field, access',
  '  rights and a default form view), the way Studio does. It reaches the live',
  '  instance and pauses for your approval.',
  '',
  'Data, on the live instance:',
  '- odoo_search_records: find existing records. Reading needs the project to grant',
  '  database_record_read.',
  '- odoo_create_records: create records, e.g. sample products on product.template',
  '  or demo customers on res.partner. Needs database_record_write.',
  '- odoo_update_records: change existing records, by id.',
  '',
  'How to answer a data request:',
  '- Earlier requests in this project, including requests made in other',
  '  conversations, are listed under "Earlier conversations in this project". Use',
  '  them before answering, and call read_project_history for the full text of one.',
  '- If asked to create sample or demo data, actually do it. Look at the model\'s',
  '  fields first with odoo_list_fields and use only fields that exist, so a required',
  '  field is not left empty. Then create. A sample product needs at least a name;',
  '  list_price, type and categ_id are worth setting when they exist.',
  '- Creating or updating records pauses the task for the person\'s approval, and it',
  '  resumes by itself once they decide - so make the call rather than describing it.',
  '- It is a live customer instance, and it is not a sandbox. Create what was asked',
  '  for and nothing else. Do not delete: no delete tool exists here, and none is',
  '  needed for sample data.',
  '- Records of users, groups, access rules and the ir.* models are not reachable at',
  '  all. If a request needs one, explain that instead of trying.',
  '- Report what you actually made, with the ids the tool returned. Never claim to',
  '  have created a record without one.',
  '',
  'The signed-in browser (only when the project grants browser_control, ADR-087, ADR-090):',
  '- A person may have opened the Browser panel and signed in to this Odoo. Then',
  '  browser_snapshot reads the screen, browser_navigate opens a URL on this host,',
  '  browser_click and browser_type act on an element by the ref from your latest',
  '  snapshot. The first click or type pauses once for the person\'s approval.',
  '- Prefer the record and schema tools above when they can do the job; use the',
  '  browser for what only the UI does - Studio screens, Automation Rules and',
  '  Server Actions (Settings > Technical, behind Developer Mode), reports, buttons.',
  '- Every action returns a fresh snapshot; use refs from that one, never older ones.',
  '- Nothing within this Odoo host is refused to the browser - Settings, Technical,',
  '  Users, Access Rights and Developer Mode are all reachable the same as the',
  '  signed-in person could reach them by hand. Navigate there, read the screen,',
  '  and act - do not refuse a request just because it touches a technical screen.',
  '- If no session is open, ask the person to open the Browser panel and sign in.',
].join('\n');
