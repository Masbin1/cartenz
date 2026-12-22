import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import {
  AI_HOSTING_TARGETS,
  CONNECTION_TYPES,
  CREDENTIAL_KINDS,
  ENVIRONMENT_KINDS,
  GIT_TRANSPORTS,
  ODOO_EDITIONS,
  ODOO_SH_REGIONS,
  ODOO_VERSIONS,
  PROJECT_TYPES,
  USER_REGIONS,
  type AiHostingTarget,
  type ConnectionType,
  type CredentialKind,
  type EnvironmentKind,
  type GitTransport,
  type OdooEdition,
  type OdooShRegion,
  type OdooVersion,
  type ProjectType,
  type UserRegion,
} from '../../../core/enums';
import { PROJECT_BRIEF_MAX_CHARS } from '../project-brief';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/**
 * One environment on a project (ADR-021).
 *
 * In Odoo.sh an environment is a branch. `kind` is what the platform reasons
 * about: a task targeting a production environment is refused.
 */
export class EnvironmentDto {
  @IsString()
  @IsNotEmpty({ message: 'An environment needs a name' })
  @MaxLength(100)
  @Transform(trim)
  name!: string;

  @IsString()
  @IsNotEmpty({ message: 'An environment needs a branch' })
  @MaxLength(200)
  @Transform(trim)
  branch!: string;

  @IsIn(ENVIRONMENT_KINDS, {
    message: `kind must be one of: ${ENVIRONMENT_KINDS.join(', ')}`,
  })
  kind!: EnvironmentKind;

  @IsOptional()
  @IsBoolean()
  isDefaultTarget?: boolean;

  /** Where the environment is served (https), e.g. an Odoo Online database link. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  @Transform(trim)
  url?: string;
}

export class UpdateEnvironmentDto {
  /** https URL, or null/empty to clear. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  @Transform(trim)
  url?: string | null;
}

/** "Deploy to production": which branch to merge onto main. */
export class MergeToMainDto {
  @IsOptional()
  @IsUUID()
  sourceEnvironmentId?: string;
}

/**
 * Connect an existing project. The repository URL is accepted; the credential to
 * reach it is supplied separately through the connection endpoint, so a
 * credential never travels in a project payload.
 */
export class CreateProjectDto {
  @IsIn(USER_REGIONS, { message: `region must be one of: ${USER_REGIONS.join(', ')}` })
  region!: UserRegion;

  @IsString()
  @IsNotEmpty({ message: 'A project name is required' })
  @MaxLength(200)
  @Transform(trim)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(PROJECT_BRIEF_MAX_CHARS)
  @Transform(trim)
  description?: string;

  @IsIn(PROJECT_TYPES, { message: `projectType must be one of: ${PROJECT_TYPES.join(', ')}` })
  projectType!: ProjectType;

  @IsOptional()
  @IsIn(ODOO_VERSIONS, { message: `odooVersion must be one of: ${ODOO_VERSIONS.join(', ')}` })
  odooVersion?: OdooVersion;

  /**
   * Community or Enterprise (ADR-037). Omitted means enterprise, the behaviour
   * before the field existed. For a community project the generated odoo.conf
   * leaves the enterprise addons path out.
   */
  @IsOptional()
  @IsIn(ODOO_EDITIONS, { message: `odooEdition must be one of: ${ODOO_EDITIONS.join(', ')}` })
  odooEdition?: OdooEdition;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  @Transform(trim)
  defaultBranch?: string;

  /**
   * Validated by assertSafeRemoteUrl in the service, not here.
   *
   * A second URL rule in the DTO would inevitably disagree with the one that
   * actually governs cloning - it did, refusing a scheme the clone path accepts -
   * and two validators with different answers is worse than one. This checks only
   * that a string of plausible length arrived.
   */
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  repositoryUrl?: string;

  /** Non-sensitive environment configuration. Rejected if it carries a secret. */
  @IsOptional()
  @IsObject()
  environmentConfig?: Record<string, unknown>;

  /**
   * Create the project's custom addon on disk (ADR-032).
   *
   * On-premise only: the directory is created under ON_PREMISE_ROOT, initialised
   * as a Git repository and committed, so the first task has somewhere to write.
   */
  @IsOptional()
  @IsBoolean()
  scaffold?: boolean;

