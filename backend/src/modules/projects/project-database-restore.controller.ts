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
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { IsIn, IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { CurrentUser } from '../../core/http/current-user.decorator';
import type { AuthenticatedUser } from '../../core/authz/authenticated-user';
import { ProjectDatabaseRestoreService } from './project-database-restore.service';

class CreateDatabaseRestoreDto {
  /** Required for mode "new"; ignored for "replace". */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  label?: string;

  @IsOptional()
  @IsIn(['new', 'replace'])
  mode?: 'new' | 'replace';

  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  fileName!: string;

  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  sizeBytes!: number;
}

/**
 * "Restore database" on a branch instance (admins only): open an upload, send
 * the zip in 8 MB application/octet-stream chunks, then finish to queue the
 * load into a new "<instance>_<label>" database.
 */
@Controller('projects/:projectId')
export class ProjectDatabaseRestoreController {
  constructor(private readonly restores: ProjectDatabaseRestoreService) {}

  @Get('branch-instances/:instanceId/database-restores')
  async list(
    @CurrentUser() user: AuthenticatedUser,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
  ) {
    return {
      available: this.restores.available,
      maxBytes: this.restores.maxBytes,
      restores: await this.restores.list(user, projectId, instanceId),
    };
  }

  @Post('branch-instances/:instanceId/database-restores')
  @HttpCode(HttpStatus.CREATED)
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
    @Body() dto: CreateDatabaseRestoreDto,
  ) {
    return this.restores.create(user, projectId, instanceId, dto);
  }

  @Put('database-restores/:restoreId/chunk')
  @HttpCode(HttpStatus.OK)
  chunk(
    @CurrentUser() user: AuthenticatedUser,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('restoreId', ParseUUIDPipe) restoreId: string,
    @Query('offset') offset: string,
    @Req() request: Request,
  ) {
    return this.restores.writeChunk(
      user,
      projectId,
      restoreId,
      /^[0-9]{1,15}$/.test(offset ?? '') ? Number(offset) : -1,
      request.body as Buffer,
    );
  }

  @Post('database-restores/:restoreId/finish')
  @HttpCode(HttpStatus.ACCEPTED)
  finish(
    @CurrentUser() user: AuthenticatedUser,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('restoreId', ParseUUIDPipe) restoreId: string,
  ) {
    return this.restores.finish(user, projectId, restoreId);
  }

  @Delete('database-restores/:restoreId')
  @HttpCode(HttpStatus.NO_CONTENT)
  cancel(
    @CurrentUser() user: AuthenticatedUser,
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('restoreId', ParseUUIDPipe) restoreId: string,
  ) {
    return this.restores.cancel(user, projectId, restoreId);
  }
}
