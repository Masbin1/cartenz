/**
 * How a request to the Codex route is shaped, and how its answer is read.
 *
 * The Codex endpoint (`chatgpt.com/backend-api/codex/responses`) speaks the OpenAI
 * Responses format but is stricter than the public API, and it only answers as a
 * stream. Cartenz asks for one complete answer, so this module does three things
 * around the AI SDK's call: it presents the Codex CLI identity, trims the body to
 * what the endpoint accepts, and folds the stream back into one response.
 *
 * Derived from 9router's open-sse/executors/codex.js and
 * open-sse/utils/codexToolSchema.js (MIT licence, Copyright (c) 2024-2026 decolua
 * and contributors), reduced to what a non-streaming, non-lite caller needs.
 * Everything here is pure, so it is tested without a network.
 */

/** The Codex CLI version presented to the backend. Newer models refuse older ones. */
export const CODEX_CLI_VERSION = '0.177.1';

/** Reasoning effort when the caller sets none. 9router's default for these models. */
export const CODEX_DEFAULT_REASONING_EFFORT = 'low';

/**
 * Sent when a request has no instructions: the endpoint refuses an empty field.
 * The task's own system prompt travels in the conversation as a developer message,
 * so this only has to be present and truthful.
 */
export const CODEX_FALLBACK_INSTRUCTIONS =
  'You are a coding agent. Follow the developer instructions given in the conversation exactly.';

/** The longest a single call may wait for the stream to finish. */
export const CODEX_CALL_TIMEOUT_MS = 5 * 60 * 1000;

/** A stream larger than this is a fault, not an answer. */
const MAX_STREAM_BYTES = 32 * 1024 * 1024;

export function applyCodexIdentityHeaders(
  headers: Headers,
  identity: { readonly accountId?: string; readonly sessionKey: string },
): void {
  headers.set('originator', 'codex_cli_rs');
  headers.set('user-agent', `codex_cli_rs/${CODEX_CLI_VERSION}`);
  headers.set('version', CODEX_CLI_VERSION);
  headers.set('session_id', identity.sessionKey);
  headers.set('accept', 'text/event-stream');
  if (identity.accountId) headers.set('chatgpt-account-id', identity.accountId);
}

// ---------------------------------------------------------------------------
// Tool schemas
// ---------------------------------------------------------------------------

// `\p{...}` / `\P{...}` preceded by an odd number of backslashes; an even count
// means the backslash is itself escaped, so `\\p{Cc}` is a literal "p".
const UNICODE_PROPERTY_ESCAPE = /(^|[^\\])(\\\\)*\\[pP]\{/;

function hasLookaround(pattern: string): boolean {
  let inClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === '\\') i += 1;
    else if (inClass) {
      if (char === ']') inClass = false;
    } else if (char === '[') inClass = true;
    else if (char === '(' && /^\(\?<?[=!]/.test(pattern.slice(i, i + 4))) return true;
  }
  return false;
}

function unsupportedPattern(value: unknown): boolean {
  return (
    typeof value === 'string' && (UNICODE_PROPERTY_ESCAPE.test(value) || hasLookaround(value))
  );
}

/**
 * Removes the JSON Schema keywords the Codex validator rejects: a `pattern` using
 * Unicode property escapes or lookaround, and `uniqueItems`. A request carrying
 * one fails identically on every account, so it is cleaned here rather than
 * retried. Nothing else is touched: `properties`, `$defs` and `definitions` are
 * maps whose keys are arbitrary names, and `default` and `enum` hold data.
 *
 * Returns the original object when nothing needed removing.
 */