  /**
   * The Odoo module name to create, when `scaffold` is set. Derived from the
   * project name when omitted. Lowercase identifier: letters, digits and
   * hyphens, and also the instance's subdomain when the project is provisioned.
   */
  @IsOptional()
  @IsString()
  @MaxLength(63)
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  technicalName?: string;

  /**
   * The environments this project has (ADR-021).
   *
   * Declared here because this is when the person creating the project knows which
   * branch is which. Omitted, the project gets one development environment from
   * its default branch - so nothing is silently treated as production.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => EnvironmentDto)
  environments?: EnvironmentDto[];

  /**
   * Internal-only metadata about the linked instance the operator is
   * connecting to (ADR-050, ADR-054) — the customer's own odoo.sh/on-premise
   * project, so a later restore action can reach its database manager.
   *
   * This never creates a repository or a connection by itself: a
   * repository-backed project still pulls from `repositoryUrl` exactly as
   * before (ADR-049). It is metadata about a second, separate URL.
   */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  @Transform(trim)
  projectUrl?: string;

  /** The database name at `projectUrl`, when the operator knows it. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Transform(trim)
  projectDatabase?: string;

  /** True when `projectUrl` names an Odoo.sh project. */
  @IsOptional()
  @IsBoolean()
  isOdoosh?: boolean;
}

/** One requirement in the AI project specification. */
export class RequirementDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  @Transform(trim)
  title!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  @Transform(trim)
  detail?: string;
}

/**
 * The signup the operator completes at odoo.com/trial, collected on the create
 * form so the portal can show it as a checklist. None of it is secret: the
 * trial form asks for no password, and these fields are only recorded as the
 * plan for the project's Odoo Online database.
 */
export class OdooOnlineSignupDto {
  @IsString()
  @IsNotEmpty({ message: 'An Odoo Online signup needs the company name' })
  @MaxLength(200)
  @Transform(trim)
  companyName!: string;

  @IsEmail({}, { message: 'The admin email must be a valid email address' })
  @MaxLength(320)
  @Transform(trim)
  adminEmail!: string;

  @IsString()
  // The rule odoo.com/trial itself enforces (DB_NAME_REGEX in its signup JS).
  @Matches(/^[a-z0-9][a-z0-9-]{2,48}[a-z0-9]$/, {
    message:
      'The subdomain must be 4-50 lowercase letters, digits and hyphens, not starting or ending with a hyphen',
  })
  @Transform(trim)
  subdomain!: string;

  /** The trial form's "First and Last Name". */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  @Transform(trim)
  fullName?: string;

  /** Where odoo.com may send its verification code. */
  @IsOptional()
  @IsString()
  @Matches(/^\+?[0-9 ()-]{6,20}$/, { message: 'The phone must be digits with an optional leading +' })
  @Transform(trim)
  phone?: string;

  /** An odoo.com language code such as `en_US` or `id_ID`. */
  @IsOptional()
  @Matches(/^[a-z]{2}_[A-Z0-9]{2,3}$/, { message: 'The language must be a code such as en_US' })
  lang?: string;

  /** odoo.com/trial's "Company size". */
  @IsOptional()
  @IsIn(['1-5', '5-20', '20-50', '50-250', '250-over'])
  companySize?: string;

  /** odoo.com/trial's "Primary Interest" (its `plan` field). */
  @IsOptional()
  @IsIn(['plan_to_use', 'plan_to_sell', 'plan_to_test_student', 'plan_to_test_teacher'])
  plan?: string;

  @IsString()
  @Length(2, 2, { message: 'The country code must be a two-letter ISO code' })
  @Transform(trim)
  countryCode!: string;

  @IsArray()
  @ArrayMaxSize(40)
  @Matches(/^[a-z][a-z0-9_]*$/, {
    each: true,
    message: 'Each app must be a module technical name',
  })
  apps!: string[];
}

/**
 * What the Odoo.sh "Deploy your platform" form needs, minus the subscription
 * code (ADR-071). The code is a secret Cartenz cannot use, because only the
 * operator's own Odoo.sh session can submit that form, so it is not collected.
 */
export class OdooShSignupDto {
  /** GitHub account or organisation, as GitHub spells user names. */
  @IsString()
  @Matches(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, {
    message: 'owner must be a GitHub user or organisation name',
  })
  @Transform(trim)
  owner!: string;

  /** Same rule as `GitHubClient`'s REPOSITORY_NAME. */
  @IsString()
  @Matches(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/, {
    message: 'repositoryName must be a GitHub repository name',
  })
  @Transform(trim)
  repositoryName!: string;

