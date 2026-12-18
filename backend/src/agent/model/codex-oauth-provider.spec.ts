import { z } from 'zod';
import { AiSdkModelProvider } from './ai-sdk-model-provider';
import type { AppConfig } from '../../core/config/configuration';

/**
 * The Codex route end to end through the real AI SDK, with only the network
 * replaced. What matters here is on the wire: the identity headers, a body the
 * Codex endpoint accepts, and a streamed answer folded back into the one response
 * the SDK waits for. A mock of the SDK would agree with whatever we built, so the
 * SDK itself runs.
 */

const config = {
  ai: {
    temperature: 0,
    maxOutputTokens: 512,
    requestTimeoutMs: 10000,
    structuredOutputs: true,
    structuredMaxAttempts: 2,
  },
} as unknown as AppConfig;

interface Captured {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

const responseObject = (output: unknown[]) => ({
  id: 'resp_1',
  object: 'response',
  created_at: 1,
  status: 'completed',
  model: 'gpt-5.6-terra',
  output,
  usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 },
});

const message = (text: string) => ({
  type: 'message',
  id: 'msg_1',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }],
});

const functionCall = (name: string, args: unknown) => ({
  type: 'function_call',
  id: 'fc_1',
  call_id: 'call_1',
  name,
  arguments: JSON.stringify(args),
  status: 'completed',
});

/** Server-sent events, as the Codex endpoint sends them. */
const stream = (output: unknown[]): Response => {
  const events = [
    { type: 'response.created', response: { id: 'resp_1' } },
    ...output.map((item) => ({ type: 'response.output_item.done', item })),
    // The completed event with an empty output, as the endpoint has been seen to send.
    { type: 'response.completed', response: { ...responseObject([]), output: [] } },
  ];
  const text = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
};

