import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * The GitHub deploy webhook's rules (ADR-096 §9), pure so they are tested
 * without a server.
 */

/**
 * True when `header` is GitHub's `X-Hub-Signature-256` for `rawBody` under
 * `secret`. Constant-time; a missing, malformed or wrong-length header is
 * simply false.
 */
export function verifyGitHubSignature(
  rawBody: Buffer,
  secret: string,
  header: string | undefined,
): boolean {
  if (!header || !header.startsWith('sha256=')) return false;
  const given = Buffer.from(header.slice('sha256='.length), 'hex');
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  if (given.length !== expected.length) return false;
  return timingSafeEqual(given, expected);
}

export interface WebhookEnvironment {
  readonly branch: string;
  readonly kind: 'production' | 'staging' | 'development';
}

export type PushDecision =
  | { readonly action: 'deploy'; readonly branch: string; readonly commit: string | null }
  | { readonly action: 'ignore'; readonly reason: string };

/** Branch names a webhook never deploys, whatever environment row claims them. */
const NEVER_DEPLOYED = new Set(['main', 'master', 'production']);

/**
 * Decides what a verified delivery does.
 *
 * Deploys only when every one of these holds:
 *  - the event is a `push` to a branch (not a tag, not a deletion);
 *  - the branch is the one the instance serves now (`instanceBranch`);
 *  - that branch is a `staging` or `development` environment of the project;
 *  - it is not `main`/`master`/`production`, which go through ADR-057's
 *    approved "Ship to production" only.
 *
 * Everything else is acknowledged and ignored, with the reason recorded.
 */
export function decidePush(
  event: string | undefined,
  payload: unknown,
  environments: readonly WebhookEnvironment[],
  instanceBranch: string | null,
): PushDecision {
  if (event === 'ping') return { action: 'ignore', reason: 'ping' };
  if (event !== 'push') return { action: 'ignore', reason: `event "${event ?? 'none'}" is not a push` };

  const body = (payload ?? {}) as { ref?: unknown; deleted?: unknown; after?: unknown };
  if (typeof body.ref !== 'string' || !body.ref.startsWith('refs/heads/')) {
    return { action: 'ignore', reason: 'not a branch push' };
  }
  if (body.deleted === true) return { action: 'ignore', reason: 'branch deleted' };

  const branch = body.ref.slice('refs/heads/'.length);
  if (NEVER_DEPLOYED.has(branch.toLowerCase())) {
    return { action: 'ignore', reason: `"${branch}" is never deployed by a webhook; ship it with approval` };
  }

  const environment = environments.find((env) => env.branch === branch);
  if (!environment || (environment.kind !== 'staging' && environment.kind !== 'development')) {
    return {
      action: 'ignore',
      reason: `"${branch}" is not a staging or development environment of this project`,
    };
  }

  if (!instanceBranch || instanceBranch !== branch) {
    return {
      action: 'ignore',
      reason: `the instance serves "${instanceBranch ?? 'nothing'}", not "${branch}"`,
    };
  }

  const commit = typeof body.after === 'string' && /^[0-9a-f]{40}$/.test(body.after) ? body.after : null;
  return { action: 'deploy', branch, commit };
}
