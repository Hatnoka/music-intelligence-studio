import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  MediaAssetStatus,
  MediaReconciliationJobStatus,
  MediaVerificationJobStatus,
  Prisma,
  UploadSessionStatus,
  WorkspaceMemberRole,
} from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { MediaConfig } from '../../common/config/media.config.js';
import type { RateLimiterPort } from '../../common/security/rate-limiter.service.js';
import { TenantContextService } from '../../infrastructure/database/tenant-context.service.js';
import { OutboxService } from '../../infrastructure/outbox/outbox.service.js';
import {
  MEDIA_CONFIG_TOKEN,
  OBJECT_STORAGE_TOKEN,
  type CompletedMultipartPart,
  type ObjectStoragePort,
  buildCanonicalObjectKey,
} from '../../infrastructure/storage/object-storage.port.js';
import { AuditLogService } from '../audit-governance/audit-log.service.js';
import type { RequestMeta } from '../identity-access/auth.service.js';
import { RATE_LIMITER_TOKEN } from '../identity-access/tokens.js';
import {
  AUDIO_VERIFICATION_TOKEN,
  type AudioVerificationPort,
} from './audio-verification.port.js';

const ALL_WS_ROLES: readonly WorkspaceMemberRole[] = [
  WorkspaceMemberRole.OWNER,
  WorkspaceMemberRole.ADMIN,
  WorkspaceMemberRole.EDITOR,
  WorkspaceMemberRole.MEMBER,
  WorkspaceMemberRole.VIEWER,
];

const UPLOAD_WS_ROLES: readonly WorkspaceMemberRole[] = [
  WorkspaceMemberRole.OWNER,
  WorkspaceMemberRole.ADMIN,
  WorkspaceMemberRole.EDITOR,
];

const MANAGE_WS_ROLES: readonly WorkspaceMemberRole[] = [
  WorkspaceMemberRole.OWNER,
  WorkspaceMemberRole.ADMIN,
];

const PREVIEWABLE_AUDIO_MIMES = new Set([
  'audio/wav',
  'audio/mpeg',
  'audio/ogg',
  'audio/mp4',
  'audio/flac',
  'audio/aac',
]);

export function sanitizeFilename(raw: string): string {
  const base = raw
    .replace(/[/\\]/g, '_')
    .replace(/\.\.+/g, '.')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f"';]/g, '')
    .trim();
  const safe = base.length > 0 ? base : 'audio-file.bin';
  return safe.slice(0, 180);
}

interface LockedQuotaRow {
  workspace_id: string;
  quota_limit_bytes: bigint;
  used_bytes: bigint;
  retained_bytes: bigint;
  reserved_bytes: bigint;
  asset_count: number;
  retained_asset_count: number;
  active_upload_count: number;
}

interface LockedAssetRow {
  id: string;
  workspace_id: string;
  uploaded_by_user_id: string;
  storage_bucket: string;
  storage_key: string;
  byte_size: bigint;
  status: MediaAssetStatus;
  retention_expires_at: Date | null;
  purged_at: Date | null;
  delete_attempts: number;
}

@Injectable()
export class MediaService {
  constructor(
    private readonly tenantContext: TenantContextService,
    @Inject(OBJECT_STORAGE_TOKEN) private readonly storage: ObjectStoragePort,
    @Inject(MEDIA_CONFIG_TOKEN) private readonly config: MediaConfig,
    private readonly outbox: OutboxService,
    private readonly auditLog: AuditLogService,
    @Inject(AUDIO_VERIFICATION_TOKEN) private readonly verifier: AudioVerificationPort,
    @Inject(RATE_LIMITER_TOKEN) private readonly rateLimiter: RateLimiterPort,
  ) {}

  private async ensureAndLockQuota(
    tx: Prisma.TransactionClient,
    workspaceId: string,
  ): Promise<LockedQuotaRow> {
    await tx.$executeRaw`
      INSERT INTO workspace_storage_quotas (workspace_id, quota_limit_bytes)
      VALUES (${workspaceId}::uuid, ${this.config.defaultWorkspaceQuotaBytes})
      ON CONFLICT (workspace_id) DO NOTHING
    `;

    const rows = await tx.$queryRaw<LockedQuotaRow[]>`
      SELECT
        workspace_id,
        quota_limit_bytes,
        used_bytes,
        retained_bytes,
        reserved_bytes,
        asset_count,
        retained_asset_count,
        active_upload_count
      FROM workspace_storage_quotas
      WHERE workspace_id = ${workspaceId}::uuid
      FOR UPDATE
    `;
    return rows[0]!;
  }

  private async lockAsset(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    assetId: string,
  ): Promise<LockedAssetRow | null> {
    const rows = await tx.$queryRaw<LockedAssetRow[]>`
      SELECT
        id,
        workspace_id,
        uploaded_by_user_id,
        storage_bucket,
        storage_key,
        byte_size,
        status,
        retention_expires_at,
        purged_at,
        delete_attempts
      FROM media_assets
      WHERE id = ${assetId}::uuid AND workspace_id = ${workspaceId}::uuid
      FOR UPDATE
    `;
    return rows[0] ?? null;
  }

