import { Test } from '@nestjs/testing';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import request from 'supertest';
import { SettingsController } from './settings.controller';
import { ModelSettingsService } from './model-settings.service';
import { ClaudeOAuthService } from './oauth/claude-oauth.service';
import { CodexOAuthService } from './oauth/codex-oauth.service';
import { OdooSettingsService } from './odoo-settings.service';
import { MailSettingsService } from './mail-settings.service';
import { OdooVersionsService } from './odoo-versions.service';
import { OrganizationService } from './organization.service';
import { GitCredentialsService } from './git-credentials.service';
import { ModelProviderResolver } from '../../agent/model/model-provider-resolver';
import { AuthorizationService } from '../../core/authz/authorization.service';
import { AUTH_USER_KEY } from '../../core/http/current-user.decorator';
import type { AuthenticatedRequest } from '../../core/http/current-user.decorator';
import { GitService } from '../../agent/git/git.service';
import { AuditService } from '../../core/audit/audit.service';

/**
 * Nest matches routes in declaration order, so a literal path declared after a
 * parameterised sibling is unreachable: `PATCH .../order` binds rowId to the
 * string "order" and answers 200 from the wrong handler rather than 404ing.
 *
 * That failure is invisible to a unit test of the service and to a typecheck of
 * the client, which is why it is asserted here, against the real decorators.
 */
