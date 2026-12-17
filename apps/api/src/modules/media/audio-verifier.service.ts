import { Inject, Injectable } from '@nestjs/common';
import {
  MediaAssetStatus,
  MediaVerificationJobStatus,
  Prisma,
  UploadSessionStatus,
} from '@prisma/client';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { MediaConfig } from '../../common/config/media.config.js';
import { TenantContextService } from '../../infrastructure/database/tenant-context.service.js';
import {
  MEDIA_CONFIG_TOKEN,
  OBJECT_STORAGE_TOKEN,
  type ObjectStoragePort,
} from '../../infrastructure/storage/object-storage.port.js';
import { AuditLogService } from '../audit-governance/audit-log.service.js';
import type {
  AudioVerificationPort,
  VerificationDispatchResult,
} from './audio-verification.port.js';

const execFileAsync = promisify(execFile);

export interface ExtractedAudioMetadata {
  detectedMimeType: string;
  containerFormat: string;
  codecName: string;
  durationMs: number;
  sampleRateHz: number;
  channels: number;
  bitRateBps: number | null;
  bitDepth: number | null;
  streamCount: number;
}

const ALLOWED_CONTAINER_CODECS: ReadonlyArray<{
  formatMatch: RegExp;
  codecMatch: RegExp;
  mimeType: string;
  canonicalFormat: string;
}> = [
  { formatMatch: /\bwav\b/i, codecMatch: /^pcm_/i, mimeType: 'audio/wav', canonicalFormat: 'wav' },
  { formatMatch: /\bmp3\b/i, codecMatch: /^mp3$/i, mimeType: 'audio/mpeg', canonicalFormat: 'mp3' },
  { formatMatch: /\bflac\b/i, codecMatch: /^flac$/i, mimeType: 'audio/flac', canonicalFormat: 'flac' },
  {
    formatMatch: /\b(mov|mp4|m4a|3gp|3g2|mj2)\b/i,
    codecMatch: /^(aac|alac)$/i,
    mimeType: 'audio/mp4',
    canonicalFormat: 'm4a',
  },
  { formatMatch: /\baac\b/i, codecMatch: /^aac$/i, mimeType: 'audio/aac', canonicalFormat: 'aac' },
  {
    formatMatch: /\bogg\b/i,
    codecMatch: /^(vorbis|opus|flac)$/i,
    mimeType: 'audio/ogg',
    canonicalFormat: 'ogg',
  },
];

const DETERMINISTIC_REJECTION_PATTERNS = [
  /^SHA256_MISMATCH$/,
  /^UNRECOGNIZED_AUDIO_SIGNATURE$/,
  /^NO_AUDIO_STREAM$/,
  /^UNSUPPORTED_AUDIO_FORMAT:/,
  /^INVALID_AUDIO_DURATION$/,
  /^DURATION_EXCEEDS_LIMIT:/,
  /^INVALID_AUDIO_CHANNELS_OR_SAMPLERATE:/,
  /^OVERSIZED_OBJECT_IN_STORAGE$/,
];

export function isDeterministicRejection(reason: string): boolean {
  return DETERMINISTIC_REJECTION_PATTERNS.some((rx) => rx.test(reason));
}

export function detectMagicSignature(header: Buffer): string | null {
  if (header.length < 12) return null;
  if (
    header.subarray(0, 4).toString('ascii') === 'RIFF' &&
    header.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return 'wav';
  }
  if (header.subarray(0, 4).toString('ascii') === 'fLaC') return 'flac';
  if (header.subarray(0, 4).toString('ascii') === 'OggS') return 'ogg';
  if (header.subarray(0, 3).toString('ascii') === 'ID3') return 'mp3';
  if (header[0] === 0xff && (header[1]! & 0xe0) === 0xe0) return 'mp3-or-aac';
  if (header.subarray(4, 8).toString('ascii') === 'ftyp') return 'm4a';
  return null;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  sample_rate?: string;
  channels?: number;
  bit_rate?: string;
  bits_per_sample?: number;
  bits_per_raw_sample?: string;
  duration?: string;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: {
    format_name?: string;
    duration?: string;
    bit_rate?: string;
    size?: string;
  };
}

