import { createHmac } from 'node:crypto';
import { decidePush, verifyGitHubSignature, type WebhookEnvironment } from './deploy-webhook';

const SECRET = 'a'.repeat(64);

function sign(body: Buffer, secret = SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

describe('verifyGitHubSignature (ADR-096 §9)', () => {
  const body = Buffer.from('{"ref":"refs/heads/staging"}');

  it('accepts the signature GitHub would send', () => {
    expect(verifyGitHubSignature(body, SECRET, sign(body))).toBe(true);
  });

  it('rejects a wrong secret, a changed body, and malformed headers', () => {
    expect(verifyGitHubSignature(body, SECRET, sign(body, 'b'.repeat(64)))).toBe(false);
    expect(verifyGitHubSignature(Buffer.from(`${body} `), SECRET, sign(body))).toBe(false);
    expect(verifyGitHubSignature(body, SECRET, undefined)).toBe(false);
    expect(verifyGitHubSignature(body, SECRET, '')).toBe(false);
    expect(verifyGitHubSignature(body, SECRET, sign(body).replace('sha256=', 'sha1='))).toBe(false);
    expect(verifyGitHubSignature(body, SECRET, 'sha256=abcd')).toBe(false);
    expect(verifyGitHubSignature(body, SECRET, 'sha256=zz')).toBe(false);
  });
});

describe('decidePush (ADR-096 §9)', () => {
  const environments: WebhookEnvironment[] = [
    { branch: 'main', kind: 'production' },
    { branch: 'staging', kind: 'staging' },
    { branch: 'development', kind: 'development' },
    { branch: 'release', kind: 'production' },
  ];
  const push = (ref: string, extra: object = {}) => ({
    ref,
    after: 'f'.repeat(40),
    deleted: false,
    ...extra,
  });

  it('deploys a push to the staging branch the instance serves', () => {
    expect(decidePush('push', push('refs/heads/staging'), environments, 'staging')).toEqual({
      action: 'deploy',
      branch: 'staging',
      commit: 'f'.repeat(40),
    });
  });

  it('deploys a development branch the instance serves', () => {
    expect(decidePush('push', push('refs/heads/development'), environments, 'development').action).toBe(
      'deploy',
    );
  });

  it('never deploys main, master or production, even if an environment says otherwise', () => {
    const misconfigured: WebhookEnvironment[] = [{ branch: 'main', kind: 'staging' }];
    for (const branch of ['main', 'master', 'production', 'Main']) {
      const decision = decidePush('push', push(`refs/heads/${branch}`), misconfigured, branch);
      expect(decision.action).toBe('ignore');
    }
  });

  it('ignores a production environment branch', () => {
    const decision = decidePush('push', push('refs/heads/release'), environments, 'release');
    expect(decision).toMatchObject({ action: 'ignore' });
  });

  it('ignores a branch the instance does not serve', () => {
    const decision = decidePush('push', push('refs/heads/staging'), environments, 'development');
    expect(decision).toMatchObject({ action: 'ignore' });
    if (decision.action === 'ignore') expect(decision.reason).toMatch(/serves "development"/);
  });

  it('ignores a branch that is not an environment', () => {
    expect(decidePush('push', push('refs/heads/feature-x'), environments, 'feature-x').action).toBe(
      'ignore',
    );
  });

  it('ignores pings, other events, tags and deletions', () => {
    expect(decidePush('ping', {}, environments, 'staging')).toEqual({ action: 'ignore', reason: 'ping' });
    expect(decidePush('pull_request', push('refs/heads/staging'), environments, 'staging').action).toBe(
      'ignore',
    );
    expect(decidePush(undefined, push('refs/heads/staging'), environments, 'staging').action).toBe('ignore');
    expect(decidePush('push', push('refs/tags/v1'), environments, 'staging').action).toBe('ignore');
    expect(
      decidePush('push', push('refs/heads/staging', { deleted: true }), environments, 'staging').action,
    ).toBe('ignore');
    expect(decidePush('push', null, environments, 'staging').action).toBe('ignore');
  });

  it('drops a commit field that is not a full sha', () => {
    const decision = decidePush('push', push('refs/heads/staging', { after: 'x;rm' }), environments, 'staging');
    expect(decision).toEqual({ action: 'deploy', branch: 'staging', commit: null });
  });
});
