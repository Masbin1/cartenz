/**
 * JSON Schemas for the tools a model may call (ADR-020).
 *
 * Held together rather than inline in each tool, so that the surface a model sees
 * can be read in one place. Descriptions matter more here than in ordinary
 * documentation: they are the only guidance a model gets about when to use a tool
 * and what a good argument looks like, so they state the constraint rather than
 * merely naming the parameter.
 */

const relativePath = {
  type: 'string',
  description:
    'Path relative to the repository root, using forward slashes. Absolute paths, paths containing "..", and anything inside .git are refused.',
  maxLength: 1024,
} as const;

export const LIST_DIRECTORY_SCHEMA = {
  type: 'object',
  properties: {
    path: {
      ...relativePath,
      description: `${relativePath.description} Use "." for the repository root.`,
    },
  },
  required: ['path'],
  additionalProperties: false,
} as const;

export const SEARCH_CODE_SCHEMA = {
  type: 'object',
  properties: {
    query: {
      type: 'string',
      description:
        'A literal string to find, case-insensitively. Not a regular expression. Use a model name such as "sale.order", a field name, or a class name. At least 2 characters.',
      minLength: 2,
      maxLength: 200,
    },
  },
  required: ['query'],
  additionalProperties: false,
} as const;

export const READ_FILE_SCHEMA = {
  type: 'object',
  properties: { path: relativePath },
  required: ['path'],
  additionalProperties: false,
} as const;

export const CREATE_FILE_SCHEMA = {
  type: 'object',
  properties: {
    path: relativePath,
    content: {
      type: 'string',
      description:
        'The complete contents of the new file. Not a fragment: whatever is supplied here is exactly what the file will contain.',
    },
    summary: {
      type: 'string',
      description: 'One line describing what this file does and why it was added.',
      maxLength: 500,
    },
  },
  required: ['path', 'content', 'summary'],
  additionalProperties: false,
} as const;

export const UPDATE_FILE_SCHEMA = {
  type: 'object',
  properties: {
    path: relativePath,
    content: {
      type: 'string',
      description:
        'The complete new contents of the file, not a patch and not a fragment. Read the file first: whatever is supplied here replaces it entirely.',
    },
    summary: {
      type: 'string',
      description: 'One line describing what changed in this file and why.',
      maxLength: 500,
    },
  },
  required: ['path', 'content', 'summary'],
  additionalProperties: false,
} as const;

/**
 * A targeted edit (ADR-022). The preferred way to change an existing file: it
 * cannot delete what it does not name, which is the failure update_file has.
 */
export const EDIT_FILE_SCHEMA = {
  type: 'object',
  properties: {
    path: relativePath,
    find: {
      type: 'string',
      description:
        'The exact existing text to replace, copied from the file including its indentation. Must appear exactly once: if it appears more than once, extend it with surrounding lines until it is unique.',
    },
    replace: {
      type: 'string',
      description:
        'The text to put in its place. Everything else in the file is left untouched. Pass an empty string to remove the found text.',
    },
    summary: {
      type: 'string',
      description: 'One line describing what changed in this file and why.',
      maxLength: 500,
    },
  },
  required: ['path', 'find', 'replace', 'summary'],
  additionalProperties: false,
} as const;

export const DELETE_FILE_SCHEMA = {
  type: 'object',
  properties: {
    path: {
      ...relativePath,
      description: `${relativePath.description} Deleting a file requires a human approval, which will pause the task.`,
    },
  },
  required: ['path'],
  additionalProperties: false,
} as const;

/** Tools that take no arguments still need a schema the SDK can serialise. */
export const NO_ARGUMENTS_SCHEMA = {
  type: 'object',
  properties: {},
  additionalProperties: false,
} as const;

export const GIT_PUSH_SCHEMA = {
  type: 'object',
  properties: {
    /**
     * The commit this task already made, as the task recorded it.
     *
     * Supplied by the workflow rather than by a model - `git_push` is not
     * available to the model at all - so that the tool can refuse to report a
     * push it cannot account for. Comparing the remote against the local HEAD
     * alone is not enough: a workspace re-cloned from the remote has that same
     * HEAD, so a push of nothing looks exactly like a delivery. Comparing both
     * against the commit the task recorded is what tells them apart.
     */
    commit: { type: 'string' },
  },
  additionalProperties: false,
} as const;

export const GIT_BRANCH_SCHEMA = {
  type: 'object',
  properties: {
    name: {
      type: 'string',
      description:
        'Branch name. Letters, digits, dot, underscore, slash and hyphen only; must not begin with a hyphen.',
      maxLength: 200,
    },
  },
  required: ['name'],
  additionalProperties: false,
} as const;

export const GIT_COMMIT_SCHEMA = {
  type: 'object',
  properties: {
    message: {
      type: 'string',
      description: 'Commit message. A subject line, a blank line, then the body.',
      maxLength: 4000,
    },
  },
  required: ['message'],
  additionalProperties: false,
} as const;