interface ClaimedJobRow {
  id: string;
  workspace_id: string;
  media_asset_id: string;
  upload_session_id: string;
  attempt_count: number;
  max_attempts: number;
}

@Injectable()
export class AudioVerifierService implements AudioVerificationPort {
  constructor(
    private readonly tenantContext: TenantContextService,
    @Inject(OBJECT_STORAGE_TOKEN) private readonly storage: ObjectStoragePort,
    @Inject(MEDIA_CONFIG_TOKEN) private readonly config: MediaConfig,
    private readonly auditLog: AuditLogService,
  ) {}

  async dispatchVerification(params: {
    workspaceId: string;
    assetId: string;
    sessionId: string;
    jobId: string;
    requestId: string;
  }): Promise<VerificationDispatchResult> {
    if (this.config.workerMode === 'external') {
      return {
        status: MediaAssetStatus.PROCESSING,
        dispatchedAsync: true,
        jobId: params.jobId,
      };
    }

    const res = await this.claimAndProcessJob({
      workspaceId: params.workspaceId,
      jobId: params.jobId,
      workerId: `inline-worker-${process.pid}`,
      requestId: params.requestId,
    });

    if (!res) {
      // Another worker already holds the active lease or completed the job
      const asset = await this.tenantContext.runForBackgroundJob(
        { workspaceId: params.workspaceId, jobId: params.assetId, workerName: 'media-verifier' },
        (tx) =>
          tx.mediaAsset.findUnique({
            where: { id: params.assetId },
            select: { status: true, rejectionReason: true },
          }),
      );
      return {
        status: asset?.status ?? MediaAssetStatus.PROCESSING,
        ...(asset?.rejectionReason ? { rejectionReason: asset.rejectionReason } : {}),
        jobId: params.jobId,
      };
    }

    return res;
  }

  /**
   * Lease-protected job claim using FOR UPDATE SKIP LOCKED:
   * - Prevents two workers from processing the same asset concurrently.
   * - Automatically recovers jobs whose previous worker died (lease_expires_at <= NOW()).
   */
  async claimAndProcessJob(params: {
    workspaceId: string;
    jobId?: string;
    workerId: string;
    requestId?: string;
  }): Promise<VerificationDispatchResult | null> {
    const leaseDurationMs = this.config.workerLeaseSeconds * 1000;
    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + leaseDurationMs);

    const claimed = await this.tenantContext.runForBackgroundJob(
      {
        workspaceId: params.workspaceId,
        jobId: params.jobId ?? 'poll',
        workerName: params.workerId,
      },
      async (tx) => {
        const rows = params.jobId
          ? await tx.$queryRaw<ClaimedJobRow[]>`
              SELECT id, workspace_id, media_asset_id, upload_session_id, attempt_count, max_attempts
              FROM media_verification_jobs
              WHERE id = ${params.jobId}::uuid
                AND workspace_id = ${params.workspaceId}::uuid
                AND (
                  (status IN ('QUEUED', 'RETRY_SCHEDULED') AND next_run_at <= NOW())
                  OR (status = 'PROCESSING' AND lease_expires_at <= NOW())
                )
              FOR UPDATE SKIP LOCKED
              LIMIT 1
            `
          : await tx.$queryRaw<ClaimedJobRow[]>`
              SELECT id, workspace_id, media_asset_id, upload_session_id, attempt_count, max_attempts
              FROM media_verification_jobs
              WHERE workspace_id = ${params.workspaceId}::uuid
                AND (
                  (status IN ('QUEUED', 'RETRY_SCHEDULED') AND next_run_at <= NOW())
                  OR (status = 'PROCESSING' AND lease_expires_at <= NOW())
                )
              ORDER BY next_run_at ASC
              FOR UPDATE SKIP LOCKED
              LIMIT 1
            `;

        const row = rows[0];
        if (!row) return null;

        const nextAttempt = row.attempt_count + 1;
        await tx.mediaVerificationJob.update({
          where: { id: row.id },
          data: {
            status: MediaVerificationJobStatus.PROCESSING,
            attemptCount: nextAttempt,
            leaseOwner: params.workerId,
            leaseExpiresAt,
            heartbeatAt: now,
          },
        });

        return { ...row, attempt_count: nextAttempt };
      },
    );

