import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  BadRequestException,
} from '@nestjs/common';
import {
  AddModelProviderDto,
  AddComboMemberDto,
  RemoveComboMemberDto,
  CompleteClaudeOAuthDto,
  CompleteCodexOAuthDto,
  CreateComboDto,
  DiscoverModelsDto,
  ReorderModelProvidersDto,
  UpdateComboDto,
  UpdateModelProviderDto,
} from './dto/model-settings.dto';
import { ModelSettingsService } from './model-settings.service';
import { ClaudeOAuthService } from './oauth/claude-oauth.service';
import { CodexOAuthService } from './oauth/codex-oauth.service';
import { CODEX_OAUTH_DEFAULT_MODEL, CODEX_OAUTH_MODELS } from './oauth/codex-oauth';
import { CLAUDE_OAUTH_DEFAULT_MODEL, CLAUDE_OAUTH_MODELS } from './oauth/claude-oauth';
import { OdooSettingsService } from './odoo-settings.service';
import { OdooVersionsService } from './odoo-versions.service';
import { UpdateMailSettingsDto, UpdateOdooSettingsDto, UpdateOrganizationDto } from './dto/odoo-settings.dto';
import { OrganizationService } from './organization.service';
import { MailSettingsService } from './mail-settings.service';
import {
  CreateOdooVersionRepositoryDto,
  UpdateOdooVersionRepositoryDto,
  RecommendModulesDto,
  RecommendSetupPlanDto,
} from './dto/odoo-versions.dto';
import { ModelProviderResolver } from '../../agent/model/model-provider-resolver';
import {
  RECOMMENDATION_SCHEMA,
  RECOMMENDATION_SYSTEM,
  catalogueForPrompt,
  keepCatalogued,
} from './odoo-module-recommendation';
import {
  SETUP_PLAN_SCHEMA,
  SETUP_PLAN_SYSTEM,
  keepCataloguedConfiguration,
} from './odoo-setup-plan';
import { setupCatalogForPrompt } from './odoo-setup-catalog';
import { GitService } from '../../agent/git/git.service';
import { GitCredentialsService } from './git-credentials.service';
import {
  CreateGitCredentialDto,
  TestGitCredentialDto,
  UpdateGitCredentialDto,
} from './dto/git-credentials.dto';
import { AuthorizationService } from '../../core/authz/authorization.service';
import { AuditService } from '../../core/audit/audit.service';
import { AUDIT_EVENTS } from '../../core/audit/audit-events';
import { CurrentUser } from '../../core/http/current-user.decorator';
import type { AuthenticatedUser } from '../../core/authz/authenticated-user';
import type { OdooEdition } from '../../core/enums';

/**
 * Deployment settings at /api/v1/settings (ADR-023, ADR-033, ADR-044).
 *
 * One settings surface rather than one per region, because neither the AI
 * provider chain nor the Odoo estate varies by region — region is an access
 * boundary, and these are operator configuration.
 *
 * Readable by any signed-in account, because "which AIs are tried, and do they
 * call out" is something everyone submitting a task should be able to see.
 * Writable only by an admin, because it spends money and sends repository source
 * to a third party.
 *
 * Every write invalidates the resolver's cache: it is keyed on the summed
 * revision of the enabled rows, and dropping it here means a change applies to
 * the next task rather than whenever that revision is next read.
 */
@Controller('settings')
export class SettingsController {
  constructor(
    private readonly modelSettings: ModelSettingsService,
    private readonly odooSettings: OdooSettingsService,
    private readonly mailSettings: MailSettingsService,
    private readonly organization: OrganizationService,
    private readonly odooVersions: OdooVersionsService,
    private readonly gitCredentials: GitCredentialsService,
    private readonly git: GitService,
    private readonly providers: ModelProviderResolver,
    private readonly claudeOAuth: ClaudeOAuthService,
    private readonly codexOAuth: CodexOAuthService,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
  ) {}

