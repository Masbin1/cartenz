import {
  CLAUDE_IDENTITY_PROMPT,
  applyClaudeIdentityHeaders,
  withClaudeIdentity,
} from './claude-oauth-identity';

const system = (body: string) => JSON.parse(body).system;

describe('withClaudeIdentity', () => {
  it('adds the identity line when there is no system prompt', () => {
    const out = withClaudeIdentity(JSON.stringify({ model: 'm', messages: [] }));
    expect(system(out)).toEqual([{ type: 'text', text: CLAUDE_IDENTITY_PROMPT }]);
  });

  it('puts the identity line before a string system prompt and keeps the prompt', () => {
    const out = withClaudeIdentity(JSON.stringify({ system: 'Be brief.', messages: [] }));
    expect(system(out)).toEqual([
      { type: 'text', text: CLAUDE_IDENTITY_PROMPT },
      { type: 'text', text: 'Be brief.' },
    ]);
  });

  it('puts the identity line before existing system blocks, preserving their fields', () => {
    const blocks = [{ type: 'text', text: 'A', cache_control: { type: 'ephemeral' } }];
    const out = withClaudeIdentity(JSON.stringify({ system: blocks }));
    expect(system(out)).toEqual([{ type: 'text', text: CLAUDE_IDENTITY_PROMPT }, ...blocks]);
  });

  it('does not add the line twice', () => {
    const once = withClaudeIdentity(JSON.stringify({ messages: [] }));
    expect(withClaudeIdentity(once)).toBe(once);
  });

  it('leaves the rest of the body alone', () => {
    const body = { model: 'claude-sonnet-4-5', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] };
    const out = JSON.parse(withClaudeIdentity(JSON.stringify(body)));
    expect(out.model).toBe(body.model);
    expect(out.messages).toEqual(body.messages);
  });

  it('returns anything that is not a JSON object unchanged', () => {
    for (const body of ['not json', '[]', '"text"', 'null', '']) {
      expect(withClaudeIdentity(body)).toBe(body);
    }
  });
});

describe('applyClaudeIdentityHeaders', () => {
  it('enables OAuth tokens and names the client', () => {
    const headers = new Headers();
    applyClaudeIdentityHeaders(headers);
    expect(headers.get('anthropic-beta')).toContain('oauth-2025-04-20');
    expect(headers.get('user-agent')).toMatch(/^claude-cli\//);
    expect(headers.get('x-app')).toBe('cli');
  });

  it('keeps beta flags the SDK already set, without duplicating', () => {
    const headers = new Headers({ 'anthropic-beta': 'structured-outputs-2025-11-13, oauth-2025-04-20' });
    applyClaudeIdentityHeaders(headers);
    const flags = (headers.get('anthropic-beta') ?? '').split(',');
    expect(flags).toContain('structured-outputs-2025-11-13');
    expect(flags.filter((flag) => flag === 'oauth-2025-04-20')).toHaveLength(1);
  });

  it('replaces a suffixed user agent rather than appending to it', () => {
    const headers = new Headers({ 'user-agent': 'ai-sdk/anthropic/3.0.114' });
    applyClaudeIdentityHeaders(headers);
    expect(headers.get('user-agent')).not.toContain('ai-sdk');
  });

  it('does not touch Authorization', () => {
    const headers = new Headers({ authorization: 'Bearer keep-me' });
    applyClaudeIdentityHeaders(headers);
    expect(headers.get('authorization')).toBe('Bearer keep-me');
  });
});