    if (!claimed) {
      return null;
    }

    return this.executeClaimedJob(
      claimed,
      params.workerId,
      params.requestId ?? `worker_${claimed.id}`,
    );
  }

  private async renewHeartbeat(workspaceId: string, jobId: string, workerId: string): Promise<void> {
    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + this.config.workerLeaseSeconds * 1000);
    await this.tenantContext
      .runForBackgroundJob(
        { workspaceId, jobId, workerName: workerId },
        (tx) =>
          tx.mediaVerificationJob.updateMany({
            where: { id: jobId, leaseOwner: workerId, status: MediaVerificationJobStatus.PROCESSING },
            data: { heartbeatAt: now, leaseExpiresAt },
          }),
      )
      .catch(() => undefined);
  }

  private async streamDownloadAndHash(
    bucket: string,
    key: string,
    maxBytes: number,
  ): Promise<{ tmpPath: string; actualBytes: bigint; sha256Hex: string; magicFormat: string | null }> {
    const tmpPath = join(tmpdir(), `mis-verify-${randomUUID()}.bin`);
    const hash = createHash('sha256');
    const sourceStream = await this.storage.getObjectStream(bucket, key);
    const outStream = createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 });

    let totalBytes = 0n;
    const headerChunks: Buffer[] = [];
    let headerBytes = 0;

    try {
      await new Promise<void>((resolve, reject) => {
        sourceStream.on('data', (chunk: Buffer | Uint8Array) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += BigInt(buf.byteLength);
          if (totalBytes > BigInt(maxBytes)) {
            sourceStream.destroy(new Error('OVERSIZED_OBJECT_IN_STORAGE'));
            outStream.destroy();
            reject(new Error('OVERSIZED_OBJECT_IN_STORAGE'));
            return;
          }
          if (headerBytes < 16) {
            headerChunks.push(buf.subarray(0, 16 - headerBytes));
            headerBytes += Math.min(buf.byteLength, 16 - headerBytes);
          }
          hash.update(buf);
          if (!outStream.write(buf)) {
            sourceStream.pause();
            outStream.once('drain', () => sourceStream.resume());
          }
        });
        sourceStream.on('error', reject);
        outStream.on('error', reject);
        sourceStream.on('end', () => outStream.end());
        outStream.on('finish', () => resolve());
      });

      const headerBuf = Buffer.concat(headerChunks);
      return {
        tmpPath,
        actualBytes: totalBytes,
        sha256Hex: hash.digest('hex'),
        magicFormat: detectMagicSignature(headerBuf),
      };
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  async runFfprobe(localFilePath: string): Promise<ExtractedAudioMetadata> {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'quiet',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        localFilePath,
      ],
      {
        timeout: this.config.ffprobeTimeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      },
    );

    const parsed = JSON.parse(stdout) as FfprobeOutput;
    const audioStreams = (parsed.streams ?? []).filter((s) => s.codec_type === 'audio');
    if (audioStreams.length === 0) {
      throw new Error('NO_AUDIO_STREAM');
    }

    const primary = audioStreams[0]!;
    const formatName = parsed.format?.format_name ?? '';
    const codecName = primary.codec_name ?? '';

    const matchedRule = ALLOWED_CONTAINER_CODECS.find(
      (r) => r.formatMatch.test(formatName) && r.codecMatch.test(codecName),
    );
    if (!matchedRule) {
      throw new Error(`UNSUPPORTED_AUDIO_FORMAT:${formatName}/${codecName}`);
    }

    const durationSec = Number.parseFloat(primary.duration ?? parsed.format?.duration ?? '0');
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      throw new Error('INVALID_AUDIO_DURATION');
    }

    const durationMs = Math.round(durationSec * 1000);
    if (durationMs > this.config.maxAudioDurationMs) {
      throw new Error(`DURATION_EXCEEDS_LIMIT:${durationMs}`);
    }

    const sampleRateHz = Number.parseInt(primary.sample_rate ?? '0', 10);
    const channels = primary.channels ?? 0;
    if (sampleRateHz <= 0 || channels <= 0 || channels > this.config.maxChannels) {
      throw new Error(`INVALID_AUDIO_CHANNELS_OR_SAMPLERATE:${channels}/${sampleRateHz}`);
    }

    const rawBitRate = Number.parseInt(primary.bit_rate ?? parsed.format?.bit_rate ?? '', 10);
    const rawBitDepth =
      primary.bits_per_sample && primary.bits_per_sample > 0
        ? primary.bits_per_sample
        : Number.parseInt(primary.bits_per_raw_sample ?? '', 10);

    return {
      detectedMimeType: matchedRule.mimeType,
      containerFormat: matchedRule.canonicalFormat,
      codecName,
      durationMs,
      sampleRateHz,
      channels,
      bitRateBps: Number.isFinite(rawBitRate) && rawBitRate > 0 ? rawBitRate : null,
      bitDepth: Number.isFinite(rawBitDepth) && rawBitDepth > 0 ? rawBitDepth : null,
      streamCount: audioStreams.length,
    };
  }

  private async executeClaimedJob(
    job: ClaimedJobRow,
    workerId: string,
    requestId: string,
  ): Promise<VerificationDispatchResult> {
    const workspaceId = job.workspace_id;
    const assetId = job.media_asset_id;
    const sessionId = job.upload_session_id;

    const asset = await this.tenantContext.runForBackgroundJob(
      { workspaceId, jobId: job.id, workerName: workerId },
      (tx) =>
        tx.mediaAsset.findUnique({
          where: { id: assetId },
          select: {
            id: true,
            workspaceId: true,
            storageBucket: true,
            storageKey: true,
            byteSize: true,
            sha256Hex: true,
            status: true,
          },
        }),
    );

    if (!asset) {
      await this.tenantContext.runForBackgroundJob(
        { workspaceId, jobId: job.id, workerName: workerId },
        (tx) =>
          tx.mediaVerificationJob.update({
            where: { id: job.id },
            data: {
              status: MediaVerificationJobStatus.DEAD_LETTER,
              lastError: 'ASSET_NOT_FOUND',
              completedAt: new Date(),
            },
          }),
      );
      return { status: MediaAssetStatus.FAILED, rejectionReason: 'ASSET_NOT_FOUND', jobId: job.id };
    }

    // Idempotency guard: if asset already reached a terminal/ready state, complete job without mutating quota
    if (
      asset.status === MediaAssetStatus.READY ||
      asset.status === MediaAssetStatus.VERIFIED ||
      asset.status === MediaAssetStatus.DELETED ||
      asset.status === MediaAssetStatus.PURGED
    ) {
      await this.tenantContext.runForBackgroundJob(
        { workspaceId, jobId: job.id, workerName: workerId },
        (tx) =>
          tx.mediaVerificationJob.update({
            where: { id: job.id },
            data: { status: MediaVerificationJobStatus.COMPLETED, completedAt: new Date() },
          }),
      );
      return { status: asset.status, jobId: job.id };
    }

    let tmpPath: string | null = null;
    try {
      const downloaded = await this.streamDownloadAndHash(
        asset.storageBucket,
        asset.storageKey,
        this.config.maxFileSizeBytes,
      );
      tmpPath = downloaded.tmpPath;

      await this.renewHeartbeat(workspaceId, job.id, workerId);

      if (downloaded.sha256Hex !== asset.sha256Hex.toLowerCase()) {
        throw new Error('SHA256_MISMATCH');
      }

      if (!downloaded.magicFormat) {
        throw new Error('UNRECOGNIZED_AUDIO_SIGNATURE');
      }

      const meta = await this.runFfprobe(tmpPath);
      const now = new Date();

      await this.tenantContext.runForBackgroundJob(
        { workspaceId, jobId: job.id, workerName: workerId },
        async (tx) => {
          // Deterministic lock order: quota -> asset
          await tx.$queryRaw`
            SELECT workspace_id FROM workspace_storage_quotas
            WHERE workspace_id = ${workspaceId}::uuid
            FOR UPDATE
          `;

          const freshAsset = await tx.mediaAsset.findUnique({
            where: { id: asset.id },
            select: { status: true, byteSize: true },
          });
          if (!freshAsset || freshAsset.status !== MediaAssetStatus.PROCESSING) {
            await tx.mediaVerificationJob.update({
              where: { id: job.id },
              data: { status: MediaVerificationJobStatus.COMPLETED, completedAt: now },
            });
            return;
          }

          await tx.mediaAsset.update({
            where: { id: asset.id },
            data: {
              status: MediaAssetStatus.READY,
              byteSize: downloaded.actualBytes,
              verifiedSha256Hex: downloaded.sha256Hex,
              detectedMimeType: meta.detectedMimeType,
              containerFormat: meta.containerFormat,
              codecName: meta.codecName,
              durationMs: meta.durationMs,
              sampleRateHz: meta.sampleRateHz,
              channels: meta.channels,
              bitRateBps: meta.bitRateBps,
              bitDepth: meta.bitDepth,
              audioMetadataJson: meta as unknown as Prisma.InputJsonValue,
              verifiedAt: now,
              rejectionReason: null,
            },
          });

          await tx.mediaUploadSession.update({
            where: { id: sessionId },
            data: { status: UploadSessionStatus.READY, completedAt: now },
          });

          await tx.mediaVerificationJob.update({
            where: { id: job.id },
            data: {
              status: MediaVerificationJobStatus.COMPLETED,
              lastError: null,
              completedAt: now,
            },
          });

          await tx.outboxEvent.updateMany({
            where: {
              aggregateId: asset.id,
              aggregateType: 'MEDIA_ASSET',
              status: 'UNPUBLISHED',
            },
            data: { status: 'PUBLISHED', publishedAt: now },
          });

          await tx.workspaceStorageQuota.update({
            where: { workspaceId },
            data: {
              reservedBytes: { decrement: freshAsset.byteSize },
              usedBytes: { increment: downloaded.actualBytes },
              assetCount: { increment: 1 },
              activeUploadCount: { decrement: 1 },
            },
          });

          await this.auditLog.record(
            {
              workspaceId,
              actorRole: 'MEDIA_WORKER',
              action: 'MEDIA_ASSET_VERIFIED_READY',
              resourceType: 'MEDIA_ASSET',
              resourceId: asset.id,
              requestId,
              metadata: {
                containerFormat: meta.containerFormat,
                codecName: meta.codecName,
                durationMs: meta.durationMs,
                byteSize: downloaded.actualBytes.toString(),
              },
            },
            tx,
          );
        },
      );

      return { status: MediaAssetStatus.READY, jobId: job.id };
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'AUDIO_VERIFICATION_FAILED';
      const deterministic = isDeterministicRejection(reason);
      const canRetry = !deterministic && job.attempt_count < job.max_attempts;

      if (canRetry) {
        const backoffMs = this.config.workerBaseBackoffMs * Math.pow(2, job.attempt_count - 1);
        const nextRunAt = new Date(Date.now() + backoffMs);

        await this.tenantContext.runForBackgroundJob(
          { workspaceId, jobId: job.id, workerName: workerId },
          async (tx) => {
            await tx.mediaVerificationJob.update({
              where: { id: job.id },
              data: {
                status: MediaVerificationJobStatus.RETRY_SCHEDULED,
                nextRunAt,
                leaseOwner: null,
                leaseExpiresAt: null,
                lastError: reason.slice(0, 500),
              },
            });

            await this.auditLog.record(
              {
                workspaceId,
                actorRole: 'MEDIA_WORKER',
                action: 'MEDIA_VERIFICATION_RETRY_SCHEDULED',
                resourceType: 'MEDIA_ASSET',
                resourceId: asset.id,
                requestId,
                metadata: {
                  attempt: job.attempt_count,
                  maxAttempts: job.max_attempts,
                  nextRunAt: nextRunAt.toISOString(),
                  reason: reason.slice(0, 200),
                },
              },
              tx,
            );
          },
        );

        return { status: MediaAssetStatus.PROCESSING, rejectionReason: reason, jobId: job.id };
      }

      const terminalAssetStatus = deterministic
        ? MediaAssetStatus.REJECTED
        : MediaAssetStatus.FAILED;
      const terminalSessionStatus = deterministic
        ? UploadSessionStatus.REJECTED
        : UploadSessionStatus.FAILED;
      const terminalJobStatus = deterministic
        ? MediaVerificationJobStatus.COMPLETED
        : MediaVerificationJobStatus.DEAD_LETTER;

      await this.tenantContext.runForBackgroundJob(
        { workspaceId, jobId: job.id, workerName: workerId },
        async (tx) => {
          await tx.$queryRaw`
            SELECT workspace_id FROM workspace_storage_quotas
            WHERE workspace_id = ${workspaceId}::uuid
            FOR UPDATE
          `;

          const freshAsset = await tx.mediaAsset.findUnique({
            where: { id: asset.id },
            select: { status: true, byteSize: true },
          });

          if (freshAsset && freshAsset.status === MediaAssetStatus.PROCESSING) {
            await tx.mediaAsset.update({
              where: { id: asset.id },
              data: {
                status: terminalAssetStatus,
                rejectionReason: reason.slice(0, 500),
              },
            });

            await tx.mediaUploadSession.update({
              where: { id: sessionId },
              data: { status: terminalSessionStatus },
            });

            // Physical object STILL exists in S3 (for forensics or dead-letter retry).
            // Move bytes atomically from reserved_bytes -> retained_bytes so physical quota stays exact!
            await tx.workspaceStorageQuota.update({
              where: { workspaceId },
              data: {
                reservedBytes: { decrement: freshAsset.byteSize },
                activeUploadCount: { decrement: 1 },
                retainedBytes: { increment: freshAsset.byteSize },
                retainedAssetCount: { increment: 1 },
              },
            });
          }

          await tx.mediaVerificationJob.update({
            where: { id: job.id },
            data: {
              status: terminalJobStatus,
              leaseOwner: null,
              leaseExpiresAt: null,
              lastError: reason.slice(0, 500),
              completedAt: new Date(),
            },
          });

          await tx.outboxEvent.updateMany({
            where: {
              aggregateId: asset.id,
              aggregateType: 'MEDIA_ASSET',
              status: 'UNPUBLISHED',
            },
            data: { status: 'PUBLISHED', publishedAt: new Date() },
          });

          await this.auditLog.record(
            {
              workspaceId,
              actorRole: 'MEDIA_WORKER',
              action:
                terminalJobStatus === MediaVerificationJobStatus.DEAD_LETTER
                  ? 'MEDIA_ASSET_DEAD_LETTERED'
                  : 'MEDIA_ASSET_REJECTED',
              resourceType: 'MEDIA_ASSET',
              resourceId: asset.id,
              requestId,
              metadata: { reason: reason.slice(0, 200), attempt: job.attempt_count },
            },
            tx,
          );
        },
      );

      return { status: terminalAssetStatus, rejectionReason: reason, jobId: job.id };
    } finally {
      if (tmpPath) {
        await rm(tmpPath, { force: true }).catch(() => undefined);
      }
    }
  }
}