  @IsIn(ODOO_SH_REGIONS, { message: `region must be one of: ${ODOO_SH_REGIONS.join(', ')}` })
  region!: OdooShRegion;
}

/**
 * A configuration gap accepted on the fit-gap review screen (ADR-073): what
 * the brief needs that no module or configuration covers.
 */
export class SetupGapDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  @Transform(trim)
  title!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  @Transform(trim)
  detail?: string;
}

/**
 * Create a new project with AI. Collects the name, Odoo version and one project
 * brief (`description`) and produces a structured
 * specification, so that project context is persisted rather than left to be
 * re-derived from chat history.
 */
export class CreateAiProjectDto {
  @IsIn(USER_REGIONS, { message: `region must be one of: ${USER_REGIONS.join(', ')}` })
  region!: UserRegion;

  @IsString()
  @IsNotEmpty({ message: 'A project name is required' })
  @MaxLength(200)
  @Transform(trim)
  name!: string;

  @IsIn(ODOO_VERSIONS, { message: `odooVersion must be one of: ${ODOO_VERSIONS.join(', ')}` })
  odooVersion!: OdooVersion;

  /**
   * Community or Enterprise (ADR-037). Omitted means enterprise, the behaviour
   * before the field existed.
   */
  @IsOptional()
  @IsIn(ODOO_EDITIONS, { message: `odooEdition must be one of: ${ODOO_EDITIONS.join(', ')}` })
  odooEdition?: OdooEdition;

  @IsString()
  @IsNotEmpty({ message: 'A project description is required' })
  @MaxLength(PROJECT_BRIEF_MAX_CHARS)
  @Transform(trim)
  description!: string;

  /**
   * Superseded by the single brief in `description`; still accepted from API
   * callers that send a list. The portal no longer does.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => RequirementDto)
  requirements?: RequirementDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  modules?: string[];

  /**
   * ADR-073. The configuration items accepted on the fit-gap review screen.
   * Shape-checked here only loosely (an array of plain objects, bounded): the
   * service re-filters every item against the live setup catalog for this
   * project's version, edition and modules before storing it, the same way
   * `modules` is re-filtered against the module catalog — the client's copy of
   * the menu is never trusted.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsObject({ each: true })
  setupConfiguration?: Record<string, unknown>[];

  /** ADR-073. Gaps accepted on the review screen; become requirements. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => SetupGapDto)
  setupGaps?: SetupGapDto[];

  /**
   * Where the project runs. Omitted means `on_host`, the behaviour before this
   * field existed: Cartenz provisions an instance here. `odoo_online` records a
   * project whose database the operator creates at odoo.com/trial, to be
   * connected afterwards — see `odooOnline`.
   */
  @IsOptional()
  @IsIn(AI_HOSTING_TARGETS, {
    message: `hosting must be one of: ${AI_HOSTING_TARGETS.join(', ')}`,
  })
  hosting?: AiHostingTarget;

  /**
   * The Odoo Online signup plan. Required when `hosting` is `odoo_online`
   * (checked in the service); ignored for `on_host`.
   */
  @IsOptional()
  @ValidateNested()
  @Type(() => OdooOnlineSignupDto)
  odooOnline?: OdooOnlineSignupDto;

  /**
   * The Odoo.sh deploy plan. Required when `hosting` is `odoo_sh` (checked in
   * the service); ignored otherwise.
   */
  @IsOptional()
  @ValidateNested()
  @Type(() => OdooShSignupDto)
  odooSh?: OdooShSignupDto;
}

export class UpdateProjectDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  @Transform(trim)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(PROJECT_BRIEF_MAX_CHARS)
  @Transform(trim)
  description?: string;

  @IsOptional()
  @IsIn(ODOO_VERSIONS)
  odooVersion?: OdooVersion;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  @Transform(trim)
  defaultBranch?: string;

  @IsOptional()
  @IsObject()
  environmentConfig?: Record<string, unknown>;

  /**
   * Restrict this project's tasks to on-host models (ADR-055). Changed only by
   * an admin, the same rank that governs agent permissions: turning it off
   * allows customer material to reach an external provider.
   */
  @IsOptional()
  @IsBoolean()
  localProviderOnly?: boolean;

  /**
   * Default model entry for tasks under this project (Tier 2, item 5).
   * Null clears the preference; omitted leaves it unchanged.
   */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  preferredModelEntryId?: string | null;

  @IsOptional()
  @IsIn(['row', 'combo'])
  preferredModelEntryKind?: 'row' | 'combo' | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  preferredModelOverride?: string | null;
}

