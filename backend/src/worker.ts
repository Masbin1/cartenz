import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Worker, type Job } from 'bullmq';
import { loadDefaultDotEnv } from './core/config/dotenv';
import { AppModule } from './app.module';
import { APP_CONFIG } from './core/config/config.module';
import type { AppConfig } from './core/config/configuration';
import { RedisService } from './core/redis/redis.service';
import { AgentWorkflow } from './agent/orchestration/agent-workflow';
import { WorkspaceManager } from './agent/workspace/workspace-manager';
import {
  AGENT_TASK_QUEUE,
  PROJECT_PROVISIONING_QUEUE,
  PROJECT_RESTART_JOB,
  PROJECT_RESTORED_INSTANCE_JOB,
  PROJECT_CONNECTED_INSTANCE_JOB,
  PROJECT_BRANCH_INSTANCE_JOB,
  PROJECT_DATABASE_RESTORE_JOB,
} from './core/redis/redis.constants';
import type { AgentJobData } from './agent/orchestration/queue-agent-orchestrator';
import { ProjectsService } from './modules/projects/projects.service';
import type {
  BranchInstanceJobData,
  ConnectedInstanceJobData,
  DatabaseRestoreJobData,
  ProjectRestartJobData,
  RestoredInstanceJobData,
  SelectiveProvisionJobData,
} from './modules/projects/project-provisioning.queue';
import { ProjectRestoreService } from './modules/projects/project-restore.service';
import { ProjectConnectedInstanceService } from './modules/projects/project-connected-instance.service';
import { ProjectBranchInstanceService } from './modules/projects/project-branch-instance.service';
import { ProjectDatabaseRestoreService } from './modules/projects/project-database-restore.service';
import { EstateMonitorService } from './modules/estate/estate-monitor.service';

/**
 * How often the worker reclaims workspaces whose task has settled but which a
 * run never released. Bounded below by "long enough that a live run cannot be
 * mistaken for a dead one" - the reclaim only touches rows whose task is
 * already terminal, so the interval is about promptness, not safety.
 */
const WORKSPACE_RECLAIM_INTERVAL_MS = 5 * 60 * 1000;
/** ADR-096 §6: the estate monitor samples once a minute. */
const ESTATE_MONITOR_INTERVAL_MS = 60 * 1000;

/**
 * Agent worker entry point.
 *
 * The same application module as the API, without the HTTP listener: the worker
 * needs the database, Redis, the tool layer and the workflow, and sharing the
 * module graph is what guarantees it enforces the same permission and audit
 * logic (ADR-016).
 *
 * The job handler is deliberately thin. It resolves the task and hands it to the
 * workflow, which decides what to do from the task's own status. A job therefore
 * carries no state, and a retry re-enters the workflow at whatever point the task
 * has actually reached.
 */