describe('model provider route matching', () => {
  const rowId = '22222222-2222-4222-8222-222222222222';

  let app: INestApplication;
  const reorder = jest.fn(async () => ({ rows: [], fromEnvironment: false, environmentSummary: null }));
  const updateRow = jest.fn(async () => ({ id: rowId }));
  const startSignIn = jest.fn(async () => ({ flowId: rowId, authorizeUrl: 'https://example.test/authorize' }));
  const completeSignIn = jest.fn(async () => ({ id: rowId }));
  const startCodexSignIn = jest.fn(async () => ({ flowId: rowId, authorizeUrl: 'https://example.test/codex' }));
  const completeCodexSignIn = jest.fn(async () => ({ id: rowId }));

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [SettingsController],
      providers: [
        { provide: ModelSettingsService, useValue: { reorder, updateRow } },
        { provide: OdooSettingsService, useValue: { get: jest.fn(), update: jest.fn() } },
        { provide: MailSettingsService, useValue: { get: jest.fn(), update: jest.fn() } },
        { provide: OrganizationService, useValue: { get: jest.fn(), update: jest.fn() } },
        { provide: OdooVersionsService, useValue: { list: jest.fn() } },
        {
          provide: GitCredentialsService,
          useValue: {
            list: jest.fn(),
            create: jest.fn(),
            update: jest.fn(),
            remove: jest.fn(),
            resolveForHost: jest.fn(),
            hostOf: jest.fn(),
            recordVerification: jest.fn(),
          },
        },
        { provide: GitService, useValue: { listRemoteBranches: jest.fn() } },
        { provide: AuditService, useValue: { record: jest.fn() } },
        { provide: ModelProviderResolver, useValue: { invalidate: jest.fn() } },
        { provide: ClaudeOAuthService, useValue: { start: startSignIn, complete: completeSignIn } },
        { provide: CodexOAuthService, useValue: { start: startCodexSignIn, complete: completeCodexSignIn } },
        { provide: AuthorizationService, useValue: { requireAdmin: jest.fn() } },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    // The same pipe main.ts installs, so request bodies are validated as they are
    // in production rather than passed through.
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: false },
      }),
    );
    // Stands in for JwtAuthGuard: @CurrentUser throws without an attached
    // identity, and what is under test here is which handler a path reaches.
    app.use((req: AuthenticatedRequest, _res: unknown, next: () => void) => {
      req[AUTH_USER_KEY] = {
        userId: '33333333-3333-4333-8333-333333333333',
        email: 'admin@example.com',
      } as never;
      next();
    });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    reorder.mockClear();
    updateRow.mockClear();
    startSignIn.mockClear();
    completeSignIn.mockClear();
    startCodexSignIn.mockClear();
    completeCodexSignIn.mockClear();
  });

  it('sends PATCH .../order to reorder rather than to the row update', async () => {
    await request(app.getHttpServer())
      .patch('/settings/model-providers/order')
      .send({ order: [rowId] })
      .expect(200);

    expect(reorder).toHaveBeenCalledTimes(1);
    expect(updateRow).not.toHaveBeenCalled();
  });

  it('still sends PATCH .../<uuid> to the row update', async () => {
    await request(app.getHttpServer())
      .patch(`/settings/model-providers/${rowId}`)
      .send({ label: 'renamed' })
      .expect(200);

    expect(updateRow).toHaveBeenCalledTimes(1);
    expect(reorder).not.toHaveBeenCalled();
  });

  it('sends POST .../oauth/claude/start to the sign-in, not to a row test', async () => {
    const response = await request(app.getHttpServer())
      .post('/settings/model-providers/oauth/claude/start')
      .expect(201);

    expect(startSignIn).toHaveBeenCalledTimes(1);
    expect(response.body.authorizeUrl).toBe('https://example.test/authorize');
  });

  it('completes a sign-in with the pasted code and the flow id', async () => {
    await request(app.getHttpServer())
      .post('/settings/model-providers/oauth/claude/complete')
      .send({ flowId: rowId, codeInput: 'abc#state' })
      .expect(201);

    expect(completeSignIn).toHaveBeenCalledWith(
      '33333333-3333-4333-8333-333333333333',
      expect.objectContaining({ flowId: rowId, codeInput: 'abc#state' }),
    );
  });

  it('refuses a completion with no code, or a flow id that is not a UUID', async () => {
    await request(app.getHttpServer())
      .post('/settings/model-providers/oauth/claude/complete')
      .send({ flowId: rowId, codeInput: '' })
      .expect(400);
    await request(app.getHttpServer())
      .post('/settings/model-providers/oauth/claude/complete')
      .send({ flowId: 'not-a-uuid', codeInput: 'abc' })
      .expect(400);

    expect(completeSignIn).not.toHaveBeenCalled();
  });

  it('serves the Claude model list to any signed-in account', async () => {
    const response = await request(app.getHttpServer())
      .get('/settings/model-providers/oauth/claude/models')
      .expect(200);

    expect(response.body.defaultModel).toBe('claude-sonnet-5-5');
    expect(response.body.models.map((model: { id: string }) => model.id)).toContain(
      response.body.defaultModel,
    );
  });

  it('sends POST .../oauth/codex/start to the Codex sign-in, not to Claude\'s', async () => {
    const response = await request(app.getHttpServer())
      .post('/settings/model-providers/oauth/codex/start')
      .expect(201);

    expect(startCodexSignIn).toHaveBeenCalledTimes(1);
    expect(startSignIn).not.toHaveBeenCalled();
    expect(response.body.authorizeUrl).toBe('https://example.test/codex');
  });

  it('completes a Codex sign-in with the pasted address and the flow id', async () => {
    const pasted = 'http://localhost:1455/auth/callback?code=abc&state=xyz';
    await request(app.getHttpServer())
      .post('/settings/model-providers/oauth/codex/complete')
      .send({ flowId: rowId, codeInput: pasted })
      .expect(201);

    expect(completeCodexSignIn).toHaveBeenCalledWith(
      '33333333-3333-4333-8333-333333333333',
      expect.objectContaining({ flowId: rowId, codeInput: pasted }),
    );
    expect(completeSignIn).not.toHaveBeenCalled();
  });

  it('refuses a Codex completion with no code, or a flow id that is not a UUID', async () => {
    await request(app.getHttpServer())
      .post('/settings/model-providers/oauth/codex/complete')
      .send({ flowId: rowId, codeInput: '' })
      .expect(400);
    await request(app.getHttpServer())
      .post('/settings/model-providers/oauth/codex/complete')
      .send({ flowId: 'not-a-uuid', codeInput: 'abc' })
      .expect(400);

    expect(completeCodexSignIn).not.toHaveBeenCalled();
  });

  it('serves the Codex model list to any signed-in account', async () => {
    const response = await request(app.getHttpServer())
      .get('/settings/model-providers/oauth/codex/models')
      .expect(200);

    expect(response.body.defaultModel).toBe('gpt-5.6-terra');
    expect(response.body.models.map((model: { id: string }) => model.id)).toContain(
      response.body.defaultModel,
    );
  });
});
