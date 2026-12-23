import { ToolRegistry } from './tool-registry';
import { RealRepositoryTools } from './real/repository.tools';
import { RealGitTools } from './real/git.tools';
import { RealOdooTools } from './real/odoo.tools';
import { OdooOnlineTools } from './real/odoo-online.tools';
import { BrowserTools } from './real/browser.tools';
import { ModuleTools } from './real/module.tools';
import type { ModuleArchiveStore } from '../module-migration/module-archive.store';
import type { RedisService } from '../../core/redis/redis.service';
import { ProjectRecordsClient } from '../on-premise/project-records-client';
import { ProjectHistoryTools } from './real/project-history.tools';
import { OdooOnlineClient } from '../odoo-online/odoo-online-client';
import type { AppConfig } from '../../core/config/configuration';
import type { GitService } from '../git/git.service';
import type { TaskRepository } from '../task-repository';
import type { OdooProjectAnalyser } from '../analysis/odoo-project-analyser';
import type { SecretsProvider } from '../../core/secrets/secrets.provider';
import type { DatabaseService } from '../../core/database/database.service';

/**
 * Builds a registry for tests, without a Nest container.
 *
 * The tools are constructed with their real definitions, because that is what the
 * tests are about: the permission each declares, whether it leaves the platform,
 * and what its validate() refuses. The collaborators a tool would need in order to
 * *execute* are stubbed, because no test here executes one - and a stub that
 * threw on use would make an accidental execution obvious rather than silent.
 *
 * Kept in `src` rather than a test directory so it type-checks with the rest of
 * the code: a helper that drifts from the constructors it calls is worse than no
 * helper.
 */
export function buildTestToolRegistry(): ToolRegistry {
  const config = {
    limits: {
      searchMaxResults: 60,
      searchMaxFileBytes: 1024 * 1024,
      readFileMaxBytes: 256 * 1024,
    },
  } as AppConfig;

  const refuse = (name: string) => () => {
    throw new Error(`${name} must not be called in a unit test`);
  };

  const git = {
    clone: refuse('GitService.clone'),
    createBranch: refuse('GitService.createBranch'),
    status: refuse('GitService.status'),
    diff: refuse('GitService.diff'),
    commit: refuse('GitService.commit'),
    revParse: refuse('GitService.revParse'),
  } as unknown as GitService;

  const analyser = {
    analyse: refuse('OdooProjectAnalyser.analyse'),
  } as unknown as OdooProjectAnalyser;

  const secrets = {
    read: refuse('SecretsProvider.read'),
  } as unknown as SecretsProvider;

  const database = {
    db: { select: refuse('DatabaseService.select') },
  } as unknown as DatabaseService;

  const onPremiseRecords = {
    available: false,
    resolveTechnicalName: refuse('ProjectRecordsClient.resolveTechnicalName'),
    run: refuse('ProjectRecordsClient.run'),
  } as unknown as ProjectRecordsClient;

  const tasks = {
    loadProjectHistory: refuse('TaskRepository.loadProjectHistory'),
    countProjectHistory: refuse('TaskRepository.countProjectHistory'),
  } as unknown as TaskRepository;

  return new ToolRegistry(
    new RealRepositoryTools(config),
    new RealGitTools(git, secrets),
    new RealOdooTools(analyser),
    new OdooOnlineTools(new OdooOnlineClient(), onPremiseRecords, database, secrets),
    new ProjectHistoryTools(tasks),
    new BrowserTools({ client: { get: refuse('Redis.get') } } as unknown as RedisService),
    new ModuleTools({ get: refuse('ModuleArchiveStore.get') } as unknown as ModuleArchiveStore),
  );
}