/**
 * Agent permission update. Values are validated against the declared permission
 * set in the service, so an unknown key is rejected rather than stored and
 * silently ignored.
 */
export class UpdateAgentPermissionsDto {
  @IsObject()
  permissions!: Record<string, boolean>;
}

/**
 * Proves an Odoo Online API key works, before any project exists.
 *
 * Same four values `CreateConnectionDto.metadata` carries for an `odoo_api`
 * connection, flattened here because there is no project yet for them to be
 * metadata *of*. `apiKey` is the one field here that is a secret: never
 * logged, never stored, discarded as soon as the one authenticate call
 * returns.
 */
export class VerifyOdooOnlineConnectionDto {
  @IsString()
  @IsNotEmpty({ message: 'An Odoo Online connection needs the instance url' })
  @MaxLength(500)
  @Transform(trim)
  url!: string;

  @IsString()
  @IsNotEmpty({ message: 'An Odoo Online connection needs the login' })
  @MaxLength(320)
  @Transform(trim)
  login!: string;

  /** Defaults to the URL's subdomain when omitted, same as the connection path. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Transform(trim)
  db?: string;

  @IsString()
  @IsNotEmpty({ message: 'An Odoo Online connection needs an API key' })
  @MaxLength(16384)
  apiKey!: string;
}

/**
 * Updates an existing `odoo_api` connection's address, login and/or API key.
 *
 * Every field is optional so a caller can rotate only the key, or only move
 * the URL after a staging/development instance address changes, without
 * resending the others. At least one must be supplied - an empty body is
 * refused rather than silently doing nothing. Whatever results (existing
 * values filled in for whichever field was omitted) is re-verified against
 * the live instance before anything is stored, exactly as creating the
 * connection does: a typo in a new URL or a revoked key becomes a form error
 * immediately rather than a task failing on its first read, after a person
 * has already written a prompt and waited for it.
 */
export class UpdateOdooOnlineConnectionDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty({ message: 'The instance url cannot be blank' })
  @MaxLength(500)
  @Transform(trim)
  url?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty({ message: 'The login cannot be blank' })
  @MaxLength(320)
  @Transform(trim)
  login?: string;

  /** Defaults to the URL's subdomain when omitted, same as the connection path. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Transform(trim)
  db?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty({ message: 'The API key cannot be blank' })
  @MaxLength(16384)
  apiKey?: string;
}

/**
 * Create a project connection. `credential` is the only field in the API that
 * carries secret material; it is sealed immediately and is never read back,
 * logged or returned.
 */
export class CreateConnectionDto {
  @IsIn(CONNECTION_TYPES, {
    message: `connectionType must be one of: ${CONNECTION_TYPES.join(', ')}`,
  })
  connectionType!: ConnectionType;

  @IsOptional()
  @IsString()
  @MaxLength(16384)
  credential?: string;

  /**
   * What the credential is (ADR-021). A token for HTTPS, or an SSH private key -
   * which is how Odoo.sh's native remote is reached.
   */
  @IsOptional()
  @IsIn(CREDENTIAL_KINDS, {
    message: `credentialKind must be one of: ${CREDENTIAL_KINDS.join(', ')}`,
  })
  credentialKind?: CredentialKind;

  /**
   * The remote's SSH host key, in known_hosts form.
   *
   * Not a secret - a host's public key is public. Supplying it reaches the strict
   * verification posture; omitting it means the first connection is trusted and
   * the key recorded (ADR-021).
   */
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  @Transform(trim)
  sshHostKey?: string;

  /**
   * A credential registered in deployment settings (ADR-058) to attach to this
   * connection instead of supplying `credential` again.
   *
   * The connection then stores that credential's *existing* secret reference
   * rather than a copy, so rotating the registered key reaches every project
   * that took the default - which is the point of registering it once.
   */
  @IsOptional()
  @IsUUID()
  credentialId?: string;

  /** Non-sensitive detail: host, account, repository slug. */
  @IsOptional()
  @IsObject()
  metadata?: Record<string, unknown>;
}

/**
 * Asking a repository which branches it has, before a project exists.
 *
 * Same shape of check as `repositoryUrl` above and for the same reason: the URL
 * rule that governs the network call lives in `assertSafeRemoteUrl`, not here.
 */
export class RemoteBranchesDto {
  @IsString()
  @IsNotEmpty({ message: 'A repository URL is required' })
  @MaxLength(2048)
  @Transform(trim)
  repositoryUrl!: string;

