import {
  CODEX_CLI_VERSION,
  CODEX_FALLBACK_INSTRUCTIONS,
  applyCodexIdentityHeaders,
  collapseCodexStream,
  shapeCodexBody,
  stripUnsupportedSchemaKeywords,
} from './codex-transport';

/** A response body, typed loosely: these tests assert on its shape. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const read = async (response: Response): Promise<any> => response.json();

const shape = (body: unknown) => JSON.parse(shapeCodexBody(JSON.stringify(body), 'session-1'));

describe('applyCodexIdentityHeaders', () => {
  it('presents the Codex CLI and binds the account', () => {
    const headers = new Headers({ 'user-agent': 'ai-sdk/openai' });
    applyCodexIdentityHeaders(headers, { accountId: 'acct-1', sessionKey: 'row-1' });

    expect(headers.get('user-agent')).toBe(`codex_cli_rs/${CODEX_CLI_VERSION}`);
    expect(headers.get('originator')).toBe('codex_cli_rs');
    expect(headers.get('version')).toBe(CODEX_CLI_VERSION);
    expect(headers.get('session_id')).toBe('row-1');
    expect(headers.get('chatgpt-account-id')).toBe('acct-1');
    expect(headers.get('accept')).toBe('text/event-stream');
  });

  it('omits the account header when there is no account', () => {
    const headers = new Headers();
    applyCodexIdentityHeaders(headers, { sessionKey: 'row-1' });
    expect(headers.has('chatgpt-account-id')).toBe(false);
  });
});

describe('stripUnsupportedSchemaKeywords', () => {
  it('removes uniqueItems and unsupported patterns, keeping the rest', () => {
    const schema = {
      type: 'object',
      properties: {
        tags: { type: 'array', uniqueItems: true, items: { type: 'string' } },
        name: { type: 'string', pattern: '^\\p{L}+$' },
        look: { type: 'string', pattern: '^(?=a)b' },
        plain: { type: 'string', pattern: '^[a-z]+$' },
      },
    };
    expect(stripUnsupportedSchemaKeywords(schema)).toEqual({
      type: 'object',
      properties: {
        tags: { type: 'array', items: { type: 'string' } },
        name: { type: 'string' },
        look: { type: 'string' },
        plain: { type: 'string', pattern: '^[a-z]+$' },
      },
    });
  });

  it('reads a property that is itself called "pattern" or "uniqueItems" as a name, not a keyword', () => {
    const schema = {
      type: 'object',
      properties: { pattern: { type: 'string' }, uniqueItems: { type: 'boolean' } },
    };
    expect(stripUnsupportedSchemaKeywords(schema)).toBe(schema);
  });

  it('leaves enum and default data alone', () => {
    const schema = { enum: [{ uniqueItems: true }], default: { pattern: '\\p{L}' } };
    expect(stripUnsupportedSchemaKeywords(schema)).toBe(schema);
  });

  it('treats an escaped backslash before p as a literal', () => {
    const schema = { type: 'string', pattern: '\\\\p{x}' };
    expect(stripUnsupportedSchemaKeywords(schema)).toBe(schema);
  });

  it('returns the same object when nothing changes', () => {
    const schema = { type: 'object', properties: { a: { type: 'string' } } };
    expect(stripUnsupportedSchemaKeywords(schema)).toBe(schema);
  });
});

describe('shapeCodexBody', () => {
  const base = {
    model: 'gpt-5.6-terra',
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
  };

  it('forces streaming and no storage, and supplies instructions', () => {
    const body = shape(base);
    expect(body.stream).toBe(true);
    expect(body.store).toBe(false);
    expect(body.instructions).toBe(CODEX_FALLBACK_INSTRUCTIONS);
    expect(body.prompt_cache_key).toBe('session-1');
  });

  it('keeps instructions the caller set', () => {
    expect(shape({ ...base, instructions: 'Be brief.' }).instructions).toBe('Be brief.');
  });

  it('drops fields the endpoint refuses', () => {
    const body = shape({
      ...base,
      temperature: 0,
      top_p: 1,
      max_output_tokens: 100,
      parallel_tool_calls: true,
      user: 'u',
      metadata: { a: 1 },
      previous_response_id: 'resp_1',
    });
    for (const key of [
      'temperature',
      'top_p',
      'max_output_tokens',
      'parallel_tool_calls',
      'user',
      'metadata',
      'previous_response_id',
    ]) {
      expect(body).not.toHaveProperty(key);
    }
    expect(body.model).toBe('gpt-5.6-terra');
  });

  it('turns a system message into a developer message', () => {
    const body = shape({
      ...base,
      input: [{ role: 'system', content: 'rules' }, ...base.input],
    });
    expect(body.input[0].role).toBe('developer');
    expect(body.input[1].role).toBe('user');
  });

  it('removes server-minted ids and item references', () => {
    const body = shape({
      ...base,
      input: [
        { type: 'item_reference', id: 'rs_1' },
        'msg_abc',
        { type: 'reasoning', id: 'rs_2', encrypted_content: 'x', summary: [] },
        { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'f', arguments: '{}' },
        { type: 'message', id: 'mine', role: 'user', content: [] },
      ],
    });
    expect(body.input).toEqual([
      { type: 'reasoning', encrypted_content: 'x', summary: [] },
      { type: 'function_call', call_id: 'call_1', name: 'f', arguments: '{}' },
      { type: 'message', id: 'mine', role: 'user', content: [] },
    ]);
  });

  it('substitutes a minimal user turn for an empty input', () => {
    expect(shape({ model: 'm', input: [] }).input[0].role).toBe('user');
  });

  it('asks for reasoning, and for its encrypted content so a tool loop can continue', () => {
    const body = shape(base);
    expect(body.reasoning).toEqual({ effort: 'low', summary: 'auto' });
    expect(body.include).toEqual(['reasoning.encrypted_content']);
  });

  it('respects a caller-set effort, and asks for nothing extra when it is none', () => {
    expect(shape({ ...base, reasoning: { effort: 'high' } }).reasoning.effort).toBe('high');
    expect(shape({ ...base, reasoning: { effort: 'none' } }).include).toBeUndefined();
  });

  it('cleans tool parameter schemas and the structured-output schema', () => {
    const body = shape({
      ...base,
      tools: [
        {
          type: 'function',
          name: 'pick',
          parameters: { type: 'array', uniqueItems: true, items: { type: 'string' } },
        },
      ],
      text: {
        format: {
          type: 'json_schema',
          name: 'plan',
          schema: { type: 'object', properties: { n: { type: 'string', pattern: '\\p{L}' } } },
        },
      },
    });
    expect(body.tools[0].parameters).toEqual({ type: 'array', items: { type: 'string' } });
    expect(body.text.format.schema.properties.n).toEqual({ type: 'string' });
  });

  it('returns a body that is not a JSON object unchanged', () => {
    expect(shapeCodexBody('not json', 'k')).toBe('not json');
    expect(shapeCodexBody('[1,2]', 'k')).toBe('[1,2]');
  });
});

const sse = (...events: unknown[]): Response => {
  const text = events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('');
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
};

const completed = (output: unknown[] = [{ type: 'message', id: 'm1' }]) => ({
  type: 'response.completed',
  response: { id: 'resp_1', status: 'completed', output, usage: { input_tokens: 1, output_tokens: 2 } },
});

describe('collapseCodexStream', () => {
  it('folds a stream into the completed response', async () => {
    const response = await collapseCodexStream(
      sse(
        { type: 'response.created', response: {} },
        { type: 'response.output_text.delta', delta: 'hi' },
        completed(),
        '[DONE]',
      ),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    const body = await read(response);
    expect(body.id).toBe('resp_1');
    expect(body.output).toEqual([{ type: 'message', id: 'm1' }]);
    expect(body.usage.output_tokens).toBe(2);
  });

  it('fills an empty output from the items announced along the way', async () => {
    const item = { type: 'message', id: 'm9', content: [{ type: 'output_text', text: 'ok' }] };
    const response = await collapseCodexStream(
      sse({ type: 'response.output_item.done', item }, completed([])),
    );
    expect((await read(response)).output).toEqual([item]);
  });

  it('reads events split across chunks and with CRLF separators', async () => {
    const payload = `data: ${JSON.stringify(completed())}\r\n\r\n`;
    const half = Math.floor(payload.length / 2);
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(payload.slice(0, half)));
        controller.enqueue(encoder.encode(payload.slice(half)));
        controller.close();
      },
    });
    const response = await collapseCodexStream(
      new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    );
    expect((await read(response)).id).toBe('resp_1');
  });

  it.each([
    ['no content-type', undefined],
    ['application/octet-stream', 'application/octet-stream'],
    ['text/plain', 'text/plain'],
  ])('reads a stream the endpoint labels with %s', async (_name, contentType) => {
    const text = `event: response.completed\ndata: ${JSON.stringify(completed())}\n\n`;
    const bytes = new TextEncoder().encode(text);
    const response = await collapseCodexStream(
      new Response(bytes, { status: 200, headers: contentType ? { 'content-type': contentType } : {} }),
    );
    expect(response.status).toBe(200);
    expect((await read(response)).id).toBe('resp_1');
  });

  it('says what it received when the stream never completes', async () => {
    const odd = await collapseCodexStream(
      new Response('<html>blocked</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    );
    expect(odd.status).toBe(502);
    const message = (await read(odd)).error.message as string;
    expect(message).toContain('text/html');
    expect(message).toContain('<html>blocked</html>');

    const partial = await collapseCodexStream(sse({ type: 'response.created' }));
    expect((await read(partial)).error.message).toContain('events received: response.created');
  });

  it('turns a failure event inside a 200 stream into an error body', async () => {
    const response = await collapseCodexStream(
      sse({ type: 'response.failed', response: { error: { message: 'Selected model is at capacity.' } } }),
    );
    expect(response.status).toBe(502);
    expect((await read(response)).error.message).toBe('Selected model is at capacity.');
  });

  it('turns an error event into an error body', async () => {
    const response = await collapseCodexStream(sse({ type: 'error', message: 'boom' }));
    expect(response.status).toBe(502);
    expect((await read(response)).error.message).toBe('boom');
  });

  it('reports a stream that ends before completing', async () => {
    const response = await collapseCodexStream(sse({ type: 'response.created' }));
    expect(response.status).toBe(502);
    expect((await read(response)).error.message).toContain('ended before it was complete');
  });

  it('reads the endpoint\'s own message from an error status, whatever its shape', async () => {
    const detail = await collapseCodexStream(
      new Response(JSON.stringify({ detail: 'The model does not exist.' }), { status: 400 }),
    );
    expect(detail.status).toBe(400);
    expect((await read(detail)).error.message).toBe('The model does not exist.');

    const nested = await collapseCodexStream(
      new Response(JSON.stringify({ error: { message: 'token_invalid' } }), { status: 401 }),
    );
    expect((await read(nested)).error.message).toBe('token_invalid');

    const plain = await collapseCodexStream(new Response('Bad gateway', { status: 502 }));
    expect((await read(plain)).error.message).toBe('Bad gateway');
  });

  it('passes a non-stream success through untouched', async () => {
    const original = new Response('{"ok":true}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    expect(await collapseCodexStream(original)).toBe(original);
  });
});
