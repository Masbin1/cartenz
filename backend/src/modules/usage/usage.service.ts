import { Injectable } from '@nestjs/common';
import { sql, desc, gte } from 'drizzle-orm';
import { DatabaseService } from '../../core/database/database.service';
import { agentModelCalls, agentTasks, projects } from '../../core/database/schema';

export interface UsageSummary {
  /** All-time totals across the deployment. */
  readonly allTime: {
    readonly totalCalls: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly totalTokens: number;
    readonly durationMs: number;
  };
  /** Same totals but for the current calendar month (UTC). */
  readonly thisMonth: {
    readonly totalCalls: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly totalTokens: number;
  };
  /** Per-provider breakdown (all-time). */
  readonly byProvider: readonly {
    readonly providerId: string;
    readonly model: string;
    readonly calls: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly totalTokens: number;
  }[];
}

export interface DailyUsagePoint {
  readonly date: string;      // YYYY-MM-DD
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly calls: number;
}

export interface ProjectUsageRow {
  readonly projectId: string;
  readonly projectName: string;
  readonly tasks: number;
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly durationMs: number;
}

export interface TaskUsageRow {
  readonly taskId: string;
  readonly taskReference: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly providerId: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly durationMs: number;
  readonly calls: number;
  readonly createdAt: string;
}

@Injectable()
export class UsageService {
  constructor(private readonly database: DatabaseService) {}

  /**
   * Top-level summary: all-time, this month, per-provider breakdown.
   * Single query with conditional aggregation — one DB roundtrip.
   */
  async summary(): Promise<UsageSummary> {
    const monthStart = new Date(Date.UTC(
      new Date().getUTCFullYear(),
      new Date().getUTCMonth(),
      1,
    ));

    const [totals, monthly, byProvider] = await Promise.all([
      // All-time
      this.database.db
        .select({
          totalCalls: sql<number>`count(*)::int`,
          inputTokens: sql<number>`coalesce(sum(input_tokens), 0)::int`,
          outputTokens: sql<number>`coalesce(sum(output_tokens), 0)::int`,
          totalTokens: sql<number>`coalesce(sum(input_tokens + output_tokens), 0)::int`,
          durationMs: sql<number>`coalesce(sum(duration_ms), 0)::int`,
        })
        .from(agentModelCalls),

      // This month
      this.database.db
        .select({
          totalCalls: sql<number>`count(*)::int`,
          inputTokens: sql<number>`coalesce(sum(input_tokens), 0)::int`,
          outputTokens: sql<number>`coalesce(sum(output_tokens), 0)::int`,
          totalTokens: sql<number>`coalesce(sum(input_tokens + output_tokens), 0)::int`,
        })
        .from(agentModelCalls)
        .where(gte(agentModelCalls.createdAt, monthStart)),

      // Per provider+model
      this.database.db
        .select({
          providerId: agentModelCalls.providerId,
          model: agentModelCalls.model,
          calls: sql<number>`count(*)::int`,
          inputTokens: sql<number>`coalesce(sum(input_tokens), 0)::int`,
          outputTokens: sql<number>`coalesce(sum(output_tokens), 0)::int`,
          totalTokens: sql<number>`coalesce(sum(input_tokens + output_tokens), 0)::int`,
        })
        .from(agentModelCalls)
        .groupBy(agentModelCalls.providerId, agentModelCalls.model)
        .orderBy(desc(sql`sum(input_tokens + output_tokens)`)),
    ]);

    const allTime = totals[0] ?? { totalCalls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, durationMs: 0 };
    const thisMonth = monthly[0] ?? { totalCalls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };

    return { allTime, thisMonth, byProvider };
  }