  /**
   * Optional credential to probe a private repository with, before a
   * connection exists to hold one. Never stored: used for this one
   * `ls-remote` call and then discarded, exactly like the clone-time lease.
   */
  @IsOptional()
  @IsString()
  @MaxLength(16384)
  credential?: string;

  @IsOptional()
  @IsIn(CREDENTIAL_KINDS, {
    message: `credentialKind must be one of: ${CREDENTIAL_KINDS.join(', ')}`,
  })
  credentialKind?: CredentialKind;

  @IsOptional()
  @IsString()
  @MaxLength(4096)
  @Transform(trim)
  sshHostKey?: string;

  /**
   * A credential registered in deployment settings to use instead of pasting a
   * value here (ADR-058). Resolved server-side; the caller never sees the value.
   *
   * An explicit `credential` still wins, so an ad-hoc probe keeps working.
   */
  @IsOptional()
  @IsUUID()
  credentialId?: string;
}

/**
 * A project's git transport and credential choice (ADR-059).
 *
 * Separate from `UpdateProjectDto` because this touches the remote URL and the
 * credential reference together — the two have to move as one, or a saved
 * transport of `https` with an SSH-only credential still attached reproduces
 * exactly the failure this setting exists to prevent.
 */
export class UpdateProjectGitAccessDto {
  @IsOptional()
  @IsIn(GIT_TRANSPORTS, {
    message: `gitTransport must be one of: ${GIT_TRANSPORTS.join(', ')}`,
  })
  gitTransport?: GitTransport;

  /**
   * The registered credential (ADR-058) this project should use. `null` clears
   * the override and falls back to the project's own connection, then to the
   * deployment default for the remote's host — sent explicitly rather than
   * left undefined, so "use the default again" is a real choice on the form.
   */
  @IsOptional()
  @IsUUID()
  gitCredentialId?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  @Transform(trim)
  gitUsername?: string | null;
}

/** Query filter for the project list. */
export class ListProjectsQueryDto {
  @IsOptional()
  @IsBoolean()
  @Transform(({ value }) => value === true || value === 'true')
  includeArchived?: boolean;
}

/**
 * Confirmation for a permanent delete (ADR-024).
 *
 * The project's own name, typed back. A boolean would be as easy to send by
 * accident as it is to send on purpose, and the point of the field is to make the
 * caller read which project they are about to destroy.
 */
export class DeleteProjectDto {
  @IsString()
  @IsNotEmpty({ message: 'confirmName is required: type the project name to confirm' })
  @MaxLength(200)
  confirmName!: string;

  /**
   * Leave the GitHub repository in place (ADR-076).
   *
   * Omitted means deleted, because a project this platform created owns the
   * repository it made — leaving repositories behind is the behaviour this
   * field exists to opt out of, not the default. A repository this platform did
   * not create is never deleted, whatever this says.
   */
  @IsOptional()
  @IsBoolean()
  keepRepository?: boolean;
}

/**
 * ADR-057: which branch a restart should pull and serve.
 *
 * Not implied from the project's `defaultBranch` — the caller states it
 * because restarting a staging instance onto `staging` (re-syncing a preview
 * or staging instance with the latest staging commit) is exactly as
 * legitimate a call as restarting onto `main` after a merge, and this route
 * must not assume which one a person means.
 */
export class RestartProjectDto {
  @IsString()
  @IsNotEmpty({ message: 'branch is required' })
  @MaxLength(128)
  @Matches(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/, {
    message: 'branch must be a valid git branch name',
  })
  branch!: string;
}

/**
 * ADR-067: which staged odoo.sh backup zip to build a restored copy from.
 * A bare file name, never a path: the root script looks it up inside its own
 * fixed staging directory.
 */
export class RestoreFromBackupDto {
  @IsString()
  @IsNotEmpty({ message: 'backupFile is required' })
  @MaxLength(132)
  @Matches(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.zip$/, {
    message: 'backupFile must be a bare .zip file name with no directory',
  })
  backupFile!: string;
}

/** Body of POST /projects/:id/odoo-sh/connect. */
export class ConnectOdooShDto {
  /** A registered Git credential (Settings → Git credentials); omitted means the default. */
  @IsOptional()
  @IsUUID()
  credentialId?: string;
}