  @Get('model-providers')
  async listModelProviders() {
    return this.modelSettings.list();
  }

  /**
   * The primary (lowest priority number, enabled) provider in the chain.
   *
   * Readable by any signed-in account: a workspace badge shows "AI: [label]"
   * so a user knows which model is active without reading admin settings.
   * Returns null when the deployment falls back to its environment variable.
   */
  @Get('model-providers/primary')
  async primaryModelProvider() {
    return this.modelSettings.primary();
  }

  /**
   * All user-selectable model entries (rows + combos). Readable by any user.
   * Populates the workspace model dropdown.
   */
  @Get('model-providers/available')
  async availableModels() {
    return this.modelSettings.available();
  }

  /** Toggle userSelectable on a provider row. Admin only. */
  @Patch('model-providers/:rowId/selectable')
  async setRowSelectable(
    @CurrentUser() user: AuthenticatedUser,
    @Param('rowId', ParseUUIDPipe) rowId: string,
    @Body() body: { userSelectable: boolean; displayLabel?: string | null; allowedModels?: string[] },
  ) {
    await this.authz.requireAdmin(user);
    const result = await this.modelSettings.setRowSelectable(rowId, body.userSelectable, body.displayLabel, body.allowedModels);
    this.providers.invalidate();
    return result;
  }

  // -------------------------------------------------------------------------
  // Combo endpoints
  // -------------------------------------------------------------------------

  /** All combos, with their member rows. Admin readable. */
  @Get('model-providers/combos')
  async listCombos() {
    return this.modelSettings.listCombos();
  }

  @Post('model-providers/combos')
  @HttpCode(HttpStatus.CREATED)
  async createCombo(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateComboDto,
  ) {
    await this.authz.requireAdmin(user);
    const result = await this.modelSettings.addCombo(user.userId, dto);
    this.providers.invalidate();
    return result;
  }

  @Patch('model-providers/combos/:comboId')
  async updateCombo(
    @CurrentUser() user: AuthenticatedUser,
    @Param('comboId', ParseUUIDPipe) comboId: string,
    @Body() dto: UpdateComboDto,
  ) {
    await this.authz.requireAdmin(user);
    const result = await this.modelSettings.updateCombo(comboId, dto);
    this.providers.invalidate();
    return result;
  }

  @Delete('model-providers/combos/:comboId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async removeCombo(
    @CurrentUser() user: AuthenticatedUser,
    @Param('comboId', ParseUUIDPipe) comboId: string,
  ) {
    await this.authz.requireAdmin(user);
    await this.modelSettings.removeCombo(comboId);
    this.providers.invalidate();
  }

  /** Toggle userSelectable on a combo. Admin only. */
  @Patch('model-providers/combos/:comboId/selectable')
  async setComboSelectable(
    @CurrentUser() user: AuthenticatedUser,
    @Param('comboId', ParseUUIDPipe) comboId: string,
    @Body() body: { userSelectable: boolean; displayLabel?: string | null },
  ) {
    await this.authz.requireAdmin(user);
    const result = await this.modelSettings.updateCombo(comboId, {
      userSelectable: body.userSelectable,
      displayLabel: body.displayLabel,
    });
    this.providers.invalidate();
    return result;
  }

  /** Add a (rowId, modelId) member to a combo. */
  @Post('model-providers/combos/:comboId/members')
  @HttpCode(HttpStatus.NO_CONTENT)
  async addComboMember(
    @CurrentUser() user: AuthenticatedUser,
    @Param('comboId', ParseUUIDPipe) comboId: string,
    @Body() dto: AddComboMemberDto,
  ) {
    await this.authz.requireAdmin(user);
    await this.modelSettings.addComboMember(comboId, dto.rowId, dto.modelId);
    this.providers.invalidate();
  }