  /**
   * Daily token usage for the last N days (default 30).
   * Returns one point per day, including days with zero usage.
   */
  async daily(days = 30): Promise<DailyUsagePoint[]> {
    const since = new Date();
    since.setUTCDate(since.getUTCDate() - days + 1);
    since.setUTCHours(0, 0, 0, 0);

    const rows = await this.database.db
      .select({
        date: sql<string>`date_trunc('day', created_at at time zone 'UTC')::date::text`,
        inputTokens: sql<number>`coalesce(sum(input_tokens), 0)::int`,
        outputTokens: sql<number>`coalesce(sum(output_tokens), 0)::int`,
        totalTokens: sql<number>`coalesce(sum(input_tokens + output_tokens), 0)::int`,
        calls: sql<number>`count(*)::int`,
      })
      .from(agentModelCalls)
      .where(gte(agentModelCalls.createdAt, since))
      .groupBy(sql`date_trunc('day', created_at at time zone 'UTC')::date`)
      .orderBy(sql`date_trunc('day', created_at at time zone 'UTC')::date`);

    // Fill gaps — return a point for every day even if no calls ran
    const byDate = new Map(rows.map((r) => [r.date, r]));
    const result: DailyUsagePoint[] = [];
    for (let i = 0; i < days; i++) {
      const d = new Date(since);
      d.setUTCDate(d.getUTCDate() + i);
      const key = d.toISOString().slice(0, 10);
      result.push(byDate.get(key) ?? { date: key, inputTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0 });
    }
    return result;
  }

  /**
   * Per-project usage, highest token consumption first.
   * Aggregates all model calls for each project into one row.
   */
  async byProject(): Promise<ProjectUsageRow[]> {
    const rows = await this.database.db
      .select({
        projectId: agentTasks.projectId,
        projectName: projects.name,
        tasks: sql<number>`count(distinct ${agentModelCalls.taskId})::int`,
        calls: sql<number>`count(*)::int`,
        inputTokens: sql<number>`coalesce(sum(${agentModelCalls.inputTokens}), 0)::int`,
        outputTokens: sql<number>`coalesce(sum(${agentModelCalls.outputTokens}), 0)::int`,
        totalTokens: sql<number>`coalesce(sum(${agentModelCalls.inputTokens} + ${agentModelCalls.outputTokens}), 0)::int`,
        durationMs: sql<number>`coalesce(sum(${agentModelCalls.durationMs}), 0)::int`,
      })
      .from(agentModelCalls)
      .innerJoin(agentTasks, sql`${agentModelCalls.taskId} = ${agentTasks.id}`)
      .innerJoin(projects, sql`${agentTasks.projectId} = ${projects.id}`)
      .groupBy(agentTasks.projectId, projects.name)
      .orderBy(desc(sql`sum(${agentModelCalls.inputTokens} + ${agentModelCalls.outputTokens})`));

    return rows;
  }

  /**
   * Per-task usage, most recent first.
   * Aggregates all model calls for each task into one row.
   */
  async byTask(limit = 50, offset = 0): Promise<{ rows: TaskUsageRow[]; total: number }> {
    const [rows, countResult] = await Promise.all([
      this.database.db
        .select({
          taskId: agentModelCalls.taskId,
          taskReference: agentTasks.reference,
          projectId: agentTasks.projectId,
          projectName: projects.name,
          providerId: sql<string>`mode() within group (order by ${agentModelCalls.providerId})`,
          model: sql<string>`mode() within group (order by ${agentModelCalls.model})`,
          inputTokens: sql<number>`coalesce(sum(${agentModelCalls.inputTokens}), 0)::int`,
          outputTokens: sql<number>`coalesce(sum(${agentModelCalls.outputTokens}), 0)::int`,
          totalTokens: sql<number>`coalesce(sum(${agentModelCalls.inputTokens} + ${agentModelCalls.outputTokens}), 0)::int`,
          durationMs: sql<number>`coalesce(sum(${agentModelCalls.durationMs}), 0)::int`,
          calls: sql<number>`count(*)::int`,
          createdAt: sql<string>`max(${agentModelCalls.createdAt})::text`,
        })
        .from(agentModelCalls)
        .innerJoin(agentTasks, sql`${agentModelCalls.taskId} = ${agentTasks.id}`)
        .innerJoin(projects, sql`${agentTasks.projectId} = ${projects.id}`)
        .groupBy(agentModelCalls.taskId, agentTasks.reference, agentTasks.projectId, projects.name)
        .orderBy(desc(sql`max(${agentModelCalls.createdAt})`))
        .limit(Math.min(limit, 200))
        .offset(offset),

      this.database.db
        .select({ total: sql<number>`count(distinct task_id)::int` })
        .from(agentModelCalls),
    ]);

    return {
      rows: rows.map((r) => ({ ...r })),
      total: countResult[0]?.total ?? 0,
    };
  }
}