export function stripUnsupportedSchemaKeywords<T>(node: T): T {
  if (Array.isArray(node)) {
    let changed = false;
    const next = node.map((item) => {
      const cleaned = stripUnsupportedSchemaKeywords(item);
      if (cleaned !== item) changed = true;
      return cleaned;
    });
    return (changed ? next : node) as T;
  }
  if (!node || typeof node !== 'object') return node;

  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if ((key === 'pattern' && unsupportedPattern(value)) || key === 'uniqueItems') {
      changed = true;
      continue;
    }
    if (
      (key === 'properties' || key === '$defs' || key === 'definitions') &&
      value &&
      typeof value === 'object' &&
      !Array.isArray(value)
    ) {
      let mapChanged = false;
      const mapped: Record<string, unknown> = {};
      for (const [name, schema] of Object.entries(value as Record<string, unknown>)) {
        const cleaned = stripUnsupportedSchemaKeywords(schema);
        if (cleaned !== schema) mapChanged = true;
        mapped[name] = cleaned;
      }
      if (mapChanged) changed = true;
      next[key] = mapChanged ? mapped : value;
      continue;
    }
    if (key === 'default' || key === 'enum') {
      next[key] = value;
      continue;
    }
    const cleaned = stripUnsupportedSchemaKeywords(value);
    if (cleaned !== value) changed = true;
    next[key] = cleaned;
  }
  return (changed ? next : node) as T;
}

// ---------------------------------------------------------------------------
// Request body
// ---------------------------------------------------------------------------

/** The only fields the endpoint accepts. Anything else is refused, so it is dropped. */
const ACCEPTED_FIELDS = new Set([
  'model',
  'input',
  'instructions',
  'tools',
  'tool_choice',
  'stream',
  'store',
  'reasoning',
  'service_tier',
  'include',
  'prompt_cache_key',
  'client_metadata',
  'text',
]);

/** Ids the server minted. With `store: false` it cannot resolve them again. */
const SERVER_ID = /^(rs|fc|resp|msg)_/;

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function normaliseInput(input: unknown): unknown {
  if (!Array.isArray(input)) return input;
  const items: unknown[] = [];
  for (const item of input) {
    if (typeof item === 'string' && SERVER_ID.test(item)) continue;
    if (!isRecord(item)) {
      items.push(item);
      continue;
    }
    if (item.type === 'item_reference') continue;
    const next: Json = { ...item };
    // The system role is a developer message here, which keeps it in the cacheable prefix.
    if (next.role === 'system' && (!next.type || next.type === 'message')) next.role = 'developer';
    if (typeof next.id === 'string' && SERVER_ID.test(next.id)) delete next.id;
    items.push(next);
  }
  return items;
}

/**
 * Turns the body the AI SDK built into one the Codex endpoint accepts.
 * A body that is not a JSON object is returned unchanged, so the endpoint's own
 * error reaches the person rather than a parse failure here.
 */
export function shapeCodexBody(raw: string, promptCacheKey: string): string {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (!isRecord(body)) return raw;

  const shaped: Json = {};
  for (const [key, value] of Object.entries(body)) {
    if (ACCEPTED_FIELDS.has(key)) shaped[key] = value;
  }

  shaped.input = normaliseInput(shaped.input);
  if (!Array.isArray(shaped.input) || shaped.input.length === 0) {
    shaped.input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '...' }] }];
  }

  if (Array.isArray(shaped.tools)) {
    shaped.tools = shaped.tools.map((tool) =>
      isRecord(tool) && isRecord(tool.parameters)
        ? { ...tool, parameters: stripUnsupportedSchemaKeywords(tool.parameters) }
        : tool,
    );
  }
  if (isRecord(shaped.text) && isRecord(shaped.text.format) && isRecord(shaped.text.format.schema)) {
    shaped.text = {
      ...shaped.text,
      format: {
        ...shaped.text.format,
        schema: stripUnsupportedSchemaKeywords(shaped.text.format.schema),
      },
    };
  }

  shaped.stream = true;
  shaped.store = false;
  if (typeof shaped.instructions !== 'string' || shaped.instructions.trim() === '') {
    shaped.instructions = CODEX_FALLBACK_INSTRUCTIONS;
  }
  if (!shaped.prompt_cache_key) shaped.prompt_cache_key = promptCacheKey;

  const reasoning: Json = isRecord(shaped.reasoning) ? { ...shaped.reasoning } : {};
  if (!reasoning.effort) reasoning.effort = CODEX_DEFAULT_REASONING_EFFORT;
  if (!reasoning.summary) reasoning.summary = 'auto';
  shaped.reasoning = reasoning;
  // The backend needs the encrypted reasoning back on later turns of a tool loop,
  // because nothing is stored server-side.
  if (reasoning.effort !== 'none') {
    const include = Array.isArray(shaped.include) ? [...shaped.include] : [];
    if (!include.includes('reasoning.encrypted_content')) include.push('reasoning.encrypted_content');
    shaped.include = include;
  }

  return JSON.stringify(shaped);
}

