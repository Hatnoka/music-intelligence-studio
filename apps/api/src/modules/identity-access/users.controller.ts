import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Patch,
  Req,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../../infrastructure/database/prisma.service.js';
import { AuthGuard, type AuthenticatedRequest } from './guards/auth.guard.js';

const updateProfileSchema = z.object({
  displayName: z.string().min(1).max(120).optional(),
  locale: z.string().min(2).max(16).optional(),
  timezone: z.string().min(2).max(64).optional(),
});

@Controller('api/v1/users')
@UseGuards(AuthGuard)
export class UsersController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('me')
  async getMe(@Req() req: AuthenticatedRequest) {
    const userId = req.auth!.userId;
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        emailVerifiedAt: true,
        mfaEnabled: true,
        lastLoginAt: true,
        passwordChangedAt: true,
        createdAt: true,
        profile: {
          select: {
            displayName: true,
            avatarUrl: true,
            locale: true,
            timezone: true,
          },
        },
        workspaceMemberships: {
          where: { workspace: { deletedAt: null } },
          select: {
            role: true,
            workspace: {
              select: { id: true, name: true, slug: true, type: true },
            },
          },
        },
      },
    });

    return {
      id: user.id,
      email: user.email,
      emailVerified: user.emailVerifiedAt !== null,
      mfaEnabled: user.mfaEnabled,
      lastLoginAt: user.lastLoginAt,
      passwordChangedAt: user.passwordChangedAt,
      createdAt: user.createdAt,
      profile: user.profile,
      platformRoles: req.auth!.platformRoles,
      permissions: req.auth!.permissions,
      channel: req.auth!.channel,
      workspaces: user.workspaceMemberships.map((m) => ({
        id: m.workspace.id,
        name: m.workspace.name,
        slug: m.workspace.slug,
        type: m.workspace.type,
        role: m.role,
      })),
    };
  }

  @Patch('me')
  async updateMe(@Body() body: unknown, @Req() req: AuthenticatedRequest) {
    const parsed = updateProfileSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        message: 'Invalid profile update payload.',
      });
    }

    const updated = await this.prisma.userProfile.upsert({
      where: { userId: req.auth!.userId },
      create: {
        userId: req.auth!.userId,
        displayName: parsed.data.displayName ?? req.auth!.email,
        locale: parsed.data.locale ?? 'en-US',
        timezone: parsed.data.timezone ?? 'UTC',
      },
      update: {
        ...(parsed.data.displayName ? { displayName: parsed.data.displayName } : {}),
        ...(parsed.data.locale ? { locale: parsed.data.locale } : {}),
        ...(parsed.data.timezone ? { timezone: parsed.data.timezone } : {}),
      },
      select: {
        displayName: true,
        locale: true,
        timezone: true,
        updatedAt: true,
      },
    });

    return { profile: updated };
  }
}