  /** Remove a specific (rowId, modelId) member from a combo. */
  @Delete('model-providers/combos/:comboId/members')
  @HttpCode(HttpStatus.NO_CONTENT)
  async removeComboMember(
    @CurrentUser() user: AuthenticatedUser,
    @Param('comboId', ParseUUIDPipe) comboId: string,
    @Body() dto: RemoveComboMemberDto,
  ) {
    await this.authz.requireAdmin(user);
    await this.modelSettings.removeComboMember(comboId, dto.rowId, dto.modelId);
    this.providers.invalidate();
  }

  @Get('odoo-settings')
  async getOdooSettings() {
    return this.odooSettings.get();
  }

  @Put('odoo-settings')
  async updateOdooSettings(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateOdooSettingsDto,
  ) {
    await this.authz.requireAdmin(user);
    return this.odooSettings.update(user.userId, dto);
  }

  /**
   * Outgoing mail and the portal URL (ADR-072 addendum). Admin only, reads
   * included: the SMTP host and user say where the deployment's mail goes.
   */
  @Get('mail-settings')
  async getMailSettings(@CurrentUser() user: AuthenticatedUser) {
    await this.authz.requireAdmin(user);
    return this.mailSettings.get();
  }

  @Put('mail-settings')
  async updateMailSettings(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateMailSettingsDto,
  ) {
    await this.authz.requireAdmin(user);
    return this.mailSettings.update(user.userId, dto);
  }

  /** Organisation name and the email domains that may hold an account. Admin only. */
  @Get('organization')
  async getOrganization(@CurrentUser() user: AuthenticatedUser) {
    await this.authz.requireAdmin(user);
    return this.organization.get();
  }

  @Put('organization')
  async updateOrganization(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateOrganizationDto,
  ) {
    await this.authz.requireAdmin(user);
    return this.organization.update(user.userId, dto);
  }

  /** Sends a test email to the admin who asked, with the settings as saved. */
  @Post('mail-settings/test')
  @HttpCode(HttpStatus.OK)
  async testMailSettings(@CurrentUser() user: AuthenticatedUser) {
    await this.authz.requireAdmin(user);
    return this.mailSettings.sendTest(user.email);
  }

  /**
   * The per-version Odoo source catalog (ADR-045). Readable by any signed-in
   * account for the same reason the paths above are: which Odoo a project will
   * be generated against is something everyone creating one should be able to
   * see. Writable only by an admin, because it decides what the agent reads and
   * what a generated project runs.
   */
  @Get('odoo-versions')
  async listOdooVersions() {
    return this.odooVersions.list();
  }

  /**
   * The module picker's catalogue (ADR-056): every installable module a
   * project of this version/edition could run against, read live from the
   * host's manifests. No admin guard — the same "everyone creating a project
   * should see this" reasoning as the GET above, since every user hits this
   * during creation, not only operators.
   */
  @Get('odoo-versions/:version/modules')
  async listOdooVersionModules(
    @Param('version') version: string,
    @Query('edition') edition?: string,
  ) {
    const resolvedEdition: OdooEdition = edition === 'community' ? 'community' : 'enterprise';
    const modules = await this.odooVersions.modulesFor(version, resolvedEdition);
    return { version, edition: resolvedEdition, modules };
  }

  /**
   * Suggests modules for a project brief (ADR-056 addendum). A suggestion only:
   * the names are filtered to this version/edition's catalogue, and the person
   * reviews the ticked boxes before anything installs.
   */
  @Post('odoo-versions/:version/modules/recommend')
  @HttpCode(HttpStatus.OK)
  async recommendOdooVersionModules(
    @Param('version') version: string,
    @Body() dto: RecommendModulesDto,
  ) {
    const catalogue = await this.odooVersions.modulesFor(version, dto.edition);
    const provider = await this.providers.forProject();
    if (!provider.callsExternalService) {
      throw new BadRequestException(
        'No model provider is configured, so modules cannot be recommended. Choose them by hand.',
      );
    }
    const result = await provider.generateStructured({
      system: RECOMMENDATION_SYSTEM,
      parts: [
        { label: 'Project brief', content: dto.brief, untrusted: true },
        { label: 'Catalogue', content: catalogueForPrompt(catalogue) },
      ],
      schema: RECOMMENDATION_SCHEMA,
      schemaName: 'ModuleRecommendation',
      // Raised alongside the brief length cap (ADR-073 addendum, project brief
      // upload): a longer brief costs more input tokens to read but the
      // module list itself is still short, so this stays well under the
      // setup-plan call's budget below.
      maxTokens: 2048,
    });
    return { modules: keepCatalogued(result.value.modules, catalogue) };
  }