// ---------------------------------------------------------------------------
// Response
// ---------------------------------------------------------------------------

function errorResponse(status: number, message: string, code?: string): Response {
  return new Response(JSON.stringify({ error: { message, ...(code ? { code } : {}) } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** The readable message in an error body, whatever shape the endpoint used. */
function messageFrom(value: unknown, depth = 0): string | null {
  if (typeof value === 'string') return value.trim() || null;
  if (!isRecord(value) || depth > 4) return null;
  for (const key of ['message', 'detail', 'error']) {
    const found = messageFrom(value[key], depth + 1);
    if (found) return found;
  }
  return null;
}

/**
 * Reads a server-sent-event stream until the response is complete and returns it
 * as one ordinary JSON response, the shape a non-streaming call expects.
 *
 * The completed event normally carries the whole answer. When its `output` is
 * empty (the endpoint has been seen to do that) the items announced one by one
 * along the way are used instead.
 *
 * An error status, or an error event inside a 200 stream, becomes a JSON error
 * body the SDK can read, with the endpoint's own words in it.
 */
export async function collapseCodexStream(response: Response): Promise<Response> {
  const type = response.headers.get('content-type') ?? '';

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    let message: string | null = null;
    try {
      message = messageFrom(JSON.parse(text));
    } catch {
      message = text.trim().slice(0, 500) || null;
    }
    return errorResponse(response.status, message ?? `The Codex service answered HTTP ${response.status}.`);
  }
  // Only a body that says it is JSON is passed through. The endpoint's header for
  // a stream cannot be relied on (a first version waited for `text/event-stream`
  // and handed the raw stream to the JSON reader, which failed with "Invalid JSON
  // response" on an HTTP 200), so anything else is read as a stream.
  if (type.includes('application/json') || !response.body) return response;

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const items: unknown[] = [];
  /** Event types seen, in order, so a stream that never completes can say what it did send. */
  const seen: string[] = [];
  let sample = '';
  let buffer = '';
  let received = 0;
  let final: Json | null = null;

  const handle = (rawEvent: string): Response | null => {
    const data = rawEvent
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n')
      .trim();
    if (!data || data === '[DONE]') return null;

    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      return null;
    }
    if (!isRecord(event)) return null;
    if (typeof event.type === 'string' && seen.length < 12) seen.push(event.type);

    switch (event.type) {
      case 'response.output_item.done':
        if (isRecord(event.item)) items.push(event.item);
        return null;
      case 'response.completed':
      case 'response.incomplete':
        if (isRecord(event.response)) final = event.response;
        return null;
      case 'response.failed': {
        const failed = isRecord(event.response) ? event.response.error : null;
        return errorResponse(502, messageFrom(failed) ?? 'The Codex service reported a failure.');
      }
      case 'error':
        return errorResponse(502, messageFrom(event) ?? 'The Codex service reported an error.');
      default:
        return null;
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > MAX_STREAM_BYTES) {
        return errorResponse(502, 'The Codex response was larger than the permitted size.');
      }
      const text = decoder.decode(value, { stream: true });
      if (sample.length < 300) sample += text.slice(0, 300 - sample.length);
      buffer += text;

      let boundary: number;
      while ((boundary = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const rawEvent = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, '');
        const failure = handle(rawEvent);
        if (failure) return failure;
      }
      if (final) break;
    }
    if (!final && buffer.trim()) {
      const failure = handle(buffer);
      if (failure) return failure;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  if (!final) {
    // Say what arrived. Without this a malformed answer is indistinguishable from
    // a dropped connection, and nothing in the logs explains it.
    const detail = seen.length
      ? `events received: ${seen.join(', ')}`
      : `no events were recognised; the body began: ${JSON.stringify(sample.slice(0, 200))}`;
    return errorResponse(
      502,
      `The Codex response ended before it was complete (content-type "${type || 'none'}"; ${detail}).`,
    );
  }

  const completed: Json = { ...(final as Json) };
  if (!Array.isArray(completed.output) || completed.output.length === 0) completed.output = items;
  return new Response(JSON.stringify(completed), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}