  async getStorageQuota(actorUserId: string, workspaceId: string) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WS_ROLES,
      async (tx, ctx) => {
        const q = await this.ensureAndLockQuota(tx, ctx.workspaceId);
        const physicalUsed = q.used_bytes + q.retained_bytes;
        const available = q.quota_limit_bytes - physicalUsed - q.reserved_bytes;
        return {
          workspaceId: ctx.workspaceId,
          quotaLimitBytes: q.quota_limit_bytes.toString(),
          usedBytes: q.used_bytes.toString(),
          activeUsedBytes: q.used_bytes.toString(),
          retainedBytes: q.retained_bytes.toString(),
          physicalUsedBytes: physicalUsed.toString(),
          reservedBytes: q.reserved_bytes.toString(),
          availableBytes: (available > 0n ? available : 0n).toString(),
          assetCount: q.asset_count,
          retainedAssetCount: q.retained_asset_count,
          activeUploadCount: q.active_upload_count,
          maxFileSizeBytes: this.config.maxFileSizeBytes,
          multipartThresholdBytes: this.config.multipartThresholdBytes,
          multipartPartSizeBytes: this.config.multipartPartSizeBytes,
          maxAudioDurationMs: this.config.maxAudioDurationMs,
        };
      },
    );
  }

  async createUploadSession(
    actorUserId: string,
    workspaceId: string,
    input: {
      originalFilename: string;
      declaredMimeType: string;
      byteSize: number;
      sha256Hex: string;
      projectId?: string;
      idempotencyKey?: string;
    },
    meta: RequestMeta,
  ) {
    if (input.byteSize <= 0 || input.byteSize > this.config.maxFileSizeBytes) {
      throw new BadRequestException({
        errorCode: 'FILE_SIZE_OUT_OF_BOUNDS',
        message: `File size must be between 1 byte and ${this.config.maxFileSizeBytes} bytes.`,
      });
    }

    if (!/^[a-fA-F0-9]{64}$/.test(input.sha256Hex)) {
      throw new BadRequestException({
        errorCode: 'INVALID_SHA256',
        message: 'Expected SHA-256 must be a 64-character hexadecimal string.',
      });
    }

    const sanitizedName = sanitizeFilename(input.originalFilename);
    const normalizedSha256 = input.sha256Hex.toLowerCase();
    const isMultipart = input.byteSize > this.config.multipartThresholdBytes;
    const partSizeBytes = isMultipart ? this.config.multipartPartSizeBytes : null;
    const totalParts = isMultipart
      ? Math.ceil(input.byteSize / this.config.multipartPartSizeBytes)
      : null;

    await this.storage.ensurePrivateBucket(this.config.s3BucketMedia);

    const created = await this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      UPLOAD_WS_ROLES,
      async (tx, ctx) => {
        if (input.idempotencyKey) {
          const existing = await tx.mediaUploadSession.findUnique({
            where: { idempotencyKey: input.idempotencyKey },
            include: { mediaAsset: true },
          });
          if (existing && existing.workspaceId === ctx.workspaceId) {
            return { reused: true as const, session: existing, asset: existing.mediaAsset };
          }
        }

        if (input.projectId) {
          const proj = await tx.project.findFirst({
            where: { id: input.projectId, workspaceId: ctx.workspaceId, status: 'ACTIVE' },
            select: { id: true },
          });
          if (!proj) {
            throw new NotFoundException({
              errorCode: 'PROJECT_NOT_FOUND',
              message: 'Target project not found or not active in this workspace.',
            });
          }
        }

        // Row-locked PostgreSQL storage quota check (active + retained + reserved + requested <= limit)
        const quota = await this.ensureAndLockQuota(tx, ctx.workspaceId);
        const requestedBig = BigInt(input.byteSize);

        if (quota.active_upload_count >= this.config.maxConcurrentUploadsPerWorkspace) {
          throw new ConflictException({
            errorCode: 'CONCURRENT_UPLOAD_LIMIT_EXCEEDED',
            message: `Maximum concurrent uploads (${this.config.maxConcurrentUploadsPerWorkspace}) reached for this workspace.`,
          });
        }

        const totalCommitted = quota.used_bytes + quota.retained_bytes + quota.reserved_bytes;
        if (totalCommitted + requestedBig > quota.quota_limit_bytes) {
          throw new ForbiddenException({
            errorCode: 'WORKSPACE_STORAGE_QUOTA_EXCEEDED',
            message:
              'Insufficient workspace storage quota (including retained soft-deleted assets and active uploads).',
          });
        }

        const assetId = randomUUID();
        const storageKey = buildCanonicalObjectKey(ctx.workspaceId, assetId, 'original');
        const presignedExpiresAt = new Date(
          Date.now() + this.config.uploadSessionTtlSeconds * 1000,
        );

        const asset = await tx.mediaAsset.create({
          data: {
            id: assetId,
            workspaceId: ctx.workspaceId,
            uploadedByUserId: actorUserId,
            storageBucket: this.config.s3BucketMedia,
            storageKey,
            originalFilename: sanitizedName,
            mimeType: input.declaredMimeType.slice(0, 128),
            byteSize: requestedBig,
            sha256Hex: normalizedSha256,
            status: MediaAssetStatus.UPLOADING,
          },
        });

        const session = await tx.mediaUploadSession.create({
          data: {
            workspaceId: ctx.workspaceId,
            mediaAssetId: asset.id,
            initiatedByUserId: actorUserId,
            targetProjectId: input.projectId ?? null,
            idempotencyKey: input.idempotencyKey ?? null,
            expectedByteSize: requestedBig,
            expectedSha256Hex: normalizedSha256,
            isMultipart,
            partSizeBytes,
            totalParts,
            status: UploadSessionStatus.INITIATED,
            presignedExpiresAt,
          },
        });

        await tx.workspaceStorageQuota.update({
          where: { workspaceId: ctx.workspaceId },
          data: {
            reservedBytes: { increment: requestedBig },
            activeUploadCount: { increment: 1 },
          },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'MEDIA_UPLOAD_INITIATED',
            resourceType: 'MEDIA_ASSET',
            resourceId: asset.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: { byteSize: input.byteSize, isMultipart },
          },
          tx,
        );

        return { reused: false as const, session, asset };
      },
    );

    if (created.session.isMultipart) {
      let s3UploadId = created.session.s3UploadId;
      if (!s3UploadId) {
        const mp = await this.storage.initiateMultipartUpload({
          bucket: created.asset.storageBucket,
          key: created.asset.storageKey,
        });
        s3UploadId = mp.uploadId;
        await this.tenantContext.runForBackgroundJob(
          { workspaceId, jobId: created.session.id, workerName: 'media-multipart-init' },
          (tx) =>
            tx.mediaUploadSession.update({
              where: { id: created.session.id },
              data: { s3UploadId },
            }),
        );
      }

      const partCount = created.session.totalParts ?? 1;
      const partUrls: Array<{ partNumber: number; url: string }> = [];
      for (let partNumber = 1; partNumber <= partCount; partNumber += 1) {
        const url = await this.storage.createPresignedPartUrl({
          bucket: created.asset.storageBucket,
          key: created.asset.storageKey,
          uploadId: s3UploadId,
          partNumber,
          expiresInSeconds: this.config.uploadSessionTtlSeconds,
        });
        partUrls.push({ partNumber, url });
      }

      return {
        sessionId: created.session.id,
        assetId: created.asset.id,
        isMultipart: true,
        s3UploadId,
        partSizeBytes: created.session.partSizeBytes,
        totalParts: partCount,
        partUrls,
        expiresAt: created.session.presignedExpiresAt,
      };
    }

    const uploadUrl = await this.storage.createPresignedPutUrl({
      bucket: created.asset.storageBucket,
      key: created.asset.storageKey,
      contentLength: Number(created.asset.byteSize),
      expiresInSeconds: this.config.uploadSessionTtlSeconds,
    });

    return {
      sessionId: created.session.id,
      assetId: created.asset.id,
      isMultipart: false,
      uploadUrl,
      expiresAt: created.session.presignedExpiresAt,
    };
  }

  async completeUploadSession(
    actorUserId: string,
    workspaceId: string,
    sessionId: string,
    input: { parts?: CompletedMultipartPart[] },
    meta: RequestMeta,
  ) {
    const preCheck = await this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      UPLOAD_WS_ROLES,
      async (tx, ctx) => {
        const session = await tx.mediaUploadSession.findFirst({
          where: { id: sessionId, workspaceId: ctx.workspaceId },
          include: { mediaAsset: true },
        });

        if (!session) {
          throw new NotFoundException({
            errorCode: 'UPLOAD_SESSION_NOT_FOUND',
            message: 'Upload session not found in this workspace.',
          });
        }

        if (
          session.initiatedByUserId &&
          session.initiatedByUserId !== actorUserId &&
          !MANAGE_WS_ROLES.includes(ctx.role)
        ) {
          throw new ForbiddenException({
            errorCode: 'UPLOAD_SESSION_OWNERSHIP_MISMATCH',
            message: 'Only the initiating user or workspace admin may complete this upload session.',
          });
        }

        // Idempotent duplicate completion: never double-count quota or re-process completed sessions
        if (
          session.status === UploadSessionStatus.READY ||
          session.status === UploadSessionStatus.PROCESSING ||
          session.status === UploadSessionStatus.REJECTED
        ) {
          return { alreadyCompleted: true as const, session, asset: session.mediaAsset, ctx };
        }

        if (session.status !== UploadSessionStatus.INITIATED) {
          throw new BadRequestException({
            errorCode: 'UPLOAD_SESSION_NOT_COMPLETABLE',
            message: `Cannot complete upload session in status ${session.status}.`,
          });
        }

        if (session.presignedExpiresAt.getTime() <= Date.now()) {
          await tx.mediaUploadSession.update({
            where: { id: session.id },
            data: { status: UploadSessionStatus.EXPIRED },
          });
          throw new BadRequestException({
            errorCode: 'UPLOAD_SESSION_EXPIRED',
            message: 'Upload session has expired.',
          });
        }

        return { alreadyCompleted: false as const, session, asset: session.mediaAsset, ctx };
      },
    );

    if (preCheck.alreadyCompleted) {
      return {
        sessionId: preCheck.session.id,
        assetId: preCheck.asset.id,
        status: preCheck.asset.status,
        alreadyCompleted: true,
      };
    }

    if (preCheck.session.isMultipart) {
      if (!preCheck.session.s3UploadId || !input.parts || input.parts.length === 0) {
        throw new BadRequestException({
          errorCode: 'MULTIPART_PARTS_REQUIRED',
          message: 'Completed multipart part numbers and ETags are required.',
        });
      }
      await this.storage.completeMultipartUpload({
        bucket: preCheck.asset.storageBucket,
        key: preCheck.asset.storageKey,
        uploadId: preCheck.session.s3UploadId,
        parts: input.parts,
      });
    }

    const head = await this.storage.headObject(
      preCheck.asset.storageBucket,
      preCheck.asset.storageKey,
    );
    if (!head.exists) {
      throw new UnprocessableEntityException({
        errorCode: 'OBJECT_NOT_FOUND_IN_STORAGE',
        message: 'Uploaded object was not found in private object storage.',
      });
    }

    if (head.contentLength !== preCheck.session.expectedByteSize) {
      throw new UnprocessableEntityException({
        errorCode: 'OBJECT_SIZE_MISMATCH',
        message: 'Stored object size does not match declared upload size.',
      });
    }

    const queued = await this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      UPLOAD_WS_ROLES,
      async (tx, ctx) => {
        // Guard against concurrent duplicate complete requests racing past preCheck
        const lockedSession = await tx.$queryRaw<Array<{ status: UploadSessionStatus }>>`
          SELECT status FROM media_upload_sessions
          WHERE id = ${preCheck.session.id}::uuid AND workspace_id = ${ctx.workspaceId}::uuid
          FOR UPDATE
        `;
        if (!lockedSession[0] || lockedSession[0].status !== UploadSessionStatus.INITIATED) {
          const freshAsset = await tx.mediaAsset.findUnique({
            where: { id: preCheck.asset.id },
            select: { status: true },
          });
          return {
            alreadyCompleted: true as const,
            assetStatus: freshAsset?.status ?? MediaAssetStatus.PROCESSING,
            jobId: null as string | null,
          };
        }

        await tx.mediaUploadSession.update({
          where: { id: preCheck.session.id },
          data: {
            status: UploadSessionStatus.PROCESSING,
            observedEtag: head.etag,
          },
        });

        await tx.mediaAsset.update({
          where: { id: preCheck.asset.id },
          data: {
            status: MediaAssetStatus.PROCESSING,
            storageVersionId: head.versionId,
          },
        });

        if (preCheck.session.targetProjectId) {
          await tx.projectSource.upsert({
            where: {
              projectId_mediaAssetId: {
                projectId: preCheck.session.targetProjectId,
                mediaAssetId: preCheck.asset.id,
              },
            },
            create: {
              workspaceId: ctx.workspaceId,
              projectId: preCheck.session.targetProjectId,
              mediaAssetId: preCheck.asset.id,
              label: preCheck.asset.originalFilename,
            },
            update: {},
          });
        }

        const verifyJob = await tx.mediaVerificationJob.upsert({
          where: { mediaAssetId: preCheck.asset.id },
          create: {
            workspaceId: ctx.workspaceId,
            mediaAssetId: preCheck.asset.id,
            uploadSessionId: preCheck.session.id,
            status: MediaVerificationJobStatus.QUEUED,
            maxAttempts: this.config.workerMaxAttempts,
          },
          update: {},
        });

        await this.outbox.enqueue(tx, {
          workspaceId: ctx.workspaceId,
          aggregateId: preCheck.asset.id,
          aggregateType: 'MEDIA_ASSET',
          eventType: 'media.uploaded.verify_requested',
          payload: {
            workspaceId: ctx.workspaceId,
            assetId: preCheck.asset.id,
            sessionId: preCheck.session.id,
            verificationJobId: verifyJob.id,
          },
        });

        return {
          alreadyCompleted: false as const,
          assetStatus: MediaAssetStatus.PROCESSING,
          jobId: verifyJob.id,
        };
      },
    );

    if (queued.alreadyCompleted || !queued.jobId) {
      return {
        sessionId: preCheck.session.id,
        assetId: preCheck.asset.id,
        status: queued.assetStatus,
        alreadyCompleted: true,
      };
    }

    const verifyResult = await this.verifier.dispatchVerification({
      workspaceId,
      assetId: preCheck.asset.id,
      sessionId: preCheck.session.id,
      jobId: queued.jobId,
      requestId: meta.requestId,
    });

    return {
      sessionId: preCheck.session.id,
      assetId: preCheck.asset.id,
      verificationJobId: queued.jobId,
      status: verifyResult.status,
      ...(verifyResult.dispatchedAsync ? { dispatchedAsync: true } : {}),
      ...(verifyResult.rejectionReason ? { rejectionReason: verifyResult.rejectionReason } : {}),
    };
  }

  async abortUploadSession(
    actorUserId: string,
    workspaceId: string,
    sessionId: string,
    meta: RequestMeta,
  ) {
    const info = await this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      UPLOAD_WS_ROLES,
      async (tx, ctx) => {
        await this.ensureAndLockQuota(tx, ctx.workspaceId);

        const session = await tx.mediaUploadSession.findFirst({
          where: { id: sessionId, workspaceId: ctx.workspaceId },
          include: { mediaAsset: true },
        });
        if (!session) {
          throw new NotFoundException({
            errorCode: 'UPLOAD_SESSION_NOT_FOUND',
            message: 'Upload session not found.',
          });
        }
        if (session.status !== UploadSessionStatus.INITIATED) {
          return { alreadyClosed: true as const, session, asset: session.mediaAsset };
        }

        await tx.mediaUploadSession.update({
          where: { id: session.id },
          data: { status: UploadSessionStatus.ABORTED },
        });

        await tx.mediaAsset.update({
          where: { id: session.mediaAssetId },
          data: { status: MediaAssetStatus.PURGED, deletedAt: new Date(), purgedAt: new Date() },
        });

        await tx.workspaceStorageQuota.update({
          where: { workspaceId: ctx.workspaceId },
          data: {
            reservedBytes: { decrement: session.expectedByteSize },
            activeUploadCount: { decrement: 1 },
          },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'MEDIA_UPLOAD_ABORTED',
            resourceType: 'MEDIA_ASSET',
            resourceId: session.mediaAssetId,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
          },
          tx,
        );

        return { alreadyClosed: false as const, session, asset: session.mediaAsset };
      },
    );

    if (!info.alreadyClosed) {
      if (info.session.isMultipart && info.session.s3UploadId) {
        await this.storage
          .abortMultipartUpload({
            bucket: info.asset.storageBucket,
            key: info.asset.storageKey,
            uploadId: info.session.s3UploadId,
          })
          .catch(() => undefined);
      }
      await this.storage
        .deleteObject(info.asset.storageBucket, info.asset.storageKey)
        .catch(() => undefined);
    }

    return { aborted: true, sessionId };
  }

  async listAssets(
    actorUserId: string,
    workspaceId: string,
    query: {
      page: number;
      limit: number;
      status?: MediaAssetStatus;
      format?: string;
      projectId?: string;
      search?: string;
    },
  ) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WS_ROLES,
      async (tx, ctx) => {
        const where: Prisma.MediaAssetWhereInput = {
          workspaceId: ctx.workspaceId,
          status: query.status ?? { notIn: [MediaAssetStatus.DELETED, MediaAssetStatus.PURGED] },
          ...(query.format ? { containerFormat: query.format.toLowerCase() } : {}),
          ...(query.projectId
            ? { projectSources: { some: { projectId: query.projectId, workspaceId: ctx.workspaceId } } }
            : {}),
          ...(query.search
            ? { originalFilename: { contains: query.search, mode: 'insensitive' } }
            : {}),
        };

        const skip = (query.page - 1) * query.limit;
        const [total, items] = await Promise.all([
          tx.mediaAsset.count({ where }),
          tx.mediaAsset.findMany({
            where,
            skip,
            take: query.limit,
            orderBy: { createdAt: 'desc' },
            select: {
              id: true,
              workspaceId: true,
              originalFilename: true,
              detectedMimeType: true,
              containerFormat: true,
              codecName: true,
              byteSize: true,
              durationMs: true,
              sampleRateHz: true,
              channels: true,
              bitRateBps: true,
              bitDepth: true,
              verifiedSha256Hex: true,
              status: true,
              rejectionReason: true,
              verifiedAt: true,
              deletedAt: true,
              retentionExpiresAt: true,
              purgedAt: true,
              createdAt: true,
            },
          }),
        ]);

        return {
          workspaceId: ctx.workspaceId,
          pagination: {
            page: query.page,
            limit: query.limit,
            total,
            totalPages: Math.max(1, Math.ceil(total / query.limit)),
          },
          assets: items.map((a) => ({ ...a, byteSize: a.byteSize.toString() })),
        };
      },
    );
  }

  async getAsset(actorUserId: string, workspaceId: string, assetId: string) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WS_ROLES,
      async (tx, ctx) => {
        const asset = await tx.mediaAsset.findFirst({
          where: { id: assetId, workspaceId: ctx.workspaceId },
          select: {
            id: true,
            workspaceId: true,
            uploadedByUserId: true,
            originalFilename: true,
            detectedMimeType: true,
            containerFormat: true,
            codecName: true,
            byteSize: true,
            durationMs: true,
            sampleRateHz: true,
            channels: true,
            bitRateBps: true,
            bitDepth: true,
            verifiedSha256Hex: true,
            status: true,
            rejectionReason: true,
            audioMetadataJson: true,
            verifiedAt: true,
            deletedAt: true,
            retentionExpiresAt: true,
            purgedAt: true,
            deleteAttempts: true,
            lastDeleteError: true,
            createdAt: true,
          },
        });
        if (!asset) {
          throw new NotFoundException({
            errorCode: 'MEDIA_ASSET_NOT_FOUND',
            message: 'Media asset not found.',
          });
        }
        return { asset: { ...asset, byteSize: asset.byteSize.toString() } };
      },
    );
  }

  /**
   * Presigned URL Security:
   * - Validates active Workspace membership (blocks SUSPENDED workspace & revoked membership).
   * - Validates Project permission when asset is linked to projects (or projectId is requested).
   * - Explicitly rejects DELETED, DELETING, PURGED, REJECTED, FAILED, UPLOADING, PROCESSING assets.
   * - Applies stricter TTL and Content-Type checks for preview vs download, plus private/no-store cache control.
   * - NEVER logs the presigned URL or AWS signature.
   */
  async getPresignedDownloadUrl(
    actorUserId: string,
    workspaceId: string,
    assetId: string,
    mode: 'download' | 'preview',
    meta: RequestMeta,
    projectId?: string,
  ) {
    const asset = await this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      ALL_WS_ROLES,
      async (tx, ctx) => {
        const found = await tx.mediaAsset.findFirst({
          where: { id: assetId, workspaceId: ctx.workspaceId },
          select: {
            id: true,
            storageBucket: true,
            storageKey: true,
            originalFilename: true,
            detectedMimeType: true,
            status: true,
            projectSources: { select: { projectId: true } },
          },
        });

        if (!found) {
          throw new NotFoundException({
            errorCode: 'MEDIA_ASSET_NOT_FOUND',
            message: 'Media asset not found.',
          });
        }

        if (found.status !== MediaAssetStatus.READY && found.status !== MediaAssetStatus.VERIFIED) {
          throw new BadRequestException({
            errorCode: 'MEDIA_ASSET_NOT_READY',
            message: `Media asset in status ${found.status} cannot be accessed via presigned URL.`,
          });
        }

        // Enforce project-level authorization when asset is attached to project(s)
        const linkedProjectIds = found.projectSources.map((s) => s.projectId);
        if (projectId) {
          if (!linkedProjectIds.includes(projectId)) {
            throw new ForbiddenException({
              errorCode: 'ASSET_NOT_IN_PROJECT',
              message: 'Media asset is not attached to the specified project.',
            });
          }
          if (!MANAGE_WS_ROLES.includes(ctx.role)) {
            const pm = await tx.projectMember.findUnique({
              where: { projectId_userId: { projectId, userId: actorUserId } },
              select: { id: true },
            });
            if (!pm) {
              throw new ForbiddenException({
                errorCode: 'PROJECT_ACCESS_DENIED',
                message: 'You do not have permission to access media in this project.',
              });
            }
          }
        } else if (
          linkedProjectIds.length > 0 &&
          !UPLOAD_WS_ROLES.includes(ctx.role)
        ) {
          const pm = await tx.projectMember.findFirst({
            where: {
              workspaceId: ctx.workspaceId,
              userId: actorUserId,
              projectId: { in: linkedProjectIds },
            },
            select: { id: true },
          });
          if (!pm) {
            throw new ForbiddenException({
              errorCode: 'PROJECT_ACCESS_DENIED',
              message: 'You do not have project membership to access this project-scoped asset.',
            });
          }
        }

        if (mode === 'preview') {
          if (!found.detectedMimeType || !PREVIEWABLE_AUDIO_MIMES.has(found.detectedMimeType)) {
            throw new BadRequestException({
              errorCode: 'MEDIA_PREVIEW_UNSUPPORTED_MIME',
              message: 'Verified audio MIME type is not eligible for inline preview.',
            });
          }
        }

        const ttlSeconds =
          mode === 'preview' ? this.config.previewUrlTtlSeconds : this.config.downloadUrlTtlSeconds;

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action:
              mode === 'preview'
                ? 'MEDIA_ASSET_PREVIEW_URL_ISSUED'
                : 'MEDIA_ASSET_DOWNLOAD_URL_ISSUED',
            resourceType: 'MEDIA_ASSET',
            resourceId: found.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: { mode, expiresInSeconds: ttlSeconds, projectId: projectId ?? null },
          },
          tx,
        );

        return { ...found, ttlSeconds };
      },
    );

    const safeName = sanitizeFilename(asset.originalFilename);
    const encodedName = encodeURIComponent(safeName);
    const disposition =
      mode === 'preview'
        ? `inline; filename="${safeName}"`
        : `attachment; filename="${safeName}"; filename*=UTF-8''${encodedName}`;

    const url = await this.storage.createPresignedGetUrl({
      bucket: asset.storageBucket,
      key: asset.storageKey,
      contentDisposition: disposition,
      responseContentType: asset.detectedMimeType ?? 'application/octet-stream',
      responseCacheControl: 'private, no-store, max-age=0',
      expiresInSeconds: asset.ttlSeconds,
    });

    return {
      assetId: asset.id,
      mode,
      url,
      contentType: asset.detectedMimeType ?? 'application/octet-stream',
      cacheControl: 'private, no-store, max-age=0',
      expiresInSeconds: asset.ttlSeconds,
    };
  }

  /**
   * Soft Delete (Quota-Consistent):
   * Moves byteSize from active `used_bytes` -> `retained_bytes`.
   * Physical storage quota is NOT released while the object still exists in S3!
   */
  async softDeleteAsset(
    actorUserId: string,
    workspaceId: string,
    assetId: string,
    meta: RequestMeta,
  ) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      UPLOAD_WS_ROLES,
      async (tx, ctx) => {
        // Deterministic lock order: quota -> asset (prevents deadlock with concurrent restore)
        await this.ensureAndLockQuota(tx, ctx.workspaceId);
        const asset = await this.lockAsset(tx, ctx.workspaceId, assetId);
        if (!asset) {
          throw new NotFoundException({
            errorCode: 'MEDIA_ASSET_NOT_FOUND',
            message: 'Media asset not found.',
          });
        }

        if (asset.uploaded_by_user_id !== actorUserId && !MANAGE_WS_ROLES.includes(ctx.role)) {
          throw new ForbiddenException({
            errorCode: 'INSUFFICIENT_MEDIA_PERMISSION',
            message: 'Only the uploader or a workspace OWNER/ADMIN can delete this asset.',
          });
        }

        const inUse = await tx.transcriptionInput.findFirst({
          where: { mediaAssetId: asset.id, workspaceId: ctx.workspaceId },
          select: { id: true },
        });
        if (inUse) {
          throw new ConflictException({
            errorCode: 'MEDIA_ASSET_IN_USE',
            message: 'Cannot delete media asset referenced by an existing transcription job.',
          });
        }

        if (asset.status === MediaAssetStatus.DELETED || asset.status === MediaAssetStatus.PURGED) {
          return {
            deleted: true,
            assetId: asset.id,
            status: asset.status,
            retentionExpiresAt: asset.retention_expires_at,
          };
        }

        if (asset.status === MediaAssetStatus.DELETING) {
          throw new ConflictException({
            errorCode: 'MEDIA_ASSET_DELETING',
            message: 'Media asset is already being permanently deleted.',
          });
        }

        const now = new Date();
        const retentionExpiresAt = new Date(
          now.getTime() + this.config.softDeleteRetentionDays * 24 * 3600 * 1000,
        );

        await tx.mediaAsset.update({
          where: { id: asset.id },
          data: {
            status: MediaAssetStatus.DELETED,
            deletedAt: now,
            retentionExpiresAt,
          },
        });

        // Move bytes from active usedBytes -> retainedBytes (physical storage still occupied!)
        if (asset.status === MediaAssetStatus.READY || asset.status === MediaAssetStatus.VERIFIED) {
          await tx.workspaceStorageQuota.update({
            where: { workspaceId: ctx.workspaceId },
            data: {
              usedBytes: { decrement: asset.byte_size },
              assetCount: { decrement: 1 },
              retainedBytes: { increment: asset.byte_size },
              retainedAssetCount: { increment: 1 },
            },
          });
        }

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'MEDIA_ASSET_SOFT_DELETED',
            resourceType: 'MEDIA_ASSET',
            resourceId: asset.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: {
              retentionExpiresAt: retentionExpiresAt.toISOString(),
              retainedBytesMoved: asset.byte_size.toString(),
            },
          },
          tx,
        );

        return { deleted: true, assetId: asset.id, status: MediaAssetStatus.DELETED, retentionExpiresAt };
      },
    );
  }

  /**
   * Restore Soft-Deleted Asset (Quota-Consistent, No Double-Counting):
   * Verifies object still exists in S3 and retention has not expired,
   * then atomically moves bytes from `retained_bytes` -> `used_bytes`.
   */
  async restoreAsset(
    actorUserId: string,
    workspaceId: string,
    assetId: string,
    meta: RequestMeta,
  ) {
    // Pre-check S3 object presence before mutating state
    const snapshot = await this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      UPLOAD_WS_ROLES,
      async (tx, ctx) => {
        const asset = await tx.mediaAsset.findFirst({
          where: { id: assetId, workspaceId: ctx.workspaceId },
          select: { id: true, storageBucket: true, storageKey: true, status: true, purgedAt: true },
        });
        if (!asset) {
          throw new NotFoundException({
            errorCode: 'MEDIA_ASSET_NOT_FOUND',
            message: 'Media asset not found.',
          });
        }
        return asset;
      },
    );

    if (snapshot.status === MediaAssetStatus.PURGED || snapshot.purgedAt) {
      throw new ConflictException({
        errorCode: 'MEDIA_ASSET_ALREADY_PURGED',
        message: 'Permanently purged media asset cannot be restored.',
      });
    }

    let head = await this.storage.headObject(snapshot.storageBucket, snapshot.storageKey);
    if (!head.exists) {
      // Check if object is hidden behind a Delete Marker while a valid non-current version exists
      const exactVersions = (
        await this.storage.listObjectVersions(snapshot.storageBucket, snapshot.storageKey)
      ).filter((v) => v.key === snapshot.storageKey);
      const latestDeleteMarker = exactVersions.find((v) => v.isLatest && v.isDeleteMarker);
      const hasValidObjectVersion = exactVersions.some((v) => !v.isDeleteMarker);

      if (latestDeleteMarker && hasValidObjectVersion) {
        await this.storage.deleteObjectVersion(
          snapshot.storageBucket,
          snapshot.storageKey,
          latestDeleteMarker.versionId,
        );
        head = await this.storage.headObject(snapshot.storageBucket, snapshot.storageKey);
      }
    }

    if (!head.exists) {
      throw new UnprocessableEntityException({
        errorCode: 'OBJECT_NOT_FOUND_IN_STORAGE',
        message: 'Cannot restore asset because underlying object is missing in storage.',
      });
    }

    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      UPLOAD_WS_ROLES,
      async (tx, ctx) => {
        // Deterministic lock order: quota -> asset
        await this.ensureAndLockQuota(tx, ctx.workspaceId);
        const asset = await this.lockAsset(tx, ctx.workspaceId, assetId);
        if (!asset) {
          throw new NotFoundException({
            errorCode: 'MEDIA_ASSET_NOT_FOUND',
            message: 'Media asset not found.',
          });
        }

        if (asset.status === MediaAssetStatus.READY || asset.status === MediaAssetStatus.VERIFIED) {
          return { restored: true, assetId: asset.id, status: asset.status, alreadyActive: true };
        }

        if (asset.status !== MediaAssetStatus.DELETED || asset.purged_at) {
          throw new ConflictException({
            errorCode: 'MEDIA_ASSET_NOT_RESTORABLE',
            message: `Asset in status ${asset.status} cannot be restored.`,
          });
        }

        if (asset.retention_expires_at && asset.retention_expires_at.getTime() <= Date.now()) {
          throw new ConflictException({
            errorCode: 'RETENTION_WINDOW_EXPIRED',
            message: 'Soft-delete retention window has expired; asset can no longer be restored.',
          });
        }

        await tx.mediaAsset.update({
          where: { id: asset.id },
          data: {
            status: MediaAssetStatus.READY,
            deletedAt: null,
            retentionExpiresAt: null,
          },
        });

        await tx.workspaceStorageQuota.update({
          where: { workspaceId: ctx.workspaceId },
          data: {
            retainedBytes: { decrement: asset.byte_size },
            retainedAssetCount: { decrement: 1 },
            usedBytes: { increment: asset.byte_size },
            assetCount: { increment: 1 },
          },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'MEDIA_ASSET_RESTORED',
            resourceType: 'MEDIA_ASSET',
            resourceId: asset.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
          },
          tx,
        );

        return { restored: true, assetId: asset.id, status: MediaAssetStatus.READY };
      },
    );
  }

  /**
   * Version-Aware Permanent Physical Delete (Retry-Safe):
   * 1. Locks quota -> asset FOR UPDATE; allows DELETED, FAILED (DEAD_LETTER), REJECTED, or DELETING (retry).
   * 2. Marks asset DELETING (blocks presigned URLs & dead-letter retries) and increments delete_attempts.
   * 3. Lists ALL object versions & delete markers for the EXACT object key (strictly filtering v.key === key
   *    so versions of any other key are NEVER touched) and deletes each by VersionId.
   * 4. Re-verifies via BOTH ListObjectVersions (0 remaining versions/markers) AND HeadObject (!exists).
   *    NEVER treats HeadObject 404 alone as proof of physical deletion on versioned buckets.
   * 5. On any failure or residual versions: preserves DELETING state + retained_bytes for safe retry.
   * 6. Only after verified absence: transitions -> PURGED and decrements retained_bytes strictly once.
   */
  async permanentlyDeleteAsset(
    actorUserId: string,
    workspaceId: string,
    assetId: string,
    meta: RequestMeta,
  ) {
    const PURGEABLE_STATUSES: readonly MediaAssetStatus[] = [
      MediaAssetStatus.DELETED,
      MediaAssetStatus.FAILED,
      MediaAssetStatus.REJECTED,
      MediaAssetStatus.DELETING,
    ];

    const target = await this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      MANAGE_WS_ROLES,
      async (tx, ctx) => {
        await this.ensureAndLockQuota(tx, ctx.workspaceId);
        const asset = await this.lockAsset(tx, ctx.workspaceId, assetId);
        if (!asset) {
          throw new NotFoundException({
            errorCode: 'MEDIA_ASSET_NOT_FOUND',
            message: 'Media asset not found.',
          });
        }

        if (asset.status === MediaAssetStatus.PURGED && asset.purged_at) {
          return { alreadyPurged: true as const, asset };
        }

        if (!PURGEABLE_STATUSES.includes(asset.status)) {
          throw new ConflictException({
            errorCode: 'MUST_SOFT_DELETE_FIRST',
            message: `Asset in status ${asset.status} must be soft-deleted (or FAILED/REJECTED) before permanent purge.`,
          });
        }

        const inUse = await tx.transcriptionInput.findFirst({
          where: { mediaAssetId: asset.id, workspaceId: ctx.workspaceId },
          select: { id: true },
        });
        if (inUse) {
          throw new ConflictException({
            errorCode: 'MEDIA_ASSET_IN_USE',
            message: 'Cannot purge media asset referenced by an existing transcription job.',
          });
        }

        await tx.mediaAsset.update({
          where: { id: asset.id },
          data: {
            status: MediaAssetStatus.DELETING,
            deleteAttempts: { increment: 1 },
          },
        });

        return { alreadyPurged: false as const, asset };
      },
    );

    if (target.alreadyPurged) {
      return { purged: true, assetId: target.asset.id, alreadyPurged: true };
    }

    let deletedVersionsCount = 0;
    try {
      const bucket = target.asset.storage_bucket;
      const exactKey = target.asset.storage_key;

      // Step 3: List all versions & delete markers and strictly filter to exactKey
      const listed = await this.storage.listObjectVersions(bucket, exactKey);
      const exactKeyVersions = listed.filter((v) => v.key === exactKey);

      if (exactKeyVersions.length > 0) {
        for (const v of exactKeyVersions) {
          await this.storage.deleteObjectVersion(bucket, exactKey, v.versionId);
          deletedVersionsCount += 1;
        }
      } else {
        // Fallback for unversioned buckets / already-empty key
        await this.storage.deleteObject(bucket, exactKey);
      }

      // Step 4: Verify via BOTH ListObjectVersions (0 remaining for exactKey) AND HeadObject (!exists)
      const remaining = (await this.storage.listObjectVersions(bucket, exactKey)).filter(
        (v) => v.key === exactKey,
      );
      if (remaining.length > 0) {
        throw new Error(`RESIDUAL_OBJECT_VERSIONS_REMAINING:${remaining.length}`);
      }

      const verifyHead = await this.storage.headObject(bucket, exactKey);
      if (verifyHead.exists) {
        throw new Error('OBJECT_STILL_PRESENT_AFTER_DELETE');
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'S3_OBJECT_DELETE_FAILED';
      await this.tenantContext.runAsWorkspaceMember(
        actorUserId,
        workspaceId,
        MANAGE_WS_ROLES,
        async (tx, ctx) => {
          await tx.mediaAsset.update({
            where: { id: target.asset.id },
            data: {
              status: MediaAssetStatus.DELETING,
              lastDeleteError: reason.slice(0, 500),
            },
          });
          await this.auditLog.record(
            {
              workspaceId: ctx.workspaceId,
              actorUserId,
              actorRole: ctx.role,
              action: 'MEDIA_ASSET_PURGE_FAILED_RETRYABLE',
              resourceType: 'MEDIA_ASSET',
              resourceId: target.asset.id,
              requestId: meta.requestId,
              ipAddress: meta.ip,
              userAgent: meta.userAgent,
              metadata: { reason: reason.slice(0, 200), deletedVersionsCount },
            },
            tx,
          );
        },
      );
      throw new ServiceUnavailableException({
        errorCode: 'OBJECT_DELETE_FAILED_RETRYABLE',
        message: 'Physical object version purge failed; retained quota preserved for retry.',
      });
    }

    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      MANAGE_WS_ROLES,
      async (tx, ctx) => {
        await this.ensureAndLockQuota(tx, ctx.workspaceId);
        const fresh = await this.lockAsset(tx, ctx.workspaceId, assetId);
        if (!fresh || fresh.status === MediaAssetStatus.PURGED || fresh.purged_at) {
          return { purged: true, assetId, alreadyPurged: true };
        }

        const now = new Date();
        await tx.mediaAsset.update({
          where: { id: fresh.id },
          data: {
            status: MediaAssetStatus.PURGED,
            purgedAt: now,
            lastDeleteError: null,
          },
        });

        await tx.workspaceStorageQuota.update({
          where: { workspaceId: ctx.workspaceId },
          data: {
            retainedBytes: { decrement: fresh.byte_size },
            retainedAssetCount: { decrement: 1 },
          },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'MEDIA_ASSET_PURGED',
            resourceType: 'MEDIA_ASSET',
            resourceId: fresh.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
            metadata: {
              releasedRetainedBytes: fresh.byte_size.toString(),
              deletedVersionsCount,
            },
          },
          tx,
        );

        return { purged: true, assetId: fresh.id, purgedAt: now, deletedVersionsCount };
      },
    );
  }

  /**
   * Dead-Letter Manual Retry (Concurrency-Safe with Permanent Delete):
   * Locks quota -> asset FOR UPDATE, verifies asset is FAILED (blocks if DELETING/PURGED),
   * atomically moves retained_bytes -> reserved_bytes, resets verification job, and re-dispatches.
   */
  async retryDeadLetterAsset(
    actorUserId: string,
    workspaceId: string,
    assetId: string,
    meta: RequestMeta,
  ) {
    const queued = await this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      MANAGE_WS_ROLES,
      async (tx, ctx) => {
        await this.ensureAndLockQuota(tx, ctx.workspaceId);
        const asset = await this.lockAsset(tx, ctx.workspaceId, assetId);
        if (!asset) {
          throw new NotFoundException({
            errorCode: 'MEDIA_ASSET_NOT_FOUND',
            message: 'Media asset not found.',
          });
        }

        if (asset.status !== MediaAssetStatus.FAILED) {
          throw new ConflictException({
            errorCode: 'ASSET_NOT_RETRYABLE',
            message: `Only FAILED (dead-lettered) assets may be retried; current status is ${asset.status}.`,
          });
        }

        const existingJob = await tx.mediaVerificationJob.findUnique({
          where: { mediaAssetId: asset.id },
        });
        if (!existingJob) {
          throw new NotFoundException({
            errorCode: 'VERIFICATION_JOB_NOT_FOUND',
            message: 'No verification job exists for this asset.',
          });
        }

        const now = new Date();
        await tx.mediaAsset.update({
          where: { id: asset.id },
          data: { status: MediaAssetStatus.PROCESSING, rejectionReason: null },
        });

        await tx.mediaUploadSession.update({
          where: { id: existingJob.uploadSessionId },
          data: { status: UploadSessionStatus.PROCESSING },
        });

        await tx.mediaVerificationJob.update({
          where: { id: existingJob.id },
          data: {
            status: MediaVerificationJobStatus.QUEUED,
            attemptCount: 0,
            nextRunAt: now,
            leaseOwner: null,
            leaseExpiresAt: null,
            lastError: null,
            completedAt: null,
          },
        });

        // Move bytes atomically from retained_bytes -> reserved_bytes (never double-counted!)
        await tx.workspaceStorageQuota.update({
          where: { workspaceId: ctx.workspaceId },
          data: {
            retainedBytes: { decrement: asset.byte_size },
            retainedAssetCount: { decrement: 1 },
            reservedBytes: { increment: asset.byte_size },
            activeUploadCount: { increment: 1 },
          },
        });

        await this.outbox.enqueue(tx, {
          workspaceId: ctx.workspaceId,
          aggregateId: asset.id,
          aggregateType: 'MEDIA_ASSET',
          eventType: 'media.uploaded.verify_requested',
          payload: {
            workspaceId: ctx.workspaceId,
            assetId: asset.id,
            sessionId: existingJob.uploadSessionId,
            verificationJobId: existingJob.id,
            manualRetry: true,
          },
        });

        await this.auditLog.record(
          {
            workspaceId: ctx.workspaceId,
            actorUserId,
            actorRole: ctx.role,
            action: 'MEDIA_DEAD_LETTER_RETRIED',
            resourceType: 'MEDIA_ASSET',
            resourceId: asset.id,
            requestId: meta.requestId,
            ipAddress: meta.ip,
            userAgent: meta.userAgent,
          },
          tx,
        );

        return { jobId: existingJob.id, sessionId: existingJob.uploadSessionId };
      },
    );

    const verifyResult = await this.verifier.dispatchVerification({
      workspaceId,
      assetId,
      sessionId: queued.sessionId,
      jobId: queued.jobId,
      requestId: meta.requestId,
    });

    return {
      assetId,
      verificationJobId: queued.jobId,
      status: verifyResult.status,
      ...(verifyResult.rejectionReason ? { rejectionReason: verifyResult.rejectionReason } : {}),
    };
  }

  /**
   * Protected Reconciliation Enqueue:
   * - Dedicated per-workspace rate limit.
   * - Idempotency key support.
   * - Partial unique index prevents concurrent reconciliation jobs on the same workspace.
   * - Emits OutboxEvent (`media.reconciliation.requested`) atomically — NEVER runs full bucket scan in HTTP request.
   */
  async enqueueWorkspaceReconciliation(
    actorUserId: string,
    workspaceId: string,
    input: { idempotencyKey?: string; batchLimit?: number },
    meta: RequestMeta,
  ) {
    try {
      await this.rateLimiter.consume(`media:reconcile:ws:${workspaceId}`, {
        maxRequests: this.config.reconcileRateLimitMax,
        windowMs: this.config.reconcileRateLimitWindowMs,
      });
    } catch {
      throw new HttpException(
        {
          errorCode: 'RECONCILIATION_RATE_LIMITED',
          message: 'Too many reconciliation requests for this workspace. Please try again later.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const batchLimit = Math.min(
      input.batchLimit ?? this.config.reconcileBatchLimit,
      this.config.reconcileBatchLimit,
    );

    try {
      return await this.tenantContext.runAsWorkspaceMember(
        actorUserId,
        workspaceId,
        MANAGE_WS_ROLES,
        async (tx, ctx) => {
          if (input.idempotencyKey) {
            const existing = await tx.mediaReconciliationJob.findFirst({
              where: { workspaceId: ctx.workspaceId, idempotencyKey: input.idempotencyKey },
            });
            if (existing) {
              return {
                jobId: existing.id,
                workspaceId: existing.workspaceId,
                status: existing.status,
                reused: true,
              };
            }
          }

          const active = await tx.mediaReconciliationJob.findFirst({
            where: {
              workspaceId: ctx.workspaceId,
              status: { in: [MediaReconciliationJobStatus.QUEUED, MediaReconciliationJobStatus.RUNNING] },
            },
            select: { id: true, status: true },
          });
          if (active) {
            throw new ConflictException({
              errorCode: 'RECONCILIATION_ALREADY_IN_PROGRESS',
              message: 'A reconciliation job is already queued or running for this workspace.',
              activeJobId: active.id,
            });
          }

          const job = await tx.mediaReconciliationJob.create({
            data: {
              workspaceId: ctx.workspaceId,
              requestedByUserId: actorUserId,
              idempotencyKey: input.idempotencyKey ?? null,
              status: MediaReconciliationJobStatus.QUEUED,
              batchLimit,
            },
          });

          await this.outbox.enqueue(tx, {
            workspaceId: ctx.workspaceId,
            aggregateId: job.id,
            aggregateType: 'MEDIA_RECONCILIATION_JOB',
            eventType: 'media.reconciliation.requested',
            payload: {
              workspaceId: ctx.workspaceId,
              jobId: job.id,
              batchLimit,
            },
          });

          await this.auditLog.record(
            {
              workspaceId: ctx.workspaceId,
              actorUserId,
              actorRole: ctx.role,
              action: 'MEDIA_RECONCILIATION_ENQUEUED',
              resourceType: 'WORKSPACE',
              resourceId: ctx.workspaceId,
              requestId: meta.requestId,
              ipAddress: meta.ip,
              userAgent: meta.userAgent,
              metadata: { jobId: job.id, batchLimit },
            },
            tx,
          );

          return {
            jobId: job.id,
            workspaceId: ctx.workspaceId,
            status: job.status,
            batchLimit,
            reused: false,
          };
        },
      );
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException({
          errorCode: 'RECONCILIATION_ALREADY_IN_PROGRESS',
          message: 'A reconciliation job is already active for this workspace.',
        });
      }
      throw err;
    }
  }

  async getReconciliationJob(actorUserId: string, workspaceId: string, jobId: string) {
    return this.tenantContext.runAsWorkspaceMember(
      actorUserId,
      workspaceId,
      MANAGE_WS_ROLES,
      async (tx, ctx) => {
        const job = await tx.mediaReconciliationJob.findFirst({
          where: { id: jobId, workspaceId: ctx.workspaceId },
        });
        if (!job) {
          throw new NotFoundException({
            errorCode: 'RECONCILIATION_JOB_NOT_FOUND',
            message: 'Reconciliation job not found.',
          });
        }
        return {
          ...job,
          quotaDriftBytes: job.quotaDriftBytes.toString(),
        };
      },
    );
  }

  /**
   * Background Worker Execution for Reconciliation:
   * - Bounded batch scan (`batchLimit`), execution timeout, resumable `continuationToken`.
   * - Cleans expired upload sessions & releases stuck reservedBytes.
   * - Compares actual S3 bytes against PostgreSQL physical quota (usedBytes + retainedBytes).
   * - Detects missing objects & orphan objects (NEVER auto-deletes orphan objects!).
   */
  async processReconciliationJob(workspaceId: string, jobId: string) {
    const startMs = Date.now();
    const deadlineMs = startMs + this.config.reconcileTimeoutMs;

    const jobState = await this.tenantContext.runForBackgroundJob(
      { workspaceId, jobId, workerName: 'media-reconciler' },
      async (tx) => {
        const job = await tx.mediaReconciliationJob.findFirst({
          where: { id: jobId, workspaceId },
        });
        if (!job) {
          throw new NotFoundException({ errorCode: 'RECONCILIATION_JOB_NOT_FOUND' });
        }
        if (job.status === MediaReconciliationJobStatus.COMPLETED) {
          return { alreadyDone: true as const, job };
        }

        await tx.mediaReconciliationJob.update({
          where: { id: job.id },
          data: { status: MediaReconciliationJobStatus.RUNNING, startedAt: new Date(), lastError: null },
        });

        const quota = await this.ensureAndLockQuota(tx, workspaceId);

        // 1. Expire stale upload sessions and release stuck reserved quota
        const expiredSessions = await tx.mediaUploadSession.findMany({
          where: {
            workspaceId,
            status: UploadSessionStatus.INITIATED,
            presignedExpiresAt: { lte: new Date() },
          },
        });

        let releasedReservedBytes = 0n;
        for (const s of expiredSessions) {
          await tx.mediaUploadSession.update({
            where: { id: s.id },
            data: { status: UploadSessionStatus.EXPIRED },
          });
          await tx.mediaAsset.update({
            where: { id: s.mediaAssetId },
            data: { status: MediaAssetStatus.FAILED, rejectionReason: 'UPLOAD_SESSION_EXPIRED' },
          });
          releasedReservedBytes += s.expectedByteSize;
        }

        if (expiredSessions.length > 0) {
          await tx.workspaceStorageQuota.update({
            where: { workspaceId },
            data: {
              reservedBytes: { decrement: releasedReservedBytes },
              activeUploadCount: { decrement: expiredSessions.length },
            },
          });
        }

        const assets = await tx.mediaAsset.findMany({
          where: { workspaceId },
          select: { id: true, storageKey: true, status: true, byteSize: true },
        });

        return {
          alreadyDone: false as const,
          job,
          quota,
          assets,
          expiredSessionsCleaned: expiredSessions.length,
        };
      },
    );

    if (jobState.alreadyDone) {
      return {
        jobId: jobState.job.id,
        status: jobState.job.status,
        report: jobState.job.reportJson,
      };
    }

    let continuationToken: string | undefined = jobState.job.continuationToken ?? undefined;
    const scannedObjects: Array<{ key: string; size: bigint }> = [];

    try {
      let truncated = false;
      do {
        if (Date.now() > deadlineMs) {
          throw new Error('RECONCILIATION_TIMEOUT_EXCEEDED');
        }
        const page = await this.storage.listObjectPage({
          bucket: this.config.s3BucketMedia,
          prefix: `workspaces/${workspaceId}/`,
          maxKeys: jobState.job.batchLimit,
          continuationToken,
        });
        scannedObjects.push(...page.objects);
        continuationToken = page.nextContinuationToken ?? undefined;
        truncated = page.isTruncated;
        // Bound single invocation to 10 batches max for safety; continuationToken enables resumption
        if (scannedObjects.length >= jobState.job.batchLimit * 10) {
          break;
        }
      } while (truncated && continuationToken);

      const storageMap = new Map(scannedObjects.map((o) => [o.key, o.size]));
      const dbKeySet = new Set(jobState.assets.map((a) => a.storageKey));

      // Inspect real object versions & delete markers across the workspace prefix
      const allVersions = await this.storage.listObjectVersions(
        this.config.s3BucketMedia,
        `workspaces/${workspaceId}/`,
      );
      const versionsByKey = new Map<
        string,
        { totalBytes: bigint; versionCount: number; hasLatestDeleteMarker: boolean }
      >();
      for (const v of allVersions) {
        const entry = versionsByKey.get(v.key) ?? {
          totalBytes: 0n,
          versionCount: 0,
          hasLatestDeleteMarker: false,
        };
        if (v.isDeleteMarker) {
          if (v.isLatest) entry.hasLatestDeleteMarker = true;
        } else {
          entry.totalBytes += v.size;
          entry.versionCount += 1;
        }
        versionsByKey.set(v.key, entry);
      }

      // Detect keys hidden behind a Delete Marker that still have non-current versions occupying S3 storage
      const deleteMarkerResidualVersions: Array<{
        storageKey: string;
        versionCount: number;
        residualBytes: string;
      }> = [];
      for (const [key, info] of versionsByKey.entries()) {
        if (info.hasLatestDeleteMarker && info.versionCount > 0) {
          deleteMarkerResidualVersions.push({
            storageKey: key,
            versionCount: info.versionCount,
            residualBytes: info.totalBytes.toString(),
          });
        }
      }

      const missingObjects = jobState.assets
        .filter(
          (a) =>
            (a.status === MediaAssetStatus.READY ||
              a.status === MediaAssetStatus.VERIFIED ||
              a.status === MediaAssetStatus.DELETED ||
              a.status === MediaAssetStatus.FAILED ||
              a.status === MediaAssetStatus.REJECTED) &&
            !storageMap.has(a.storageKey),
        )
        .map((a) => ({ assetId: a.id, storageKey: a.storageKey, status: a.status }));

      // NEVER auto-delete orphan objects — flag for operator verification!
      const orphanObjects = scannedObjects
        .filter((o) => !dbKeySet.has(o.key))
        .map((o) => ({ storageKey: o.key, byteSize: o.size.toString() }));

      const expectedPhysicalBytes = jobState.quota.used_bytes + jobState.quota.retained_bytes;
      let observedVersionedPhysicalBytes = 0n;
      for (const info of versionsByKey.values()) {
        observedVersionedPhysicalBytes += info.totalBytes;
      }

      const quotaDriftBytes = observedVersionedPhysicalBytes - expectedPhysicalBytes;

      const report = {
        workspaceId,
        scannedObjectsCount: scannedObjects.length,
        expiredSessionsCleaned: jobState.expiredSessionsCleaned,
        missingObjects,
        orphanObjects,
        deleteMarkerResidualVersions,
        expectedPhysicalBytes: expectedPhysicalBytes.toString(),
        observedVersionedPhysicalBytes: observedVersionedPhysicalBytes.toString(),
        quotaDriftBytes: quotaDriftBytes.toString(),
        hasMore: Boolean(continuationToken),
      };

      await this.tenantContext.runForBackgroundJob(
        { workspaceId, jobId, workerName: 'media-reconciler' },
        async (tx) => {
          await tx.mediaReconciliationJob.update({
            where: { id: jobId },
            data: {
              status: MediaReconciliationJobStatus.COMPLETED,
              continuationToken: continuationToken ?? null,
              scannedObjectsCount: scannedObjects.length,
              expiredSessionsCleaned: jobState.expiredSessionsCleaned,
              missingObjectsCount: missingObjects.length,
              orphanObjectsCount: orphanObjects.length,
              quotaDriftBytes,
              reportJson: report as unknown as Prisma.InputJsonValue,
              completedAt: new Date(),
            },
          });

          await tx.outboxEvent.updateMany({
            where: {
              aggregateId: jobId,
              aggregateType: 'MEDIA_RECONCILIATION_JOB',
              status: 'UNPUBLISHED',
            },
            data: { status: 'PUBLISHED', publishedAt: new Date() },
          });
        },
      );

      return { jobId, status: MediaReconciliationJobStatus.COMPLETED, report };
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'RECONCILIATION_FAILED';
      await this.tenantContext.runForBackgroundJob(
        { workspaceId, jobId, workerName: 'media-reconciler' },
        (tx) =>
          tx.mediaReconciliationJob.update({
            where: { id: jobId },
            data: {
              status: MediaReconciliationJobStatus.FAILED,
              continuationToken: continuationToken ?? null,
              scannedObjectsCount: scannedObjects.length,
              lastError: reason.slice(0, 500),
            },
          }),
      );
      throw err;
    }
  }
}