  /**
   * Suggests a fit-gap setup plan for a project brief and its already-chosen
   * modules (ADR-073). A suggestion only, the same posture as module
   * recommendation above: configuration items are filtered to the setup
   * catalog built for exactly this version/edition/module selection, and the
   * person reviews every item before anything is applied. Gaps are returned
   * verbatim (filtered to non-empty titles only): they carry no model or
   * field, so there is nothing to check them against.
   */
  @Post('odoo-versions/:version/setup/recommend')
  @HttpCode(HttpStatus.OK)
  async recommendOdooVersionSetup(
    @Param('version') version: string,
    @Body() dto: RecommendSetupPlanDto,
  ) {
    const { catalog } = await this.odooVersions.setupCatalogFor(
      version,
      dto.edition,
      dto.modules,
    );
    const provider = await this.providers.forProject();
    if (!provider.callsExternalService) {
      throw new BadRequestException(
        'No model provider is configured, so a setup plan cannot be recommended.',
      );
    }
    const result = await provider.generateStructured({
      system: SETUP_PLAN_SYSTEM,
      parts: [
        { label: 'Project brief', content: dto.brief, untrusted: true },
        { label: 'Setup menu', content: setupCatalogForPrompt(catalog) },
      ],
      schema: SETUP_PLAN_SCHEMA,
      schemaName: 'SetupPlan',
      // Larger than module recommendation's 2048: configuration + gaps is a
      // materially bigger response than a module list alone (ADR-073
      // Consequences), and the brief itself can now run to 12,000 characters.
      maxTokens: 4096,
    });
    return {
      configuration: keepCataloguedConfiguration(result.value.configuration, catalog),
      gaps: result.value.gaps.filter((gap) => gap.title.trim().length > 0),
      catalog,
    };
  }

  @Post('odoo-versions')
  @HttpCode(HttpStatus.CREATED)
  async addOdooVersionRepository(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateOdooVersionRepositoryDto,
  ) {
    await this.authz.requireAdmin(user);
    return this.odooVersions.create(user.userId, dto);
  }

  @Patch('odoo-versions/:rowId')
  async updateOdooVersionRepository(
    @CurrentUser() user: AuthenticatedUser,
    @Param('rowId', ParseUUIDPipe) rowId: string,
    @Body() dto: UpdateOdooVersionRepositoryDto,
  ) {
    await this.authz.requireAdmin(user);
    return this.odooVersions.update(user.userId, rowId, dto);
  }

  @Delete('odoo-versions/:rowId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async removeOdooVersionRepository(
    @CurrentUser() user: AuthenticatedUser,
    @Param('rowId', ParseUUIDPipe) rowId: string,
  ) {
    await this.authz.requireAdmin(user);
    await this.odooVersions.remove(user.userId, rowId);
  }

  @Post('model-providers')
  @HttpCode(HttpStatus.CREATED)
  async addModelProvider(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: AddModelProviderDto,
  ) {
    await this.authz.requireAdmin(user);
    const row = await this.modelSettings.addRow(user.userId, dto);
    this.providers.invalidate();
    return row;
  }