export const GIT_PULL_SCHEMA = {
  type: 'object',
  properties: {},
  additionalProperties: false,
} as const;

/**
 * Reading history, as a model needs it.
 *
 * `ref` exists for the branch-by-name case; `limit` is bounded because a tool
 * result is written into the action log and published to every subscribed browser.
 */
export const GIT_LOG_SCHEMA = {
  type: 'object',
  properties: {
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 50,
      description: 'How many commits to read, newest first. Defaults to 20.',
    },
    ref: {
      type: 'string',
      description:
        'The ref to read, such as "HEAD" or a branch name. Defaults to the task branch.',
    },
  },
  additionalProperties: false,
} as const;

export const VALIDATION_SCHEMA = {
  type: 'object',
  properties: {
    module: {
      type: 'string',
      description: 'Technical name of the module to test. Omit to test everything.',
      maxLength: 200,
    },
  },
  additionalProperties: false,
} as const;

export const RUN_LINTER_SCHEMA = {
  type: 'object',
  properties: {
    paths: {
      type: 'array',
      items: { type: 'string' },
      description: 'Paths to check. Omit to check every modified file.',
      maxItems: 100,
    },
  },
  additionalProperties: false,
} as const;

const odooModelName = {
  type: 'string',
  description:
    'The technical model name, e.g. "sale.order". Dotted, as in the Odoo ORM.',
  pattern: '^[a-z0-9_]+(\\.[a-z0-9_]+)*$',
  maxLength: 120,
} as const;

export const ODOO_LIST_MODELS_SCHEMA = {
  type: 'object',
  properties: {
    query: {
      type: 'string',
      description: 'A case-insensitive fragment of the model name to filter on. Omit to list everything.',
      maxLength: 120,
    },
  },
  additionalProperties: false,
} as const;

export const ODOO_LIST_FIELDS_SCHEMA = {
  type: 'object',
  properties: { model: odooModelName },
  required: ['model'],
  additionalProperties: false,
} as const;

export const ODOO_CREATE_FIELD_SCHEMA = {
  type: 'object',
  properties: {
    model: odooModelName,
    name: {
      type: 'string',
      description:
        'Technical field name, without the "x_" prefix (it is added automatically, as Studio does). e.g. "referensi".',
      pattern: '^[a-z0-9_]+$',
      maxLength: 60,
    },
    label: {
      type: 'string',
      description: 'The human label shown in the UI, e.g. "Referensi".',
      maxLength: 200,
    },
    type: {
      type: 'string',
      description:
        'Field type: char, text, html, integer, float, monetary, boolean, date, datetime, ' +
        'selection, many2one, one2many, many2many. "selection" requires "options". ' +
        '"many2one"/"one2many"/"many2many" require "relation" (the target model); ' +
        '"one2many" also requires "relationField" (the many2one on the target model ' +
        'that points back to this one).',
      maxLength: 40,
    },
    required: {
      type: 'boolean',
      description: 'Whether the field must always have a value. Defaults to false.',
    },
    relation: {
      type: 'string',
      description:
        'For many2one/one2many/many2many only: the technical name of the target model, ' +
        'e.g. "res.partner". Required for these types; ignored for others.',
      pattern: '^[a-z0-9_]+(\\.[a-z0-9_]+)*$',
      maxLength: 120,
    },
    relationField: {
      type: 'string',
      description:
        'For one2many only: the technical name of the many2one field on the target model ' +
        '("relation") that points back to this model, e.g. "x_parent_id". Required for one2many.',
      pattern: '^[a-z0-9_]+$',
      maxLength: 120,
    },
    options: {
      type: 'array',
      description:
        'For selection only: the choices, in display order. Required for selection, ' +
        'e.g. [{"value": "draft", "label": "Draft"}, {"value": "done", "label": "Done"}].',
      items: {
        type: 'object',
        properties: {
          value: { type: 'string', maxLength: 100 },
          label: { type: 'string', maxLength: 200 },
        },
        required: ['value', 'label'],
        additionalProperties: false,
      },
      maxItems: 50,
    },
  },
  required: ['model', 'name', 'label', 'type'],
  additionalProperties: false,
} as const;

export const ODOO_CREATE_MODEL_SCHEMA = {
  type: 'object',
  properties: {
    model: {
      type: 'string',
      description:
        'Technical model name, starting with "x_" (Odoo requires it for a manual model). Lowercase letters, digits, underscores. e.g. "x_servis".',
      pattern: '^x_[a-z0-9_]+(\\.[a-z0-9_]+)*$',
      maxLength: 60,
    },
    label: {
      type: 'string',
      description: 'The human label shown in the UI, e.g. "Servis".',
      maxLength: 200,
    },
  },
  required: ['model', 'label'],
  additionalProperties: false,
} as const;

