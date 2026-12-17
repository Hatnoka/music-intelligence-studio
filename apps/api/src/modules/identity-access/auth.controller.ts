import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { AuthChannel } from '@prisma/client';
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { AuthConfig } from '../../common/config/auth.config.js';
import { generateSignedCsrfToken } from '../../common/security/csrf.middleware.js';
import { AuthService, type RequestMeta } from './auth.service.js';
import {
  ADMIN_REFRESH_COOKIE_NAME,
  WEB_REFRESH_COOKIE_NAME,
  clearAuthCookies,
  setAuthCookies,
  setCsrfCookie,
} from './cookie.helper.js';
import { CryptoService } from './crypto.service.js';
import { AuthGuard, type AuthenticatedRequest } from './guards/auth.guard.js';
import { OAuthRegistryService } from './oauth/oauth-registry.service.js';
import { AUTH_CONFIG_TOKEN } from './tokens.js';

const registerSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(1).max(128),
  displayName: z.string().trim().min(1).max(120),
});

const loginSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(1).max(128),
  deviceLabel: z.string().max(120).optional(),
});

const verifyEmailSchema = z.object({
  token: z.string().min(16).max(256),
});

const forgotPasswordSchema = z.object({
  email: z.string().trim().email().max(320),
});

const resetPasswordSchema = z.object({
  token: z.string().min(16).max(256),
  newPassword: z.string().min(1).max(128),
});

const mfaSetupSchema = z.object({
  currentPassword: z.string().min(1).max(128),
});

const mfaVerifySchema = z.object({
  code: z.string().min(6).max(16),
});

const mfaCompleteLoginSchema = z.object({
  challengeToken: z.string().min(16).max(256),
  totpCode: z.string().min(6).max(16).optional(),
  recoveryCode: z.string().min(8).max(32).optional(),
});

const mfaReauthSchema = z.object({
  currentPassword: z.string().min(1).max(128),
});

const adminBootstrapSetupSchema = z.object({
  bootstrapToken: z.string().min(16).max(256),
});

const adminBootstrapVerifySchema = z.object({
  bootstrapToken: z.string().min(16).max(256),
  code: z.string().min(6).max(16),
});

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new BadRequestException({
      errorCode: 'VALIDATION_ERROR',
      message: 'Request validation failed.',
      details: result.error.issues.map((i) => ({
        field: i.path.join('.'),
        reason: i.message,
      })),
    });
  }
  return result.data;
}

function extractMeta(req: Request, deviceLabel?: string): RequestMeta {
  const reqId = req.headers['x-request-id'];
  return {
    requestId: typeof reqId === 'string' && reqId ? reqId : 'req_api',
    ip: req.ip ?? req.socket?.remoteAddress,
    userAgent: req.headers['user-agent'],
    deviceLabel,
  };
}

