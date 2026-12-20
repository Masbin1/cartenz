import { Inject, Injectable, Logger } from '@nestjs/common';
import { APP_CONFIG } from '../../core/config/config.module';
import type { AppConfig } from '../../core/config/configuration';
import { type PromptPart } from '../model/model-provider.interface';
import { ModelProviderResolver } from '../model/model-provider-resolver';
import { buildSystemPrompt } from '../model/prompt-assembly';
import type { BoundaryFinding } from '../../core/ai-boundary/boundary-types';
import { implementationPlanSchema, odooOnlinePlanSchema } from './plan-schema';
import type { ImplementationPlan } from './agent-plan';
import type { ProjectAnalysis } from '../analysis/odoo-project-analyser';
import type { CodeSearchMatch } from '../analysis/code-search';
import { inferOdooTarget } from './odoo-target';
import type { ModelRelevance } from '../analysis/odoo-model-index';
import { rankModulesForModel } from '../analysis/odoo-model-ownership';

export interface ModelPlanningInput {
  /**
   * Scopes an agent-backed endpoint's memory to this project, when known
   * (ADR-023). The provider chain itself is global (ADR-044), so this is the
   * only thing the caller passes.
   */
  readonly projectId?: string;
  /** This project may only use on-host models (ADR-055). */
  readonly localProviderOnly?: boolean;
  readonly modelEntryId?: string | null;
  readonly modelEntryKind?: 'row' | 'combo' | null;
  readonly modelOverride?: string | null;
  readonly prompt: string;
  readonly projectName: string;
  /** The project brief from its specification; the agent's standing context. */
  readonly projectBrief?: string | null;
  readonly taskReference: string;
  readonly branch: string;
  readonly declaredOdooVersion: string | null;
  readonly analysis: ProjectAnalysis | null;
  readonly searchMatches: readonly CodeSearchMatch[];
  /**
   * Candidate files ordered by how they relate to the target model, best first
   * (ADR-025). Separate from `searchMatches`, which is ordered by where the walker
   * happened to look.
   */
  readonly rankedCandidates: readonly { path: string; relevance: ModelRelevance }[];
  /** File contents the model should see, already read by the analysis step. */
  readonly excerpts: readonly { readonly path: string; readonly content: string }[];
  readonly grantedTools: readonly string[];
  /**
   * Documents attached to the task (ADR-030). Rendered as untrusted prompt parts
   * so the boundary redacts them like repository content; an image (ADR-042)
   * rides as an image part instead.
   */
  readonly documents?: readonly AttachedDocument[];
  /** Read-only Odoo source prefixes available to this task (ADR-031). */
  readonly odooSourcePrefixes?: readonly string[];
  /**
   * Earlier turns of the conversation this change request belongs to (ADR-074),
   * so "now build what we discussed" plans against the discussion.
   */
  readonly conversationContext?: readonly PromptPart[];
  /**
   * The project's earlier requests across every conversation (ADR-080). A change
   * request is often the execution of a design agreed in another conversation.
   */
  readonly projectHistory?: readonly PromptPart[];
}

/**
 * A document (or image) attached to the task (ADR-030, ADR-042). An image
 * carries its bytes so a multimodal model can see it; a text document does not.
 */
export interface AttachedDocument {
  readonly name: string;
  readonly content: string;
  readonly image?: { base64: string; mimeType: string };
}

/** A field as the plan needs to see it: enough to be true to the model, no rows. */
export interface OdooFieldSummary {
  readonly name: string;
  readonly label: string;
  readonly type: string;
}

