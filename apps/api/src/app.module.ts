import { DynamicModule, Module } from '@nestjs/common';
import {
  type AiIntegrationConfig,
  loadAiIntegrationConfig,
} from './common/config/ai-integration.config.js';
import type { AuthConfig } from './common/config/auth.config.js';
import { type MediaConfig, loadMediaConfig } from './common/config/media.config.js';
import {
  QUEUE_CONFIG_TOKEN,
  type QueueConfig,
  loadQueueConfig,
} from './common/config/queue.config.js';
import { RedactedSecurityLogger } from './common/logging/redacted-logger.js';
import {
  type RateLimiterPort,
  RateLimiterService,
} from './common/security/rate-limiter.service.js';
import { PrismaService } from './infrastructure/database/prisma.service.js';
import { TenantContextService } from './infrastructure/database/tenant-context.service.js';
import { OutboxService } from './infrastructure/outbox/outbox.service.js';
import {
  MEDIA_CONFIG_TOKEN,
  OBJECT_STORAGE_TOKEN,
  type ObjectStoragePort,
} from './infrastructure/storage/object-storage.port.js';
import { S3ObjectStorageAdapter } from './infrastructure/storage/s3-object-storage.adapter.js';
import {
  AI_INTEGRATION_CONFIG_TOKEN,
  AI_TRANSCRIPTION_CLIENT_TOKEN,
  type AiTranscriptionClientPort,
} from './modules/ai-integration/ai-transcription-client.port.js';
import { HttpAiTranscriptionClient } from './modules/ai-integration/http-ai-transcription.client.js';
import { AudioPreprocessingController } from './modules/audio-preprocessing/audio-preprocessing.controller.js';
import { AudioPreprocessingService } from './modules/audio-preprocessing/audio-preprocessing.service.js';
import { AdminSecurityController } from './modules/audit-governance/admin-security.controller.js';
import { AuditLogService } from './modules/audit-governance/audit-log.service.js';
import { CreditLedgerService } from './modules/billing-credits/credit-ledger.service.js';
import { AuthController } from './modules/identity-access/auth.controller.js';
import { AuthService } from './modules/identity-access/auth.service.js';
import { CryptoService } from './modules/identity-access/crypto.service.js';
import {
  type EmailDeliveryPort,
  InMemoryEmailDeliveryAdapter,
} from './modules/identity-access/email-delivery.port.js';
import { AdminPermissionGuard } from './modules/identity-access/guards/admin-permission.guard.js';
import { AuthGuard } from './modules/identity-access/guards/auth.guard.js';
import { OAuthRegistryService } from './modules/identity-access/oauth/oauth-registry.service.js';
import {
  AUTH_CONFIG_TOKEN,
  EMAIL_DELIVERY_TOKEN,
  RATE_LIMITER_TOKEN,
} from './modules/identity-access/tokens.js';
import { UsersController } from './modules/identity-access/users.controller.js';
import { AUDIO_VERIFICATION_TOKEN } from './modules/media/audio-verification.port.js';
import { AudioVerifierService } from './modules/media/audio-verifier.service.js';
import { MediaController } from './modules/media/media.controller.js';
import { MediaService } from './modules/media/media.service.js';
import { ScoreRevisionStorageService } from './modules/music/score-revision-storage.service.js';
import { ScoreService } from './modules/music/score.service.js';
import { ScoresController } from './modules/music/scores.controller.js';
import { ProjectService } from './modules/project/project.service.js';
import { ProjectsController } from './modules/project/projects.controller.js';
import { TranscriptionMetricsService } from './modules/transcription/transcription-metrics.service.js';
import { TranscriptionOutboxRelayService } from './modules/transcription/transcription-outbox-relay.service.js';
import { TranscriptionController } from './modules/transcription/transcription.controller.js';
import { TranscriptionService } from './modules/transcription/transcription.service.js';
import { InvitationsController } from './modules/workspace/invitations.controller.js';
import { WorkspaceInvitationService } from './modules/workspace/workspace-invitation.service.js';
import { WorkspaceService } from './modules/workspace/workspace.service.js';
import { WorkspacesController } from './modules/workspace/workspaces.controller.js';

export interface AppModuleOptions {
  config: AuthConfig;
  mediaConfig?: MediaConfig;
  queueConfig?: QueueConfig;
  aiConfig?: AiIntegrationConfig;
  aiClient?: AiTranscriptionClientPort;
  objectStorage?: ObjectStoragePort;
  prisma?: PrismaService;
  emailDelivery?: EmailDeliveryPort;
  logger?: RedactedSecurityLogger;
  rateLimiter?: RateLimiterPort;
}

@Module({})
export class AppModule {
  static register(options: AppModuleOptions): DynamicModule {
    const prisma = options.prisma ?? new PrismaService();
    const emailDelivery = options.emailDelivery ?? new InMemoryEmailDeliveryAdapter();
    const logger = options.logger ?? new RedactedSecurityLogger();
    const rateLimiter: RateLimiterPort = options.rateLimiter ?? new RateLimiterService();
    const mediaConfig = options.mediaConfig ?? loadMediaConfig();
    const queueConfig = options.queueConfig ?? loadQueueConfig();
    const aiConfig = options.aiConfig ?? loadAiIntegrationConfig();
    const aiClient: AiTranscriptionClientPort =
      options.aiClient ?? new HttpAiTranscriptionClient(aiConfig);
    const objectStorage: ObjectStoragePort =
      options.objectStorage ?? new S3ObjectStorageAdapter(mediaConfig);

    return {
      module: AppModule,
      controllers: [
        AuthController,
        UsersController,
        WorkspacesController,
        InvitationsController,
        ProjectsController,
        MediaController,
        AudioPreprocessingController,
        TranscriptionController,
        ScoresController,
        AdminSecurityController,
      ],
      providers: [
        { provide: AUTH_CONFIG_TOKEN, useValue: options.config },
        { provide: MEDIA_CONFIG_TOKEN, useValue: mediaConfig },
        { provide: QUEUE_CONFIG_TOKEN, useValue: queueConfig },
        { provide: AI_INTEGRATION_CONFIG_TOKEN, useValue: aiConfig },
        { provide: AI_TRANSCRIPTION_CLIENT_TOKEN, useValue: aiClient },
        { provide: OBJECT_STORAGE_TOKEN, useValue: objectStorage },
        { provide: EMAIL_DELIVERY_TOKEN, useValue: emailDelivery },
        { provide: RATE_LIMITER_TOKEN, useValue: rateLimiter },
        { provide: PrismaService, useValue: prisma },
        { provide: RedactedSecurityLogger, useValue: logger },
        TenantContextService,
        OutboxService,
        CreditLedgerService,
        ScoreRevisionStorageService,
        ScoreService,
        AuditLogService,
        CryptoService,
        OAuthRegistryService,
        AuthService,
        WorkspaceService,
        WorkspaceInvitationService,
        ProjectService,
        AudioVerifierService,
        { provide: AUDIO_VERIFICATION_TOKEN, useExisting: AudioVerifierService },
        MediaService,
        TranscriptionMetricsService,
        AudioPreprocessingService,
        TranscriptionService,
        TranscriptionOutboxRelayService,
        AuthGuard,
        AdminPermissionGuard,
      ],
    };
  }
}
