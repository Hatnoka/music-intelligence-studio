import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { RequestMeta } from '../identity-access/auth.service.js';
import { AuthGuard, type AuthenticatedRequest } from '../identity-access/guards/auth.guard.js';
import { WorkspaceInvitationService } from './workspace-invitation.service.js';

function getMeta(req: AuthenticatedRequest): RequestMeta {
  const reqId = req.headers['x-request-id'];
  return {
    requestId: typeof reqId === 'string' && reqId ? reqId : 'req_inv',
    ip: req.ip ?? req.socket?.remoteAddress,
    userAgent: req.headers['user-agent'],
  };
}

@Controller('api/v1/invitations')
export class InvitationsController {
  constructor(private readonly invitationService: WorkspaceInvitationService) {}

  @Get(':token')
  async previewInvitation(@Param('token') token: string) {
    return this.invitationService.previewInvitation(token);
  }

  @Post(':token/accept')
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.OK)
  async acceptInvitation(@Param('token') token: string, @Req() req: AuthenticatedRequest) {
    return this.invitationService.acceptInvitation(
      req.auth!.userId,
      req.auth!.email,
      req.auth!.sessionId,
      token,
      getMeta(req),
    );
  }

  @Post(':token/decline')
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.OK)
  async declineInvitation(@Param('token') token: string, @Req() req: AuthenticatedRequest) {
    return this.invitationService.declineInvitation(
      req.auth!.userId,
      req.auth!.email,
      token,
      getMeta(req),
    );
  }
}