describe('the Codex route through the AI SDK', () => {
  let captured: Captured[];
  let answers: Array<() => Response>;
  let credentials: jest.Mock;

  beforeEach(() => {
    captured = [];
    answers = [];
    credentials = jest.fn(async () => ({ accessToken: 'tok-1', accountId: 'acct-1' }));

    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      captured.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)),
      });
      const next = answers.shift();
      if (!next) throw new Error('unexpected extra request');
      return next();
    });
  });

  afterEach(() => jest.restoreAllMocks());

  const build = () =>
    new AiSdkModelProvider(config, {
      provider: 'codex-oauth',
      model: 'gpt-5.6-terra',
      apiKey: '',
      codexCredentials: credentials,
      connectionId: 'row-1',
    });

  it('sends the Codex identity, the account and a body the endpoint accepts', async () => {
    answers.push(() => stream([message(JSON.stringify({ summary: 'ok', steps: ['a'] }))]));

    await build().generateStructured({
      system: 'You are the planner.',
      parts: [{ label: 'Request', content: 'Add a field.' }],
      schema: z.object({ summary: z.string(), steps: z.array(z.string()) }),
      schemaName: 'Plan',
    });

    const [call] = captured;
    expect(call.url).toBe('https://chatgpt.com/backend-api/codex/responses');
    expect(call.headers.get('authorization')).toBe('Bearer tok-1');
    expect(call.headers.get('chatgpt-account-id')).toBe('acct-1');
    expect(call.headers.get('originator')).toBe('codex_cli_rs');
    expect(call.headers.get('session_id')).toBe('row-1');
    expect(call.headers.get('user-agent')).toMatch(/^codex_cli_rs\//);

    expect(call.body.stream).toBe(true);
    expect(call.body.store).toBe(false);
    expect(call.body.instructions).toBeTruthy();
    for (const refused of ['temperature', 'top_p', 'max_output_tokens', 'parallel_tool_calls']) {
      expect(call.body).not.toHaveProperty(refused);
    }
    // The system prompt travels as a developer message.
    expect(JSON.stringify(call.body.input)).toContain('You are the planner.');
    expect(JSON.stringify(call.body.input)).not.toContain('"role":"system"');
  });

  it('returns a structured value from a streamed answer', async () => {
    answers.push(() => stream([message(JSON.stringify({ summary: 'ok', steps: ['a', 'b'] }))]));

    const result = await build().generateStructured({
      system: 's',
      parts: [{ label: 'Request', content: 'x' }],
      schema: z.object({ summary: z.string(), steps: z.array(z.string()) }),
      schemaName: 'Plan',
    });

    expect(result.value).toEqual({ summary: 'ok', steps: ['a', 'b'] });
    expect(result.usage.inputTokens).toBe(3);
    expect(result.usage.outputTokens).toBe(4);
  });

  it('asks for a fresh token on every request', async () => {
    answers.push(() => stream([message(JSON.stringify({ summary: 'a', steps: [] }))]));
    answers.push(() => stream([message(JSON.stringify({ summary: 'b', steps: [] }))]));
    const provider = build();
    const request = {
      system: 's',
      parts: [{ label: 'Request', content: 'x' }],
      schema: z.object({ summary: z.string(), steps: z.array(z.string()) }),
      schemaName: 'Plan',
    };

    await provider.generateStructured(request);
    credentials.mockResolvedValueOnce({ accessToken: 'tok-2', accountId: 'acct-1' });
    await provider.generateStructured(request);

    expect(captured[0].headers.get('authorization')).toBe('Bearer tok-1');
    expect(captured[1].headers.get('authorization')).toBe('Bearer tok-2');
  });

  it('runs a tool loop: the call is made, and its result is sent back with the call itself', async () => {
    answers.push(() => stream([functionCall('lookup', { q: 'x' })]));
    answers.push(() => stream([message('All done.')]));
    const execute = jest.fn(async () => ({ result: { found: true } }));

    const outcome = await build().runToolLoop({
      system: 's',
      parts: [{ label: 'Request', content: 'Look it up.' }],
      tools: [
        {
          name: 'lookup',
          description: 'Looks something up',
          parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
        },
      ],
      execute,
      maxSteps: 4,
      maxToolCalls: 4,
    });

    expect(execute).toHaveBeenCalledWith('lookup', { q: 'x' });
    expect(outcome.value.toolCalls).toBe(1);
    expect(outcome.value.summary).toContain('All done.');

    // The second request has to carry the call and its output: the endpoint stores
    // nothing, so a bare output (or a reference to a stored item) is refused.
    const second = captured[1].body.input as Array<Record<string, unknown>>;
    const types = second.map((item) => item.type);
    expect(types).toContain('function_call');
    expect(types).toContain('function_call_output');
    expect(types).not.toContain('item_reference');
    expect(JSON.stringify(second)).not.toMatch(/"id":"(fc|rs|msg|resp)_/);
  });

  it('carries the model\'s encrypted reasoning from one step to the next, without server ids', async () => {
    const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'ENC' };
    answers.push(() => stream([reasoning, functionCall('lookup', { q: 'x' })]));
    answers.push(() => stream([message('Done.')]));

    await build().runToolLoop({
      system: 's',
      parts: [{ label: 'Request', content: 'Look it up.' }],
      tools: [
        {
          name: 'lookup',
          description: 'Looks something up',
          parameters: { type: 'object', properties: { q: { type: 'string' } } },
        },
      ],
      execute: async () => ({ result: { found: true } }),
      maxSteps: 4,
      maxToolCalls: 4,
    });

    const second = captured[1].body.input as Array<Record<string, unknown>>;
    if (process.env.SHOW_BODY) console.log(JSON.stringify(second, null, 1));
    expect(second.map((item) => item.type)).not.toContain('item_reference');
    expect(JSON.stringify(second)).toContain('ENC');
    expect(JSON.stringify(second)).not.toMatch(/"id":"(fc|rs|msg|resp)_/);
    // The tool call and its output still travel together.
    expect(second.map((item) => item.type)).toEqual(
      expect.arrayContaining(['function_call', 'function_call_output']),
    );
  });

  it('surfaces the endpoint\'s own message when a request is refused', async () => {
    answers.push(
      () => new Response(JSON.stringify({ detail: 'The model does not exist.' }), { status: 400 }),
    );

    await expect(
      build().generateStructured({
        system: 's',
        parts: [{ label: 'Request', content: 'x' }],
        schema: z.object({ summary: z.string() }),
        schemaName: 'Plan',
      }),
    ).rejects.toThrow(/The model does not exist/);
  });

  it('refuses to build without a sign-in attached', () => {
    expect(
      () =>
        new AiSdkModelProvider(config, {
          provider: 'codex-oauth',
          model: 'gpt-5.6-terra',
          apiKey: '',
        }),
    ).toThrow(/no sign-in attached/);
  });
});