@Controller('api/v1')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly crypto: CryptoService,
    @Inject(AUTH_CONFIG_TOKEN) private readonly config: AuthConfig,
    private readonly oauthRegistry: OAuthRegistryService,
  ) {}

  @Get('auth/csrf')
  getCsrfToken(@Res({ passthrough: true }) res: Response) {
    const csrfToken = generateSignedCsrfToken(this.config.jwtAccessSecret);
    setCsrfCookie(res, csrfToken, this.config);
    return { csrfToken };
  }

  @Post('auth/register')
  @HttpCode(HttpStatus.CREATED)
  async register(@Body() body: unknown, @Req() req: Request) {
    const data = parseBody(registerSchema, body);
    return this.authService.register(data, extractMeta(req));
  }

  @Post('auth/verify-email')
  @HttpCode(HttpStatus.OK)
  async verifyEmail(@Body() body: unknown, @Req() req: Request) {
    const data = parseBody(verifyEmailSchema, body);
    return this.authService.verifyEmail(data.token, extractMeta(req));
  }

  @Post('auth/login')
  @HttpCode(HttpStatus.OK)
  async login(
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const data = parseBody(loginSchema, body);
    const result = await this.authService.login(
      { email: data.email, password: data.password, channel: AuthChannel.WEB },
      extractMeta(req, data.deviceLabel),
    );

    if (result.status !== 'AUTHENTICATED') {
      return result;
    }

    setAuthCookies(res, result.tokens, this.config);
    return {
      status: 'AUTHENTICATED',
      user: result.user,
    };
  }

  @Post('admin/auth/login')
  @HttpCode(HttpStatus.OK)
  async adminLogin(
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const data = parseBody(loginSchema, body);
    const result = await this.authService.login(
      { email: data.email, password: data.password, channel: AuthChannel.ADMIN },
      extractMeta(req, data.deviceLabel),
    );

    if (result.status !== 'AUTHENTICATED') {
      return result;
    }

    setAuthCookies(res, result.tokens, this.config);
    return {
      status: 'AUTHENTICATED',
      user: result.user,
    };
  }

  @Post('admin/auth/mfa/bootstrap-setup')
  @HttpCode(HttpStatus.OK)
  async adminBootstrapMfaSetup(@Body() body: unknown, @Req() req: Request) {
    const data = parseBody(adminBootstrapSetupSchema, body);
    return this.authService.adminBootstrapMfaSetup(data.bootstrapToken, extractMeta(req));
  }

  @Post('admin/auth/mfa/bootstrap-verify')
  @HttpCode(HttpStatus.OK)
  async adminBootstrapMfaVerify(
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const data = parseBody(adminBootstrapVerifySchema, body);
    const result = await this.authService.adminBootstrapMfaVerify(data, extractMeta(req));
    setAuthCookies(res, result.tokens, this.config);
    return {
      status: 'AUTHENTICATED',
      user: result.user,
      recoveryCodes: result.recoveryCodes,
    };
  }

  @Post('auth/mfa/complete-login')
  @HttpCode(HttpStatus.OK)
  async completeMfaLogin(
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const data = parseBody(mfaCompleteLoginSchema, body);
    const result = await this.authService.completeMfaLogin(data, extractMeta(req));
    setAuthCookies(res, result.tokens, this.config);
    return {
      status: 'AUTHENTICATED',
      user: result.user,
    };
  }

  @Post('auth/refresh')
  @HttpCode(HttpStatus.OK)
  async refreshWeb(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const rawRefresh = req.cookies?.[WEB_REFRESH_COOKIE_NAME];
    if (typeof rawRefresh !== 'string' || rawRefresh.length === 0) {
      clearAuthCookies(res, this.config, AuthChannel.WEB);
      throw new UnauthorizedException({
        errorCode: 'MISSING_REFRESH_TOKEN',
        message: 'Web refresh token cookie is required.',
      });
    }

    try {
      const tokens = await this.authService.refresh(
        rawRefresh,
        AuthChannel.WEB,
        extractMeta(req),
      );
      setAuthCookies(res, tokens, this.config);
      return { refreshed: true };
    } catch (error) {
      clearAuthCookies(res, this.config, AuthChannel.WEB);
      throw error;
    }
  }

  @Post('admin/auth/refresh')
  @HttpCode(HttpStatus.OK)
  async refreshAdmin(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const rawRefresh = req.cookies?.[ADMIN_REFRESH_COOKIE_NAME];
    if (typeof rawRefresh !== 'string' || rawRefresh.length === 0) {
      clearAuthCookies(res, this.config, AuthChannel.ADMIN);
      throw new UnauthorizedException({
        errorCode: 'MISSING_REFRESH_TOKEN',
        message: 'Admin refresh token cookie is required.',
      });
    }

    try {
      const tokens = await this.authService.refresh(
        rawRefresh,
        AuthChannel.ADMIN,
        extractMeta(req),
      );
      setAuthCookies(res, tokens, this.config);
      return { refreshed: true };
    } catch (error) {
      clearAuthCookies(res, this.config, AuthChannel.ADMIN);
      throw error;
    }
  }

  @Post('auth/logout')
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.OK)
  async logout(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    await this.authService.logout(req.auth!.userId, req.auth!.sessionId, extractMeta(req));
    clearAuthCookies(res, this.config, req.auth!.channel);
    return { loggedOut: true };
  }

  @Post('auth/forgot-password')
  @HttpCode(HttpStatus.OK)
  async forgotPassword(@Body() body: unknown, @Req() req: Request) {
    const data = parseBody(forgotPasswordSchema, body);
    return this.authService.forgotPassword(data.email, extractMeta(req));
  }

  @Post('auth/reset-password')
  @HttpCode(HttpStatus.OK)
  async resetPassword(@Body() body: unknown, @Req() req: Request) {
    const data = parseBody(resetPasswordSchema, body);
    return this.authService.resetPassword(data, extractMeta(req));
  }

  @Get('auth/sessions')
  @UseGuards(AuthGuard)
  async listSessions(@Req() req: AuthenticatedRequest) {
    const sessions = await this.authService.listSessions(req.auth!.userId, req.auth!.sessionId);
    return { sessions };
  }

  @Delete('auth/sessions/:id')
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.OK)
  async revokeSession(@Param('id') sessionId: string, @Req() req: AuthenticatedRequest) {
    await this.authService.revokeSession(req.auth!.userId, sessionId, extractMeta(req));
    return { revoked: true };
  }

  @Delete('auth/sessions')
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.OK)
  async revokeAllSessions(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.authService.revokeAllSessions(req.auth!.userId, extractMeta(req));
    clearAuthCookies(res, this.config, AuthChannel.WEB);
    clearAuthCookies(res, this.config, AuthChannel.ADMIN);
    return result;
  }

  @Post('auth/mfa/setup')
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.OK)
  async setupMfa(@Body() body: unknown, @Req() req: AuthenticatedRequest) {
    const data = parseBody(mfaSetupSchema, body);
    return this.authService.setupMfa(req.auth!.userId, data.currentPassword, extractMeta(req));
  }

  @Post('auth/mfa/verify')
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.OK)
  async verifyMfa(@Body() body: unknown, @Req() req: AuthenticatedRequest) {
    const data = parseBody(mfaVerifySchema, body);
    return this.authService.verifyMfaSetup(req.auth!.userId, data.code, extractMeta(req));
  }

  @Post('auth/mfa/recovery-codes/regenerate')
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.OK)
  async regenerateRecoveryCodes(@Body() body: unknown, @Req() req: AuthenticatedRequest) {
    const data = parseBody(mfaReauthSchema, body);
    return this.authService.regenerateRecoveryCodes(
      req.auth!.userId,
      data.currentPassword,
      extractMeta(req),
    );
  }

  @Post('auth/mfa/disable')
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.OK)
  async disableMfa(@Body() body: unknown, @Req() req: AuthenticatedRequest) {
    const data = parseBody(mfaReauthSchema, body);
    return this.authService.disableMfa(req.auth!.userId, data.currentPassword, extractMeta(req));
  }

  @Get('auth/oauth/providers')
  listOAuthProviders() {
    return { configuredProviders: this.oauthRegistry.listConfiguredProviders() };
  }

  @Get('auth/oauth/:provider/start')
  startOAuth(@Param('provider') providerId: string) {
    const provider = this.oauthRegistry.getProvider(providerId);
    const state = this.crypto.generateOpaqueToken(16);
    const challenge = this.crypto.generateOpaqueToken(24);
    return { authorizationUrl: provider.buildAuthorizationUrl(state, challenge) };
  }
}
