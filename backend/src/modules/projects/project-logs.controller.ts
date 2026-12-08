import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { CurrentUser } from '../../core/http/current-user.decorator';
import type { AuthenticatedUser } from '../../core/authz/authenticated-user';
import { PROJECT_LOG_DEFAULT_LINES, ProjectLogsService } from './project-logs.service';

/**
 * The project log route (ADR-096 §7). Read-only; gated by project access
 * inside the service.
 *
 *   GET /projects/:projectId/logs?lines=500
 */
@Controller('projects')
export class ProjectLogsController {
  constructor(private readonly logs: ProjectLogsService) {}

  @Get(':projectId/logs')
  async read(
    @CurrentUser() user: AuthenticatedUser,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Query('lines') lines?: string,
  ) {
    const parsed = lines === undefined ? PROJECT_LOG_DEFAULT_LINES : Number.parseInt(lines, 10);
    return this.logs.read(user, projectId, Number.isNaN(parsed) ? PROJECT_LOG_DEFAULT_LINES : parsed);
  }
}
