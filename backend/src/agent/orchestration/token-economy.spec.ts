import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AiSdkModelProvider } from '../model/ai-sdk-model-provider';
import type { AppConfig } from '../../core/config/configuration';
import { odooOnlinePlanSchema } from './plan-schema';

/**
 * Token economy and "the run must end in an answer" (ADR-096 follow-up).
 *
 * Against a real HTTP endpoint speaking the OpenAI chat-completions shape, so
 * what is asserted is what the SDK actually sends and counts - not a mock of it.
 */

const config = {
  ai: {
    temperature: 0,
    maxOutputTokens: 512,
    requestTimeoutMs: 10000,
    structuredOutputs: false,
    structuredMaxAttempts: 1,
  },
} as unknown as AppConfig;

describe('the tool loop, against a live endpoint', () => {
  let server: Server;
  let baseUrl: string;
  let received: Record<string, unknown>[];

  /** Every reply calls the tool, until the request withholds tools. */
  const toolCallReply = (n: number) => ({
    id: `c${n}`,
    object: 'chat.completion',
    created: 0,
    model: 'test-model',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: `t${n}`, type: 'function', function: { name: 'read_thing', arguments: '{}' } },
          ],
        },
        finish_reason: 'tool_calls',
      },
    ],
    usage: { prompt_tokens: 1000 * n, completion_tokens: 10, total_tokens: 1000 * n + 10 },
  });

  const answerReply = (n: number) => ({
    id: `c${n}`,
    object: 'chat.completion',
    created: 0,
    model: 'test-model',
    choices: [
      { index: 0, message: { role: 'assistant', content: 'Here is what I found.' }, finish_reason: 'stop' },
    ],
    usage: { prompt_tokens: 1000 * n, completion_tokens: 20, total_tokens: 1000 * n + 20 },
  });

  beforeEach(async () => {
    received = [];
    server = createServer((request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
        received.push(body);
        const n = received.length;
        // An endpoint that keeps exploring for as long as it is allowed to.
        const toolsWithheld = body.tool_choice === 'none' || !body.tools;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(toolsWithheld ? answerReply(n) : toolCallReply(n)));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const run = (maxSteps: number) =>
    new AiSdkModelProvider(config, {
      provider: 'openai-compatible',
      baseUrl,
      model: 'test-model',
      apiKey: 'test',
      structuredOutputs: false,
    }).runToolLoop({
      system: 's',
      parts: [{ label: 'Question', content: 'why is it 0?' }],
      tools: [
        {
          name: 'read_thing',
          description: 'Reads a thing',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
      ],
      execute: async () => ({ result: { ok: true } }),
      maxSteps,
      maxToolCalls: 50,
    });

  it('ends a budget-exhausting run with an answer instead of a tool call', async () => {
    const result = await run(4);

    expect(received).toHaveLength(4);
    expect(received.slice(0, 3).every((body) => body.tool_choice !== 'none')).toBe(true);
    expect(received[3].tool_choice).toBe('none');
    expect(result.value.summary).toBe('Here is what I found.');
  });

  it('tells the last step it is the last, so the answer states what is still open', async () => {
    await run(3);

    const systemOf = (body: Record<string, unknown>) =>
      JSON.stringify((body.messages as { role: string; content: unknown }[]).filter((m) => m.role === 'system'));

    expect(systemOf(received[2])).toContain('This is your last step in this run');
    expect(systemOf(received[2])).toContain('what you could not check yet');
    expect(systemOf(received[0])).not.toContain('last step');
    expect(systemOf(received[1])).not.toContain('last step');
  });

  it('records the tokens of every step, not only the last one', async () => {
    const result = await run(3);

    // 1000 + 2000 + 3000 prompt tokens across the three requests.
    expect(result.usage.inputTokens).toBe(6000);
    expect(result.usage.outputTokens).toBe(10 + 10 + 20);
  });

  it('leaves a single-step budget tool-capable', async () => {
    await run(1);

    expect(received).toHaveLength(1);
    expect(received[0].tool_choice).not.toBe('none');
  });
});

describe('an Odoo Online plan that only reads', () => {
  it('is a field of the plan, false unless the model says otherwise', () => {
    const base = {
      summary: 'Investigate why August carry forward is 0 on x_incentive_period.',
      odooVersion: '19.0',
      steps: [{ order: 1, title: 'Read July', detail: 'Read the July target records.' }],
      risks: [],
    };

    expect(odooOnlinePlanSchema.parse(base).readOnly).toBe(false);
    expect(odooOnlinePlanSchema.parse({ ...base, readOnly: true }).readOnly).toBe(true);
  });

  const workflow = readFileSync(join(__dirname, 'agent-workflow.ts'), 'utf8');

  it('settles an answered read-only plan through testing, not as "changed nothing"', () => {
    const start = workflow.indexOf('if (applied.length === 0 && snapshot.plan?.readOnly === true)');
    const strict = workflow.indexOf('changed nothing on the Odoo Online instance');
    expect(start).toBeGreaterThan(-1);
    expect(start).toBeLessThan(strict);
    const branch = workflow.slice(start, strict);
    expect(branch).toMatch(/saveAnswer/);
    expect(branch).toMatch(/'implementing', 'testing'/);
    expect(branch).toMatch(/produced no answer/);
  });

  it('skips the verification pass for a read-only plan', () => {
    const validate = workflow.slice(workflow.indexOf('private async validateOdooOnline'));
    const readOnly = validate.indexOf('snapshot.plan?.readOnly === true');
    const verify = validate.indexOf('this.verifyOdooOnline(snapshot)');
    expect(readOnly).toBeGreaterThan(-1);
    expect(readOnly).toBeLessThan(verify);
  });
});

describe('a chat task on Odoo Online', () => {
  const workflow = readFileSync(join(__dirname, 'agent-workflow.ts'), 'utf8');

  it('goes from analysis straight to the conversation, without a plan', () => {
    const analyse = workflow.slice(
      workflow.indexOf('private async analyzeOdooOnline'),
      workflow.indexOf('private async planOdooOnline'),
    );
    expect(analyse).toMatch(/snapshot\.kind === 'chat' \? 'implementing' : 'planning'/);
    expect(analyse).not.toMatch(/transition\(snapshot\.taskId, 'analyzing', 'planning'\)/);
  });
});

describe('a local-only project (ADR-055)', () => {
  const read = (file: string) => readFileSync(join(__dirname, file), 'utf8');

  it('passes the restriction on from the planner, both modes', () => {
    const planner = read('model-agent-planner.ts');
    const calls = planner.match(/this\.providers\.forProject\([^;]*\);/gs) ?? [];
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call).toMatch(/localOnly: input\.localProviderOnly/);
  });

  it('passes the restriction on from the chat loop', () => {
    const chat = read('model-chat-loop.ts');
    const call = chat.match(/this\.providers\.forProject\([^;]*\);/s)?.[0] ?? '';
    expect(call).toMatch(/localOnly: input\.localProviderOnly/);
  });
});