  /**
   * Connecting a Claude subscription takes two calls: `start` returns the address
   * to send the person to, `complete` takes the code they copy back and creates
   * the provider row. Neither response contains a token. Admin only, as adding
   * any provider is: it spends money and sends repository source to a third party.
   */
  /**
   * The models a Claude subscription serves, so the portal offers a choice rather
   * than a text box. Readable by any signed-in account, like the provider list:
   * it names models, not credentials.
   */
  @Get('model-providers/oauth/claude/models')
  claudeModels() {
    return { models: CLAUDE_OAUTH_MODELS, defaultModel: CLAUDE_OAUTH_DEFAULT_MODEL };
  }

  @Post('model-providers/oauth/claude/start')
  async startClaudeSignIn(@CurrentUser() user: AuthenticatedUser) {
    await this.authz.requireAdmin(user);
    return this.claudeOAuth.start(user.userId);
  }

  @Post('model-providers/oauth/claude/complete')
  @HttpCode(HttpStatus.CREATED)
  async completeClaudeSignIn(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CompleteClaudeOAuthDto,
  ) {
    await this.authz.requireAdmin(user);
    const row = await this.claudeOAuth.complete(user.userId, dto);
    this.providers.invalidate();
    return row;
  }

  /**
   * Connecting a ChatGPT subscription through Codex: the same two calls as Claude.
   * The code the person copies back is the address their browser ended on.
   */
  @Get('model-providers/oauth/codex/models')
  codexModels() {
    return { models: CODEX_OAUTH_MODELS, defaultModel: CODEX_OAUTH_DEFAULT_MODEL };
  }

  @Post('model-providers/oauth/codex/start')
  async startCodexSignIn(@CurrentUser() user: AuthenticatedUser) {
    await this.authz.requireAdmin(user);
    return this.codexOAuth.start(user.userId);
  }

  @Post('model-providers/oauth/codex/complete')
  @HttpCode(HttpStatus.CREATED)
  async completeCodexSignIn(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CompleteCodexOAuthDto,
  ) {
    await this.authz.requireAdmin(user);
    const row = await this.codexOAuth.complete(user.userId, dto);
    this.providers.invalidate();
    return row;
  }

  /**
   * Declared before the :rowId routes, and it has to stay there. Nest matches in
   * declaration order, so with :rowId first this path binds rowId to the literal
   * "order" and reorder becomes unreachable - a route that answers rather than
   * 404s, which is the kind of dead endpoint nobody notices.
   */
  @Patch('model-providers/order')
  async reorderModelProviders(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ReorderModelProvidersDto,
  ) {
    await this.authz.requireAdmin(user);
    const result = await this.modelSettings.reorder(user.userId, dto.order);
    this.providers.invalidate();
    return result;
  }

  @Patch('model-providers/:rowId')
  async updateModelProvider(
    @CurrentUser() user: AuthenticatedUser,
    @Param('rowId', ParseUUIDPipe) rowId: string,
    @Body() dto: UpdateModelProviderDto,
  ) {
    await this.authz.requireAdmin(user);
    const row = await this.modelSettings.updateRow(rowId, user.userId, dto);
    this.providers.invalidate();
    return row;
  }

  @Delete('model-providers/:rowId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async removeModelProvider(
    @CurrentUser() user: AuthenticatedUser,
    @Param('rowId', ParseUUIDPipe) rowId: string,
  ) {
    await this.authz.requireAdmin(user);
    await this.modelSettings.removeRow(rowId, user.userId);
    this.providers.invalidate();
  }

  /**
   * Calls every enabled provider once, in priority order, and reports on each.
   *
   * Worth an endpoint because the alternative way to discover a wrong key is a
   * task that fails after cloning a repository and producing a plan. The prompt
   * carries no repository content, so this is safe to run before any project is
   * connected.
   */
  @Post('model-providers/test')
  async testModelProviderChain(@CurrentUser() user: AuthenticatedUser) {
    await this.authz.requireAdmin(user);
    return this.providers.testChain(user.userId);
  }

