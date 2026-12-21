import { Controller, Get, Query } from '@nestjs/common';
import { UsageService } from './usage.service';

/**
 * Token usage endpoints — readable by any signed-in account.
 *
 * Usage data contains no customer content: only token counts, model names and
 * timing. Everyone on the deployment benefits from knowing how much is being
 * spent and on which tasks, so there is no admin-only restriction here.
 */
@Controller('usage')
export class UsageController {
  constructor(private readonly usage: UsageService) {}

  /** Deployment-wide summary: all-time, this month, per-provider. */
  @Get('summary')
  async summary() {
    return this.usage.summary();
  }

  /**
   * Daily token counts for the last N days (default 30, max 365).
   * Returns one point per day including days with no calls.
   */
  @Get('daily')
  async daily(@Query('days') days?: string) {
    const n = Math.min(365, Math.max(1, days ? parseInt(days, 10) : 30));
    return this.usage.daily(n);
  }

  /** Per-project usage, highest token consumption first. */
  @Get('projects')
  async byProject() {
    return this.usage.byProject();
  }

  /**
   * Per-task usage, most recent first (default 50, max 200).
   */
  @Get('tasks')
  async byTask(
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    const l = Math.min(200, Math.max(1, limit ? parseInt(limit, 10) : 50));
    const o = Math.max(0, offset ? parseInt(offset, 10) : 0);
    return this.usage.byTask(l, o);
  }
}