/** What planning an Odoo Online change needs. No repository, so no analysis. */
export interface OdooOnlinePlanningInput {
  /** Scopes an agent-backed endpoint's memory to this project, when known. */
  readonly projectId?: string;
  /** This project may only use on-host models (ADR-055). */
  readonly localProviderOnly?: boolean;
  readonly modelEntryId?: string | null;
  readonly modelEntryKind?: 'row' | 'combo' | null;
  readonly modelOverride?: string | null;
  readonly prompt: string;
  readonly projectName: string;
  /** The project brief from its specification; the agent's standing context. */
  readonly projectBrief?: string | null;
  readonly taskReference: string;
  readonly odooVersion: string | null;
  readonly instanceUrl: string | null;
  /** The model the request is about, as inferred from the prompt. */
  readonly targetModel: string;
  /** The model's current fields, read from the live instance. */
  readonly fields: readonly OdooFieldSummary[];
  readonly grantedTools: readonly string[];
  /** Documents attached to the task (ADR-030), rendered as untrusted parts. */
  readonly documents?: readonly AttachedDocument[];
  /** Earlier turns of this conversation (ADR-074). */
  readonly conversationContext?: readonly PromptPart[];
  /** The project's earlier requests across every conversation (ADR-080). */
  readonly projectHistory?: readonly PromptPart[];
}

export interface PlanningOutcome {
  readonly plan: ImplementationPlan;
  readonly usage: { inputTokens: number; outputTokens: number; durationMs: number };
  readonly boundaryFindings: readonly BoundaryFinding[];
  readonly redactionCount: number;
  readonly providerId: string;
  readonly model: string;
  readonly calledExternalService: boolean;
}

/**
 * Produces the implementation plan by asking the model (ADR-020).
 *
 * Replaces the heuristic planner of Phase 2. What has not changed is everything
 * around it: the plan is validated against a schema, persisted, and put to a
 * person for approval before a single file is written. The model chooses what to
 * do; it does not decide whether it happens.
 *
 * The prompt is assembled from facts the platform has already established - the
 * detected Odoo version, the modules that exist, the search hits, the contents of
 * the candidate files - rather than from the raw repository. That keeps the prompt
 * bounded, and it means the model reasons about the same facts the portal shows
 * the user.
 */
@Injectable()
export class ModelAgentPlanner {
  private readonly logger = new Logger(ModelAgentPlanner.name);