  /**
   * Asks an OpenAI-compatible endpoint what models it serves.
   *
   * Declared before `:rowId/test` below: both are POST under
   * `model-providers/`, and a route declared later never gets a chance to match
   * a request the earlier one already claims.
   */
  @Post('model-providers/discover-models')
  async discoverModels(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: DiscoverModelsDto,
  ) {
    await this.authz.requireAdmin(user);
    return { models: await this.providers.discoverModels(dto.baseUrl, dto.apiKey) };
  }

  @Post('model-providers/:rowId/test')
  async testModelProviderRow(
    @CurrentUser() user: AuthenticatedUser,
    @Param('rowId', ParseUUIDPipe) rowId: string,
  ) {
    await this.authz.requireAdmin(user);
    return this.providers.testRow(rowId, user.userId);
  }

  /**
   * Deployment-wide git credentials (ADR-058).
   *
   * Registered once here, then used as the default whenever a project-creation
   * form needs to read a private repository — so the same SSH key is not pasted
   * into every form, which is where a paste that loses its line breaks produced
   * `Load key "...": error in libcrypto` and read like a GitHub permissions fault.
   *
   * Readable by any signed-in account because the creation form needs the list
   * to offer a choice; writable only by an admin, because a credential stored
   * here is one every project can reach a remote with. No response ever contains
   * the value: the shape has nowhere to put one.
   */
  @Get('git-credentials')
  async listGitCredentials() {
    return { credentials: await this.gitCredentials.list() };
  }

  @Post('git-credentials')
  @HttpCode(HttpStatus.CREATED)
  async addGitCredential(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateGitCredentialDto,
  ) {
    await this.authz.requireAdmin(user);
    return this.gitCredentials.create(user.userId, dto);
  }

  @Patch('git-credentials/:id')
  async updateGitCredential(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateGitCredentialDto,
  ) {
    await this.authz.requireAdmin(user);
    return this.gitCredentials.update(user.userId, id, dto);
  }

  @Delete('git-credentials/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async removeGitCredential(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await this.authz.requireAdmin(user);
    await this.gitCredentials.remove(user.userId, id);
  }

  /**
   * Proves a registered credential against a repository, and records the result
   * on the row so the settings page can show whether it was ever confirmed.
   *
   * Declared before `:id/test` has no equivalent here (there is only one POST
   * under this path), but the pattern of testing rather than trusting follows
   * `model-providers/test`: the value of an endpoint like this is that it fails
   * here, on the settings page, rather than on the first task of a project.
   */
  @Post('git-credentials/:id/test')
  async testGitCredential(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TestGitCredentialDto,
  ) {
    await this.authz.requireAdmin(user);

    const credential = await this.gitCredentials.resolveForHost({
      credentialId: id,
      host: this.gitCredentials.hostOf(dto.repositoryUrl),
    });

    if (!credential) {
      // resolveForHost returning null means the row is missing or disabled; the
      // error names which, because "it did not work" is not actionable.
      const error = 'That credential is disabled or no longer exists.';
      await this.gitCredentials.recordVerification(id, error);
      return { ok: false, branches: [], error };
    }

    try {
      const branches = await this.git.listRemoteBranches(dto.repositoryUrl, {
        credential: { kind: credential.kind, value: credential.value },
      });

      await this.gitCredentials.recordVerification(id, null);
      await this.audit.record({
        event: AUDIT_EVENTS.GIT_CREDENTIAL_TESTED,
        userId: user.userId,
        metadata: { id, repositoryUrl: dto.repositoryUrl, ok: true, branchCount: branches.length },
      });

      return { ok: true, branches, error: null };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await this.gitCredentials.recordVerification(id, detail);
      await this.audit.record({
        event: AUDIT_EVENTS.GIT_CREDENTIAL_TESTED,
        userId: user.userId,
        metadata: { id, repositoryUrl: dto.repositoryUrl, ok: false },
      });

      // Returned rather than thrown: "this key cannot reach that repository" is
      // an answer the form renders, not a failed request.
      return { ok: false, branches: [], error: detail };
    }
  }
}
