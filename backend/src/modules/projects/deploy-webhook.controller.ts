import {
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { CurrentUser } from '../../core/http/current-user.decorator';
import { Public } from '../../core/http/public.decorator';
import type { AuthenticatedUser } from '../../core/authz/authenticated-user';
import { DeployWebhookService } from './deploy-webhook.service';

/**
 * Deploy webhook management, for a project's members (ADR-096 §9).
 *
 *   GET    /projects/:projectId/deploy-webhook   state and payload URL
 *   POST   /projects/:projectId/deploy-webhook   enable or rotate; returns the secret once
 *   DELETE /projects/:projectId/deploy-webhook   disable
 */
@Controller('projects')
export class DeployWebhookController {
  constructor(private readonly webhooks: DeployWebhookService) {}

  @Get(':projectId/deploy-webhook')
  summary(
    @CurrentUser() user: AuthenticatedUser,
    @Param('projectId', ParseUUIDPipe) projectId: string,
  ) {
    return this.webhooks.summary(user, projectId);
  }

  @Post(':projectId/deploy-webhook')
  @HttpCode(HttpStatus.OK)
  enable(
    @CurrentUser() user: AuthenticatedUser,
    @Param('projectId', ParseUUIDPipe) projectId: string,
  ) {
    return this.webhooks.enable(user, projectId);
  }

  @Delete(':projectId/deploy-webhook')
  disable(
    @CurrentUser() user: AuthenticatedUser,
    @Param('projectId', ParseUUIDPipe) projectId: string,
  ) {
    return this.webhooks.disable(user, projectId);
  }
}

/**
 * The delivery endpoint GitHub calls (ADR-096 §9). Public: GitHub carries no
 * Cartenz token. The HMAC signature over the raw body, checked against the
 * project's sealed secret, is the authentication.
 *
 *   POST /webhooks/github/:projectId
 */
@Controller('webhooks/github')
export class GitHubWebhookReceiverController {
  constructor(private readonly webhooks: DeployWebhookService) {}

  @Public()
  @Post(':projectId')
  @HttpCode(HttpStatus.ACCEPTED)
  receive(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Req() request: RawBodyRequest<Request>,
    @Headers('x-hub-signature-256') signature: string | undefined,
    @Headers('x-github-event') event: string | undefined,
  ) {
    return this.webhooks.receive(projectId, request.rawBody, signature, event);
  }
}
