/**
 * Audit event types. Declared as a closed set so that the audit trail can be
 * queried and reported on: a free-text event name would make the table
 * unqueryable within a release or two.
 */
export const AUDIT_EVENTS = {
  USER_REGISTERED: 'user.registered',
  USER_LOGGED_IN: 'user.logged_in',
  USER_LOGIN_FAILED: 'user.login_failed',
  USER_LOGGED_OUT: 'user.logged_out',
  USER_TOKEN_REFRESHED: 'user.token_refreshed',
  /** An admin changed another account's region or admin flag (ADR-044). */
  USER_UPDATED: 'user.updated',
  /** An admin created an account directly rather than through self-registration. */
  USER_CREATED: 'user.created',
  /** An admin deleted an account. */
  USER_DELETED: 'user.deleted',
  /** Somebody changed their own password, having proved the current one. */
  USER_PASSWORD_CHANGED: 'user.password_changed',
  /**
   * An admin set another account's password without knowing the old one. Kept
   * distinct from a self-service change: this is one person taking over another's
   * credential, which is exactly the event an audit reader is looking for.
   */
  USER_PASSWORD_RESET: 'user.password_reset',
  /** An admin issued an invitation link to a new account (ADR-072). */
  USER_INVITED: 'user.invited',
  /** Somebody asked for a password-reset link (ADR-072). Recorded whether or not the address exists. */
  USER_RESET_REQUESTED: 'user.reset_requested',
  /** A one-time link was used to set a password (ADR-072). */
  USER_LINK_REDEEMED: 'user.link_redeemed',
  /** A self-registered account proved its inbox with a verify link (ADR-072). */
  USER_EMAIL_VERIFIED: 'user.email_verified',
  /** A sign-in went through without a code because mail was unavailable (ADR-072). */
  USER_LOGIN_OTP_SKIPPED: 'user.login_otp_skipped',

  PROJECT_CREATED: 'project.created',
  PROJECT_UPDATED: 'project.updated',
  PROJECT_ARCHIVED: 'project.archived',
  PROJECT_RESTORED: 'project.restored',
  /** Permanently deleted, with everything it owned (ADR-024). */
  PROJECT_DELETED: 'project.deleted',
  PROJECT_CONNECTION_CREATED: 'project.connection_created',
  PROJECT_CONNECTION_DELETED: 'project.connection_deleted',
  /** An Odoo Online connection's url, login, db or API key was changed (ADR-028 addendum). */
  PROJECT_CONNECTION_UPDATED: 'project.connection_updated',
  PROJECT_SPECIFICATION_CREATED: 'project.specification_created',
  PROJECT_AGENT_PERMISSIONS_CHANGED: 'project.agent_permissions_changed',
  /** An admin/owner revealed a provisioned instance's Odoo master password (ADR-040). */
  PROJECT_MASTER_PASSWORD_REVEALED: 'project.master_password_revealed',
  /** A created project was given a repository on GitHub and pushed to it (ADR-041). */
  PROJECT_GITHUB_REPOSITORY_CONNECTED: 'project.github_repository_connected',
  /**
   * ...and it could not be, which is recorded rather than swallowed: the project is
   * real and usable either way, but a person who expected a remote has to know.
   */
  PROJECT_GITHUB_REPOSITORY_FAILED: 'project.github_repository_failed',
  /** An assisted Odoo.sh project was connected to the repository Odoo.sh created (ADR-071). */
  PROJECT_ODOO_SH_CONNECTED: 'project.odoo_sh_connected',
  // ADR-049 (§2). Recorded separately from the pull itself: what a person who
  // pressed Deploy needs to know is that the code on the branch is now what the
  // instance has on disk, and the commit is the evidence.
  PROJECT_PULLED: 'project.pulled',
  /**
   * ...and it could not be. Recorded separately from the success because the
   * instance is left at whatever commit it already had: a person who pressed
   * Deploy is entitled to know that what is running is not what is on the branch.
   */
  PROJECT_PULL_FAILED: 'project.pull_failed',

  /**
   * A project's `staging` branch was merged onto `main` and pushed (ADR-057).
   *
   * Its own event rather than a `PROJECT_PULLED` variant: this is the one push
   * in the platform aimed at `main`, and what it promotes is the reviewed state
   * of every change since the last merge. The metadata carries the commit `main`
   * now sits on and the source branch it was merged from.
   */
  PROJECT_MERGED_TO_MAIN: 'project.merged_to_main',
  /**
   * ...and it could not be, which is worth recording separately because `main`
   * is unchanged: nothing was promoted, and a person who asked for it has to
   * know the branch they are looking at is not the one they think.
   */
  PROJECT_MERGE_TO_MAIN_FAILED: 'project.merge_to_main_failed',

  /**
   * A project's instance had its code upgraded to the branch tip and its unit
   * restarted (ADR-057). Carries the commit it now serves, so the portal can
   * show what is actually live rather than only that something was.
   */
  PROJECT_RESTARTED: 'project.restarted',
  /** A project's GitHub deploy webhook was created, rotated or removed (ADR-096 §9). */
  PROJECT_DEPLOY_WEBHOOK_CONFIGURED: 'project.deploy_webhook_configured',
  /** A signed push delivery queued a deploy of a staging/development branch (ADR-096 §9). */
  PROJECT_DEPLOY_WEBHOOK_TRIGGERED: 'project.deploy_webhook_triggered',
  /**
   * ...and it could not be. Separate from the success because this leaves an
   * instance that was stopped and rolled back to the commit it was serving
   * before — a person is entitled to know their deploy did not land, and that
   * whatever is running is the previous code.
   */
  PROJECT_RESTART_FAILED: 'project.restart_failed',

  /** A person was given, or had withdrawn, access to a single project (ADR-043). */
  PROJECT_ACCESS_GRANTED: 'project.access_granted',
  PROJECT_ACCESS_REVOKED: 'project.access_revoked',
  /** Somebody asked for access to a project they could not open, and what was decided. */
  PROJECT_ACCESS_REQUESTED: 'project.access_requested',
  PROJECT_ACCESS_DECIDED: 'project.access_decided',

  /** A document was uploaded to a project for the agent to read (ADR-030). */
  PROJECT_DOCUMENT_UPLOADED: 'project.document_uploaded',
  PROJECT_DOCUMENT_DELETED: 'project.document_deleted',

  TASK_CREATED: 'task.created',
  TASK_MODULE_UPLOADED: 'task.module_uploaded',
  TASK_STARTED: 'task.started',
  TASK_TRANSITIONED: 'task.transitioned',
  TASK_COMPLETED: 'task.completed',
  TASK_FAILED: 'task.failed',
  TASK_CANCELLED: 'task.cancelled',

  APPROVAL_REQUESTED: 'approval.requested',
  APPROVAL_GRANTED: 'approval.granted',
  APPROVAL_REJECTED: 'approval.rejected',

  AGENT_ACTION_COMPLETED: 'agent.action_completed',
  AGENT_ACTION_DENIED: 'agent.action_denied',

  ENVIRONMENT_ADDED: 'environment.added',
  ENVIRONMENT_DEFAULT_CHANGED: 'environment.default_changed',
  /** A task named a production environment and was refused (ADR-021 s2). */
  ENVIRONMENT_TARGET_REFUSED: 'environment.target_refused',

  /**
   * A commit was pushed without an approval because the task targeted a
   * development or staging environment (ADR-041). Recorded so that "who authorised
   * this push" has an answer — the configuration did, deliberately, and here it is.
   */
  TASK_PUSH_AUTO_APPROVED: 'task.push_auto_approved',

  /** The organisation's model provider was configured, cleared or tested (ADR-023). */
  MODEL_PROVIDER_CONFIGURED: 'model_provider.configured',
  MODEL_PROVIDER_CLEARED: 'model_provider.cleared',
  MODEL_PROVIDER_TESTED: 'model_provider.tested',
  MODEL_PROVIDER_REORDERED: 'model_provider.reordered',

  /** The organisation's Odoo paths were configured in the portal (ADR-033). */
  ODOO_SETTINGS_UPDATED: 'odoo_settings.updated',
  /** An admin changed the outgoing mail settings or the portal URL (ADR-072). */
  MAIL_SETTINGS_UPDATED: 'mail_settings.updated',
  /** An admin changed the organisation name or allowed email domains (ADR-072). */
  ORGANIZATION_UPDATED: 'organization.updated',

  /**
   * An ephemeral preview instance was started, stopped, or failed to build
   * (ADR-052). Recorded separately from the task's own events because a preview
   * is a host action with its own lifecycle.
   */
  PROJECT_PREVIEW_STARTED: 'project.preview_started',
  PROJECT_PREVIEW_STOPPED: 'project.preview_stopped',
  PROJECT_PREVIEW_FAILED: 'project.preview_failed',

  /**
   * A per-client backup was taken or failed (ADR-054). Recorded here rather than
   * only on the task, because a backup is a host action that outlives the task
   * that requested it - the restore point is what matters afterwards.
   */
  PROJECT_BACKUP_CREATED: 'project.backup_created',
  /** ADR-067: a restored copy of an odoo.sh backup was requested / built / failed. */
  PROJECT_RESTORED_INSTANCE_REQUESTED: 'project.restored_instance_requested',
  PROJECT_RESTORED_INSTANCE_CREATED: 'project.restored_instance_created',
  PROJECT_RESTORED_INSTANCE_FAILED: 'project.restored_instance_failed',
  /**
   * ADR-069: a connected project's own provisioned instance was requested /
   * created / failed, and its master password revealed.
   */
  PROJECT_CONNECTED_INSTANCE_REQUESTED: 'project.connected_instance_requested',
  PROJECT_CONNECTED_INSTANCE_CREATED: 'project.connected_instance_created',
  PROJECT_CONNECTED_INSTANCE_FAILED: 'project.connected_instance_failed',
  PROJECT_CONNECTED_INSTANCE_PASSWORD_REVEALED: 'project.connected_instance_password_revealed',
  PROJECT_BRANCH_INSTANCE_PASSWORD_REVEALED: 'project.branch_instance_password_revealed',
  /** "Restore database": an uploaded backup was queued / loaded / failed. */
  PROJECT_DATABASE_RESTORE_REQUESTED: 'project.database_restore_requested',
  PROJECT_DATABASE_RESTORE_COMPLETED: 'project.database_restore_completed',
  PROJECT_DATABASE_RESTORE_FAILED: 'project.database_restore_failed',
  PROJECT_BACKUP_FAILED: 'project.backup_failed',

  /**
   * ADR-068: a project's on-premise instance (systemd unit, database,
   * directory, Nginx site, certificate) was torn down as part of a
   * permanent project delete, or that teardown failed.
   */
  PROJECT_INSTANCE_TORN_DOWN: 'project.instance_torn_down',
  PROJECT_INSTANCE_TEARDOWN_FAILED: 'project.instance_teardown_failed',

  /**
   * A project's repository was cloned to this host, or its local clone was
   * brought up to date with the remote (ADR-063).
   *
   * Its own event rather than a task's: this is the platform holding a project's
   * source outside any task, and what it recorded - which branch, which commit,
   * how far behind - is what makes the local copy's staleness answerable later.
   */
  PROJECT_CHECKOUT_SYNCED: 'project.checkout_synced',
  /** The local clone was read back and the project's memory rewritten from it. */
  PROJECT_CHECKOUT_ANALYSED: 'project.checkout_analysed',

  /** The per-version Odoo source catalog was changed (ADR-045). */
  ODOO_VERSION_REPOSITORY_CREATED: 'odoo_version_repository.created',
  ODOO_VERSION_REPOSITORY_UPDATED: 'odoo_version_repository.updated',
  ODOO_VERSION_REPOSITORY_REMOVED: 'odoo_version_repository.removed',

  /**
   * A deployment-wide git credential was registered, changed, or removed
   * (ADR-058). Recorded with the label and kind only: the value is never in an
   * audit record, and `valueReplaced` is a boolean rather than the value, so the
   * log answers "did the key change" without holding one.
   */
  GIT_CREDENTIAL_CREATED: 'git_credential.created',
  GIT_CREDENTIAL_UPDATED: 'git_credential.updated',
  GIT_CREDENTIAL_REMOVED: 'git_credential.removed',
  GIT_CREDENTIAL_TESTED: 'git_credential.tested',

  AUTHORIZATION_DENIED: 'authorization.denied',
} as const;

export type AuditEvent = (typeof AUDIT_EVENTS)[keyof typeof AUDIT_EVENTS];