export const ODOO_ADD_FIELD_TO_VIEW_SCHEMA = {
  type: 'object',
  properties: {
    model: odooModelName,
    field: {
      type: 'string',
      description: 'The technical field name to add, including the "x_" prefix.',
      pattern: '^[a-z0-9_]+$',
      maxLength: 120,
    },
    after: {
      type: 'string',
      description: 'The technical name of the existing field this new field goes below, e.g. "payment_term_id".',
      pattern: '^[a-z0-9_]+$',
      maxLength: 120,
    },
  },
  required: ['model', 'field', 'after'],
  additionalProperties: false,
} as const;

/**
 * Record tools (ADR-064): create, update and search business records on the
 * live instance. The record itself (`recordModelRefusal` in
 * `odoo-record-surface.ts`) - not this schema - is what refuses a protected
 * model; the schema only shapes what a well-formed call looks like.
 */
export const ODOO_CREATE_RECORDS_SCHEMA = {
  type: 'object',
  properties: {
    model: odooModelName,
    records: {
      type: 'array',
      description:
        'One object per record, field name to value, e.g. {"name": "Office Chair", "list_price": 149.0}. ' +
        'A many2one field takes the target record\'s id, e.g. {"categ_id": 8}.',
      items: { type: 'object' },
      minItems: 1,
      maxItems: 50,
    },
  },
  required: ['model', 'records'],
  additionalProperties: false,
} as const;

export const ODOO_UPDATE_RECORDS_SCHEMA = {
  type: 'object',
  properties: {
    model: odooModelName,
    ids: {
      type: 'array',
      description: 'The record ids to update, from a prior odoo_search_records or odoo_create_records call.',
      items: { type: 'integer', minimum: 1 },
      minItems: 1,
      maxItems: 50,
    },
    values: {
      type: 'object',
      description: 'Field name to new value. Applied to every id in the same call.',
    },
  },
  required: ['model', 'ids', 'values'],
  additionalProperties: false,
} as const;

export const ODOO_SEARCH_RECORDS_SCHEMA = {
  type: 'object',
  properties: {
    model: odooModelName,
    domain: {
      type: 'array',
      description:
        'An Odoo domain, e.g. [["name", "ilike", "chair"]]. Omit or use [] to match every record.',
      items: {},
    },
    fields: {
      type: 'array',
      description: 'Field names to read. Omit for id and display_name only.',
      items: { type: 'string' },
      maxItems: 60,
    },
    limit: {
      type: 'integer',
      description: 'Maximum records to return. Defaults to 20, capped at 2000.',
      minimum: 1,
      maximum: 2000,
    },
    offset: {
      type: 'integer',
      description:
        'Records to skip before reading, for paging through a table larger than one call\'s ' +
        'limit. Call again with offset increased by the previous returned count until returned ' +
        'is 0 or less than limit, to have read every record that matched the domain.',
      minimum: 0,
    },
  },
  required: ['model'],
  additionalProperties: false,
} as const;

export const ODOO_AGGREGATE_RECORDS_SCHEMA = {
  type: 'object',
  properties: {
    model: odooModelName,
    domain: {
      type: 'array',
      description:
        'An Odoo domain, e.g. [["state", "=", "sale"]]. Omit or use [] to match every record.',
      items: {},
    },
    fields: {
      type: 'array',
      description:
        'What to compute, one per entry: a field name with an optional ":function" suffix - ' +
        '"amount_total:sum", "id:count", "margin:avg", "date_order:max". Functions: sum, avg, ' +
        'count, count_distinct, min, max.',
      items: { type: 'string' },
      minItems: 1,
      maxItems: 20,
    },
    groupBy: {
      type: 'array',
      description:
        'Fields to group by, e.g. ["state"] or ["partner_id"]. A date/datetime field may take ' +
        'a granularity suffix, e.g. "date_order:month", "date_order:year".',
      items: { type: 'string' },
      minItems: 1,
      maxItems: 5,
    },
    limit: {
      type: 'integer',
      description: 'Maximum groups to return. Defaults to 1000, capped at 1000.',
      minimum: 1,
      maximum: 1000,
    },
  },
  required: ['model', 'fields', 'groupBy'],
  additionalProperties: false,
} as const;


/**
 * Module migration (ADR-098). The two tools read the archive uploaded with the
 * task; neither takes anything that could name another task's archive.
 */
export const MODULE_LIST_FILES_SCHEMA = {
  type: 'object' as const,
  properties: {},
  required: [],
  additionalProperties: false,
};

export const MODULE_READ_FILE_SCHEMA = {
  type: 'object' as const,
  properties: {
    path: {
      type: 'string',
      description: 'File path relative to the module root, as returned by module_list_files',
      maxLength: 512,
    },
  },
  required: ['path'],
  additionalProperties: false,
};

/**
 * module_transform: rewrite the uploaded module so it is compatible with Odoo
 * Online (ADR-098, Phase 2.5). No inputs — the archive is the task's own,
 * resolved from the execution context.
 */
export const MODULE_TRANSFORM_SCHEMA = {
  type: 'object' as const,
  properties: {},
  required: [],
  additionalProperties: false,
};
