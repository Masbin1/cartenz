import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
} from '@nestjs/common';
import { ProjectBranchInstanceService } from './project-branch-instance.service';
import { CurrentUser } from '../../core/http/current-user.decorator';
import type { AuthenticatedUser } from '../../core/authz/authenticated-user';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

class ProvisionBranchDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  branch!: string;
}

/**
 * Per-branch Odoo instance management.
 *
 * Mounted under /projects/:projectId/branch-instances so it sits alongside
 * the other project-scoped resources (environments, backups, etc.).
 */
@Controller('projects/:projectId/branch-instances')
export class ProjectBranchInstanceController {
  constructor(private readonly service: ProjectBranchInstanceService) {}

  @Get()
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Param('projectId', ParseUUIDPipe) projectId: string,
  ) {
    return this.service.list(user, projectId);
  }

  /** Whether start/stop and provisioning are available on this deployment. */
  @Get('capabilities')
  capabilities() {
    return {
      provisionAvailable: this.service.provisionAvailable,
      startStopAvailable: this.service.startStopAvailable,
    };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  provision(
    @CurrentUser() user: AuthenticatedUser,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Body() dto: ProvisionBranchDto,
  ) {
    return this.service.provision(user, projectId, dto.branch);
  }

  @Put(':instanceId/start')
  @HttpCode(HttpStatus.OK)
  start(
    @CurrentUser() user: AuthenticatedUser,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
  ) {
    return this.service.start(user, instanceId);
  }

  @Put(':instanceId/stop')
  @HttpCode(HttpStatus.OK)
  stop(
    @CurrentUser() user: AuthenticatedUser,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
  ) {
    return this.service.stop(user, instanceId);
  }

  @Post(':instanceId/master-password/reveal')
  @HttpCode(HttpStatus.OK)
  revealMasterPassword(
    @CurrentUser() user: AuthenticatedUser,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
  ) {
    return this.service.revealMasterPassword(user, instanceId);
  }

  @Delete(':instanceId')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(
    @CurrentUser() user: AuthenticatedUser,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
  ) {
    return this.service.remove(user, instanceId);
  }
}