  constructor(
    private readonly providers: ModelProviderResolver,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async createPlan(input: ModelPlanningInput): Promise<PlanningOutcome> {
    // ADR-055: a local-only project keeps the planning call on on-host models.
    // The input carried the flag; dropping it here sent such a project's
    // request to whatever the chain's first member was.
    const provider = await this.providers.forProject(input.projectId, {
      localOnly: input.localProviderOnly,
    });

    const system = buildSystemPrompt({
      projectName: input.projectName,
      projectBrief: input.projectBrief,
      odooVersion: input.analysis?.detectedOdooVersion ?? input.declaredOdooVersion,
      branch: input.branch,
      grantedTools: input.grantedTools,
      odooSourcePrefixes: input.odooSourcePrefixes,
    });

    const result = await provider.generateStructured({
      system: `${system}\n\n${PLANNING_INSTRUCTION}`,
      parts: this.buildParts(input),
      schema: implementationPlanSchema,
      schemaName: 'ImplementationPlan',
      maxTokens: this.config.ai.maxTokensPlanning,
    });

    const plan: ImplementationPlan = {
      ...result.value,
      // Recorded by the platform, not by the model: a model asked to attribute
      // itself would sometimes get it wrong, and this is the field a reviewer uses
      // to judge how much weight to give the plan.
      generatedBy: provider.callsExternalService
        ? `${provider.id}/${provider.model}`
        : `scripted-provider (${provider.model}, no model call)`,
    };

    this.logger.log(
      `Planned ${input.taskReference} via ${plan.generatedBy}: ${plan.steps.length} step(s), ` +
        `${plan.filesToModify.length} file(s), ${result.redactionCount} boundary redaction(s)`,
    );

    return {
      plan,
      usage: result.usage,
      boundaryFindings: result.boundaryFindings,
      redactionCount: result.redactionCount,
      providerId: provider.id,
      model: provider.model,
      calledExternalService: provider.callsExternalService,
    };
  }

  /**
   * Produces the plan for an Odoo Online change (ADR-028).
   *
   * Separate from `createPlan` because the two reason about different things: that
   * one is given repository files and asks which to modify, this one is given the
   * live model's fields and asks what to create on the instance. Sharing a method
   * would mean a prompt that describes a repository to a model that has none.
   *
   * The two fields the schema omits are filled in here, so a plan reads the same
   * whatever produced it and the portal needs no special case.
   */
  async createOdooOnlinePlan(input: OdooOnlinePlanningInput): Promise<PlanningOutcome> {
    // ADR-055: a local-only project keeps the planning call on on-host models.
    // The input carried the flag; dropping it here sent such a project's
    // request to whatever the chain's first member was.
    const provider = await this.providers.forProject(input.projectId, {
      localOnly: input.localProviderOnly,
    });

    const system = buildSystemPrompt({
      projectName: input.projectName,
      projectBrief: input.projectBrief,
      odooVersion: input.odooVersion,
      branch: 'the live Odoo Online instance',
      grantedTools: input.grantedTools,
    });

    const parts: PromptPart[] = [
      { label: 'Development request', content: input.prompt, untrusted: false },
      ...(input.conversationContext ?? []),
      ...(input.projectHistory ?? []),
      {
        label: 'The Odoo Online instance',
        content: JSON.stringify(
          {
            // The URL, not the credentials. A model is never given the API key:
            // the tools hold it and the model only names what it wants done.
            instance: input.instanceUrl,
            odooVersion: input.odooVersion,
            targetModel: input.targetModel,
            existingFields: input.fields.map((field) => ({
              name: field.name,
              label: field.label,
              type: field.type,
            })),
          },
          null,
          2,
        ),
        untrusted: false,
      },
    ];

    for (const document of input.documents ?? []) {
      parts.push({
        label: document.image
          ? `Attached image: ${document.name}`
          : `Attached document: ${document.name}`,
        content: document.content,
        untrusted: !document.image,
        ...(document.image ? { image: document.image } : {}),
      });
    }

    const result = await provider.generateStructured({
      system: `${system}\n\n${buildOdooOnlinePlanningInstruction(input.grantedTools)}`,
      parts,
      schema: odooOnlinePlanSchema,
      schemaName: 'OdooOnlinePlan',
      maxTokens: this.config.ai.maxTokensPlanning,
    });

    const plan: ImplementationPlan = {
      ...result.value,
      // No file changes and no repository validation exist in this mode. Empty
      // rather than absent, so every consumer of a plan sees one shape.
      filesToModify: [],
      validation: [],
      generatedBy: provider.callsExternalService
        ? `${provider.id}/${provider.model}`
        : `scripted-provider (${provider.model}, no model call)`,
    };

    this.logger.log(
      `Planned ${input.taskReference} for Odoo Online via ${plan.generatedBy}: ${plan.steps.length} step(s)`,
    );

    return {
      plan,
      usage: result.usage,
      boundaryFindings: result.boundaryFindings,
      redactionCount: result.redactionCount,
      providerId: provider.id,
      model: provider.model,
      calledExternalService: provider.callsExternalService,
    };
  }

  /**
   * Builds the prompt parts.
   *
   * Each is labelled, because the AI data boundary names the part it refused and
   * "the prompt was refused" is not an actionable message. Repository excerpts are
   * marked untrusted so they are fenced (ADR-020).
   *
   * The analysis is supplied as JSON rather than prose. A model reads structured
   * facts more reliably than a paragraph describing them, and it keeps the
   * scripted provider able to read the same part.
   */
  private buildParts(input: ModelPlanningInput): PromptPart[] {
    const target = inferOdooTarget(input.prompt);

    const rankedModules = rankModulesForModel(
      (input.analysis?.modules ?? []).map((module) => ({
        technicalName: module.technicalName,
        depends: module.depends,
        series: module.series,
      })),
      target.model,
    );

    const facts = {
      projectName: input.projectName,
      odooVersion: input.analysis?.detectedOdooVersion ?? input.declaredOdooVersion,
      declaredOdooVersion: input.declaredOdooVersion,
      pythonVersion: input.analysis?.pythonVersion ?? null,
      // A hint for the scripted provider and a starting point for a real one,
      // which is free to disagree with it after reading the code.
      targetModel: target.model,
      /**
       * Ordered by whether the module already depends on the addon that owns the
       * target model, best first (ADR-028). This decides where a *new* file goes,
       * which ADR-025's file ranking cannot answer when nothing extends the model
       * yet - and where the previous answer was the first name alphabetically.
       */
      modules: rankedModules.map((module) => module.technicalName),

      /** The same order with the reason, so a model can disagree knowingly. */
      candidateModules: rankedModules.map((module) => ({
        module: module.technicalName,
        relation: module.fit,
      })),
      addonRoots: input.analysis?.structure.addonRoots ?? [],
      /**
       * Ordered by relation to the target model rather than by search order, and
       * labelled with that relation so a model can see the reasoning rather than
       * having to trust the order. "extends" means the file declares
       * `_inherit` for this model, which in Odoo is where a change to it belongs.
       */
      candidateFiles: input.rankedCandidates.map((candidate) => ({
        path: candidate.path,
        relation: candidate.relevance,
      })),
      candidatePaths: input.rankedCandidates.length
        ? input.rankedCandidates.map((candidate) => candidate.path)
        : [...new Set(input.searchMatches.map((match) => match.path))],
      analysisNotes: input.analysis?.notes ?? [],
    };

    const parts: PromptPart[] = [
      { label: 'Development request', content: input.prompt, untrusted: false },
      ...(input.conversationContext ?? []),
      ...(input.projectHistory ?? []),
      { label: 'Repository analysis', content: JSON.stringify(facts, null, 2), untrusted: false },
    ];

    if (input.searchMatches.length > 0) {
      const lines = input.searchMatches
        .slice(0, 40)
        .map((match) => `${match.path}:${match.line}: ${match.preview}`);
      parts.push({
        label: 'Search results',
        content: lines.join('\n'),
        untrusted: true,
      });
    }

    for (const excerpt of input.excerpts) {
      parts.push({
        label: `File: ${excerpt.path}`,
        content: excerpt.content,
        untrusted: true,
      });
    }

    for (const document of input.documents ?? []) {
      parts.push({
        label: document.image
          ? `Attached image: ${document.name}`
          : `Attached document: ${document.name}`,
        content: document.content,
        untrusted: !document.image,
        ...(document.image ? { image: document.image } : {}),
      });
    }

    return parts;
  }
}

/**
 * The planning instruction, appended to the shared system prompt.
 *
 * States what makes a plan usable rather than merely well formed. The two
 * constraints that matter most are that paths must be real - a plan naming a
 * non-existent module cannot be applied - and that the plan must not claim to do
 * more than the tools allow.
 */
const PLANNING_INSTRUCTION = [
  '# This request',
  'Produce an implementation plan for the development request below. You are planning,',
  'not implementing: no file will be changed until a person has approved this plan.',
  '',
  'Requirements for the plan:',
  '- Every path in filesToModify must be a file that exists in this repository, or a',
  '  new file inside a module that exists. Do not invent module names.',
  '- If the request is only a Git operation - pull, update or sync the branch with',
  '  the remote - and asks for no code change, filesToModify MUST be an empty list',
  '  []. Plan a single step that calls git_pull. Never name a placeholder or example',
  '  file just to fill the list: a person approves exactly what you list here.',
  '- If the request asks for information rather than a code change - check, inspect,',
  '  report, explain, list or review what is committed, pushed, changed or present -',
  '  filesToModify MUST also be an empty list []. Plan read-only steps (git_status,',
  '  git_log, git_diff, read_file, search_code) whose results answer the question,',
  '  and say in the summary that the finding is the deliverable. The person reads',
  '  the answer; there is no file to write for this request.',
  '- If the request asks to PUSH commits that are already on the branch - "push the',
  '  commits that were committed", "kirim yang sudah ke-commit", "push Staging apa',
  '  adanya" - set "delivery" to "push_existing", filesToModify to [], and plan one',
  '  step that says the platform pushes the existing branch tip. Nothing is',
  '  committed for this request: the commits already exist. Do NOT invent a file',
  '  change to "make" something to push, and do not set push_existing on a request',
  '  that also asks for new work - that is an ordinary change with "delivery":',
  '  "commit".',
  '- If the request asks to pull AND to change code, make pulling (git_pull) the',
  '  first step, then list the files the code change touches as usual.',
  '- If the request requires creating a NEW Odoo module, its technical name MUST strictly',
  '  follow the pattern `<project_name>_<app_name>_modifier` (e.g. `linkederp_sales_modifier`,',
  '  `al3_sales_modifier`). Do not name it arbitrarily.',
  '- Always reply in Indonesian or English only, matching whichever the user used.',
  '  If the request is in neither, default to Indonesian.',
  '- Earlier requests in this project - including requests made in other',
  '  conversations - are listed under "Earlier conversations in this project". When',
  '  the request refers to earlier work ("build what we discussed", "fix the thing',
  '  from yesterday"), plan against that record rather than the current message',
  '  alone. A detail the record leaves out belongs in the risks, not in a guess.',
  '- Base the plan on the files you have been shown. If the request needs a file you',
  '  have not seen, say so in the risks rather than guessing at its contents.',
  '- Follow the conventions of the Odoo version stated above.',
  '- The risks must be specific to this repository. "Test before deploying" is not a',
  '  risk; "omnisurge_sale already inherits this view, so the field will appear twice"',
  '  is.',
  '- validation should name the validation tools to run: run_linter, run_python_test,',
  '  run_odoo_test.',
].join('\n');

/**
 * The Odoo Online planning instruction.
 *
 * What earns its place here is the difference from the repository modes: there is
 * no code and no file, so a plan that names one cannot be carried out. The rest
 * states what the tools can actually do, because a plan proposing anything else
 * is a plan a person approves and the platform then refuses.
 */
/**
 * Capability lines for the Odoo Online planning instruction, one per tool,
 * keyed by the tool name they depend on. Each is included in the prompt only
 * when `grantedTools` actually contains that tool name (ADR-096).
 *
 * Before this, the instruction listed every tool unconditionally regardless
 * of the project's permissions. A project with `database_record_write` off
 * still read "you will be able to use odoo_create_records" and planned a data
 * change around it; the plan was approved on that promise, and only at
 * implementation time - after planning, narration and a person's approval had
 * all already happened - did the permission validator refuse the tool and the
 * task die with "no change made" (task_26123, task_819929, task_394605). A
 * plan must never promise a tool the project has not granted.
 */
const ODOO_ONLINE_CAPABILITY_LINES: readonly { readonly tool: string; readonly lines: readonly string[] }[] = [
  {
    tool: 'odoo_create_field',
    lines: [
      '- odoo_create_field: create a custom field on a model. Odoo prefixes it with "x_".',
      '  Supports scalar types (char, text, html, integer, float, monetary, boolean, date,',
      '  datetime), "selection" (needs a list of value/label options), and relational',
      '  types many2one/one2many/many2many (each needs "relation", the target model;',
      '  one2many also needs "relationField", the many2one on the target that points back).',
    ],
  },
  {
    tool: 'odoo_create_model',
    lines: [
      '- odoo_create_model: create a whole new custom model named "x_...". It brings its',
      '  own display field, access rights and a default form view, the way Studio does.',
    ],
  },
  {
    tool: 'odoo_add_field_to_view',
    lines: ['- odoo_add_field_to_view: place an existing field on the form view, below another field.'],
  },
  {
    tool: 'odoo_list_fields',
    lines: ['- odoo_list_models and odoo_list_fields: read schema.'],
  },
  {
    tool: 'odoo_search_records',
    lines: ['- odoo_search_records: read existing business records.'],
  },
  {
    tool: 'odoo_create_records',
    lines: [
      '- odoo_create_records: create business records - sample products, demo customers,',
      '  and the like - when the request is for data rather than schema.',
    ],
  },
  {
    tool: 'odoo_update_records',
    lines: ['- odoo_update_records: change field values on existing records, by id.'],
  },
];

/**
 * Builds the Odoo Online planning instruction, naming only the tools this
 * project's permissions actually grant (ADR-096). See
 * `ODOO_ONLINE_CAPABILITY_LINES` for why this is not a static list.
 *
 * If no capability applies at all (a project with every Odoo Online
 * permission off), the capability section says so plainly rather than
 * silently rendering empty - a plan with no tool to use should say that in
 * its summary, not pretend data or schema tools exist.
 */
function buildOdooOnlinePlanningInstruction(grantedTools: readonly string[]): string {
  const granted = new Set(grantedTools);
  const capabilityLines = ODOO_ONLINE_CAPABILITY_LINES.filter((entry) => granted.has(entry.tool)).flatMap(
    (entry) => entry.lines,
  );

  return [
    '# This request',
    'Produce a plan for the request below. This project is an Odoo Online instance:',
    'there is no repository, no source code and no file to edit. Customization and',
    'data changes happen directly on the live instance.',
    '',
    'Always reply in Indonesian or English only, matching whichever the user used',
    '(e.g. if the user wrote in Indonesian, write the plan in Indonesian; if English,',
    'in English). If the request is in neither, default to Indonesian rather than',
    'drifting into a third language.',
    '',
    'Earlier requests in this project, including requests made in other',
    'conversations, are listed under "Earlier conversations in this project". Read',
    'them before planning: a request that refers to earlier work is planned against',
    'that record, not against the current message alone.',
    '',
    'What you will be able to do when the plan is approved:',
    ...(capabilityLines.length > 0
      ? capabilityLines
      : [
          '- Nothing: this project grants none of the Odoo Online schema or data tools.',
          '  Do not plan a schema change or a data change - say in the summary that this',
          '  project has no tool to carry out the request, and that the permission must be',
          '  granted on the project before it can be planned.',
        ]),
    '',
    'Requirements for the plan:',
    '- Set readOnly to true when the request only asks to check, find, count or explain',
    '  something and nothing on the instance is to be created or changed; the answer is',
    '  then the deliverable. Set it to false whenever anything is to be created or changed.',
    '- Do not name files, modules, branches or commits. None exist here.',
    '- The approval of this plan is the only approval there is. Never plan a step that',
    '  asks the person to confirm, approve or reply before writing (e.g. "present the',
    '  numbers and wait for agreement"): the implementer cannot pause for a reply, so',
    '  such a step ends the run with nothing written and the task fails. If the person',
    '  should see values before they are written, set readOnly to true and plan the',
    '  calculation only; they ask for the write in a follow-up request. Put open',
    '  questions and the default you will apply for each in the risks instead.',
    '- Never plan a step that uses a tool not listed above. If the request needs one',
    '  (e.g. it asks for sample data but odoo_create_records is not listed), say so in',
    '  the risks and stop there - do not plan around it with a tool that is listed.',
    '- A schema change names the target model, the field to create and its type, and',
    '  the existing field it should appear below. Use the field list you were given:',
    '  the "after" field must be one that already exists. Do not propose creating a',
    '  field that the list shows already exists.',
    '- A data change names the target model, roughly how many records and what they',
    '  represent (e.g. "5 sample office products with name and price"). It is not',
    '  required to enumerate every field value; the implementer reads the schema and',
    '  fills in reasonable values for a request like "sample data".',
    '- The risks must be specific to this instance. Note that this changes live data',
    '  on a running system used by real people, and that a created record is not',
    '  removed by undoing the task.',
  ].join('\n');
}
