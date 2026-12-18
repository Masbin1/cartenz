/**
 * What a request made with a Claude subscription token must look like.
 *
 * Taken from 9router (open-sse/providers/shared.js and utils/claudeCloaking.js,
 * MIT licence, Copyright (c) 2024-2026 decolua and contributors), and kept to the
 * minimum: the beta flag that enables OAuth tokens, a client identification, and
 * the identity line the Claude Code CLI puts first in its system prompt.
 *
 * Deliberately NOT carried over: 9router's tool-name obfuscation
 * (`claudeCloaking.js`) and its full SDK fingerprint headers. Add more here only
 * when a live request is shown to be refused without it.
 *
 * See the note at the top of `claude-oauth.ts`: these requests present as the
 * Claude Code CLI. That is a provider-terms risk accepted by the product owner.
 */

/** Pinned. Bump only if the service starts refusing the value. */
export const CLAUDE_CLI_VERSION = '2.1.337';

export const CLAUDE_IDENTITY_PROMPT =
  "You are Claude Code, Anthropic's official CLI for Claude.";

const OAUTH_BETAS = [
  'claude-code-20250219',
  'oauth-2025-04-20',
  'interleaved-thinking-2025-05-14',
];

/**
 * Applies the identity to a request's headers, in place.
 *
 * Merges rather than replaces `anthropic-beta`, because the SDK adds flags of its
 * own for features it uses, and dropping those would break the request. The
 * user agent is replaced outright: the SDK appends its own suffix to whatever it
 * is given, and a suffixed value would not name the client at all. `Authorization`
 * is set by the caller, per request, from a fresh token.
 */
export function applyClaudeIdentityHeaders(headers: Headers): void {
  const betas = new Set(OAUTH_BETAS);
  for (const flag of (headers.get('anthropic-beta') ?? '').split(',')) {
    const trimmed = flag.trim();
    if (trimmed) betas.add(trimmed);
  }
  headers.set('anthropic-beta', [...betas].join(','));
  headers.set('user-agent', `claude-cli/${CLAUDE_CLI_VERSION} (external, cli)`);
  headers.set('x-app', 'cli');
}

type SystemBlock = { type: 'text'; text: string; [key: string]: unknown };

function hasIdentity(system: unknown): boolean {
  if (typeof system === 'string') return system.includes(CLAUDE_IDENTITY_PROMPT);
  if (Array.isArray(system)) {
    return system.some(
      (block) =>
        block &&
        typeof block === 'object' &&
        typeof (block as SystemBlock).text === 'string' &&
        (block as SystemBlock).text.includes(CLAUDE_IDENTITY_PROMPT),
    );
  }
  return false;
}

/**
 * Puts the identity line first in the request's `system`, as the CLI does, and
 * keeps the caller's own system prompt after it. Returns the body untouched when
 * the line is already there or when it is not a JSON object.
 */
export function withClaudeIdentity(body: string): string {
  let parsed: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(body);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return body;
    parsed = value as Record<string, unknown>;
  } catch {
    return body;
  }

  if (hasIdentity(parsed.system)) return body;

  const identity: SystemBlock = { type: 'text', text: CLAUDE_IDENTITY_PROMPT };
  const existing = parsed.system;

  if (Array.isArray(existing)) {
    parsed.system = [identity, ...existing];
  } else if (typeof existing === 'string' && existing.trim()) {
    parsed.system = [identity, { type: 'text', text: existing }];
  } else {
    parsed.system = [identity];
  }

  return JSON.stringify(parsed);
}