async function bootstrap(): Promise<void> {
  loadDefaultDotEnv();

  const logger = new Logger('Worker');
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'],
  });

  /**
   * Nest's shutdown hooks are deliberately NOT enabled here.
   *
   * They install their own signal listeners, which close the Redis connections
   * as part of closing the application. The BullMQ worker holds one of those
   * connections open on a blocking read, so if Nest closes first, the worker's
   * own close never completes and the process hangs until it is killed.
   *
   * The order below is the whole reason for handling the signals directly:
   * drain the worker, then close the application.
   */
  const config = app.get<AppConfig>(APP_CONFIG);
  const redis = app.get(RedisService);
  const workflow = app.get(AgentWorkflow);
  const projects = app.get(ProjectsService);
  const restore = app.get(ProjectRestoreService);
  const connectedInstance = app.get(ProjectConnectedInstanceService);
  const branchInstances = app.get(ProjectBranchInstanceService);
  const databaseRestores = app.get(ProjectDatabaseRestoreService);

  const worker = new Worker<AgentJobData>(
    AGENT_TASK_QUEUE,
    async (job: Job<AgentJobData>) => {
      logger.log(`Processing ${job.name} for task ${job.data.taskId}`);
      await workflow.run(job.data.taskId);
    },
    {
      connection: redis.queueConnection,
      concurrency: config.agent.workerConcurrency,
    },
  );

  worker.on('failed', (job, error) => {
    logger.error(`Job ${job?.id ?? 'unknown'} failed: ${error.message}`);
  });

  worker.on('completed', (job) => {
    logger.log(`Job ${job.id} completed`);
  });

  /**
   * ADR-056: a second queue for selective project provisioning.
   *
   * It is separate from the agent queue because the two have nothing to do with
   * each other — a module install takes minutes and must not queue behind, or
   * delay, an agent task. Concurrency of 1 is deliberate: a provisioning run
   * already saturates a host CPU with an Odoo install, so running two at once
   * makes both slower and risks the port allocator handing out a port the other
   * run has not yet bound.
   */
  const provisioningWorker = new Worker<
    | SelectiveProvisionJobData
    | ProjectRestartJobData
    | RestoredInstanceJobData
    | ConnectedInstanceJobData
    | BranchInstanceJobData
    | DatabaseRestoreJobData
  >(
    PROJECT_PROVISIONING_QUEUE,
    async (
      job: Job<
        | SelectiveProvisionJobData
        | ProjectRestartJobData
        | RestoredInstanceJobData
        | ConnectedInstanceJobData
        | BranchInstanceJobData
        | DatabaseRestoreJobData
      >,
    ) => {
      if (job.name === PROJECT_RESTART_JOB) {
        const data = job.data as ProjectRestartJobData;
        logger.log(`Restarting project ${data.technicalName} (${data.branch})`);
        await projects.completeRestart(data);
        return;
      }

      /**
       * ADR-067. Loading a real customer database is the slowest thing this
       * worker does; a failure is written onto the project row (the script
       * cleans up after itself) rather than retried.
       */
      if (job.name === PROJECT_RESTORED_INSTANCE_JOB) {
        const data = job.data as RestoredInstanceJobData;
        logger.log(`Restoring instance ${data.instanceName} from ${data.backupFilename}`);
        await restore.complete(data);
        return;
      }

      /**
       * ADR-069. A connected project's own, empty instance: the same
       * create_project chain plus HTTPS. Outcome written onto the project row.
       */
      if (job.name === PROJECT_CONNECTED_INSTANCE_JOB) {
        const data = job.data as ConnectedInstanceJobData;
        logger.log(`Creating connected instance ${data.instanceName} on port ${data.port}`);
        await connectedInstance.complete(data);
        return;
      }

      /**
       * Per-branch instance: create, grant, check out the branch, HTTPS.
       * Outcome written onto the project_branch_instances row.
       */
      if (job.name === PROJECT_BRANCH_INSTANCE_JOB) {
        const data = job.data as BranchInstanceJobData;
        logger.log(
          `Creating branch instance ${data.instanceName} (${data.branch}) on port ${data.port}`,
        );
        await branchInstances.complete(data);
        return;
      }

      /** "Restore database": an uploaded zip into <instance>_<label>. */
      if (job.name === PROJECT_DATABASE_RESTORE_JOB) {
        const data = job.data as DatabaseRestoreJobData;
        logger.log(`Restoring database ${data.instanceName}_${data.label}`);
        await databaseRestores.complete(data);
        return;
      }

      const data = job.data as SelectiveProvisionJobData;
      logger.log(
        `Provisioning project ${data.technicalName} with ${data.modules.length} module(s)`,
      );
      await projects.completeSelectiveProvisioning(data);
    },
    { connection: redis.queueConnection, concurrency: 1 },
  );

  provisioningWorker.on('failed', (job, error) => {
    logger.error(
      `Provisioning job ${job?.id ?? 'unknown'} (${(job?.data as { technicalName?: string })?.technicalName ?? '?'}) failed: ${error.message}`,
    );
  });

  provisioningWorker.on('completed', (job) => {
    logger.log(`Provisioning job ${job.id} completed`);
  });

  let shuttingDown = false;

  /**
   * Reclaims workspaces left behind by a run that never reached its release -
   * a worker killed mid-task (SIGKILL, OOM, a crash-looped unit) or a run that
   * exited before it could observe a cancellation. A worktree workspace left
   * like that keeps pinning its branch in the project's clone, so every later
   * task on that branch fails with "already checked out" until it is cleared.
   *
   * Runs once at boot - the moment right after the most likely cause, a worker
   * that died - and then periodically, because a leak can also happen while
   * this process stays up. Only workspaces of tasks already in a terminal
   * state are touched (see `reclaimOrphans`), so this is safe beside live runs.
   */
  const workspaces = app.get(WorkspaceManager);
  let reclaiming = false;
  const reclaim = async (): Promise<void> => {
    if (reclaiming || shuttingDown) return;
    reclaiming = true;
    try {
      await workspaces.reclaimOrphans();
    } catch (error) {
      logger.error(`Workspace reclaim failed: ${(error as Error).message}`);
    } finally {
      reclaiming = false;
    }
  };
  void reclaim();
  const reclaimTimer = setInterval(() => void reclaim(), WORKSPACE_RECLAIM_INTERVAL_MS);
  reclaimTimer.unref();

  // The estate monitor (ADR-096 §6). Runs only here, in the worker, so there is
  // exactly one sampler however many API processes run. A tick never throws,
  // and a slow tick is skipped rather than stacked.
  const estateMonitor = app.get(EstateMonitorService);
  let monitoring = false;
  const monitor = async (): Promise<void> => {
    if (monitoring || shuttingDown) return;
    monitoring = true;
    try {
      await estateMonitor.tick();
    } finally {
      monitoring = false;
    }
  };
  const monitorTimer = setInterval(() => void monitor(), ESTATE_MONITOR_INTERVAL_MS);
  monitorTimer.unref();

  const shutdown = async (signal: string): Promise<void> => {
    // A second signal during shutdown must not start a second shutdown.
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(reclaimTimer);
    clearInterval(monitorTimer);

    logger.log(`Received ${signal}; draining the worker`);

    /**
     * A backstop. `worker.close()` waits for an in-flight job, which is correct:
     * abandoning a task mid-step is worse than a slow exit. But a job that hangs
     * must not hold the process open indefinitely, so the exit is forced after a
     * bounded wait. 25 seconds sits inside the 35-second grace period used by
     * dev-down.sh and the 30 seconds used by Compose.
     */
    const forceExit = setTimeout(() => {
      logger.error('Shutdown did not complete in 25s; exiting.');
      process.exit(1);
    }, 25_000);
    forceExit.unref();

    try {
      // The worker closes first, releasing the blocking read on the queue
      // connection, so that closing the application can then close it cleanly.
      await worker.close();
      await provisioningWorker.close();
      await app.close();
    } catch (error) {
      logger.error(`Error during shutdown: ${(error as Error).message}`);
    }

    clearTimeout(forceExit);
    logger.log('Worker stopped');
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  logger.log(
    `Agent worker listening on queue "${AGENT_TASK_QUEUE}" with concurrency ${config.agent.workerConcurrency}`,
  );
  logger.log(`Provisioning worker listening on queue "${PROJECT_PROVISIONING_QUEUE}"`);
}

bootstrap().catch((error: unknown) => {
  process.stderr.write(`Failed to start the worker: ${(error as Error).message}\n`);
  process.exit(1);
});
