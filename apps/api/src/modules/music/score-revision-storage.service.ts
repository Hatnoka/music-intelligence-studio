import {
  BadRequestException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Optional,
} from '@nestjs/common';
import { Prisma, ScoreRevision, ScoreRevisionSource, SnapshotStorageMode } from '@prisma/client';
import {
  MAX_MUSIC_IR_DOCUMENT_BYTES,
  canonicalizeJson,
  deserializeMusicIr,
  serializeMusicIr,
  type MusicIrBusinessValidationOptions,
  type MusicIrScoreDocument,
} from '@mis/music-ir';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { MediaConfig } from '../../common/config/media.config.js';
import {
  MEDIA_CONFIG_TOKEN,
  OBJECT_STORAGE_TOKEN,
  type ObjectStoragePort,
} from '../../infrastructure/storage/object-storage.port.js';

export interface CreateScoreRevisionInput {
  revisionId?: string;
  workspaceId: string;
  scoreId: string;
  revisionNumber: number;
  parentRevisionId?: string;
  restoredFromRevisionId?: string;
  authorUserId?: string;
  sourceTranscriptionJob?: string;
  source: ScoreRevisionSource;
  documentSourceType?: string | null;
  irSchemaVersion: string;
  snapshotPayload: Prisma.InputJsonValue;
  /** Optional pre-computed canonical JSON string so checksum matches S3 bytes identically. */
  preSerializedJson?: string;
  externalStorage?: {
    bucket: string;
    key: string;
  };
  ppq?: number;
  durationTicks?: number;
  trackCount?: number;
  noteCount?: number;
  initialTempoBpm?: number;
  initialKeyFifths?: number;
  initialTimeNum?: number;
  initialTimeDen?: number;
  metadataTitle?: string | null;
  metadataComposer?: string | null;
  metadataArranger?: string | null;
  titleUpdate?: string;
  changeSummary?: string;
}

/**
 * Resolves the configurable inline snapshot threshold from environment.
 * Intentionally NOT hardcoded as a permanent constant (benchmark against
 * production score sizes and PostgreSQL TOAST behavior before locking).
 */
export function resolveInlineSnapshotMaxBytes(): number {
  const raw = process.env.MUSIC_IR_INLINE_MAX_BYTES;
  if (!raw) {
    return 262_144; // 256 KiB conservative default prior to production benchmarking
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new BadRequestException('MUSIC_IR_INLINE_MAX_BYTES must be a non-negative integer.');
  }
  return parsed;
}

/**
 * Resolves the configurable hard document ceiling for Music IR payloads.
 */
export function resolveMaxMusicIrDocumentBytes(): number {
  const raw = process.env.MUSIC_IR_MAX_DOCUMENT_BYTES;
  if (!raw) {
    return MAX_MUSIC_IR_DOCUMENT_BYTES; // 10 MiB default safety limit
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 256) {
    throw new BadRequestException('MUSIC_IR_MAX_DOCUMENT_BYTES must be an integer >= 256.');
  }
  return parsed;
}

export function buildRevisionSnapshotObjectKey(
  workspaceId: string,
  scoreId: string,
  revisionId: string,
): string {
  return `workspaces/${workspaceId}/scores/${scoreId}/revisions/${revisionId}.music-ir.v1.json`;
}

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function constantTimeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a.toLowerCase(), 'utf8');
  const bufB = Buffer.from(b.toLowerCase(), 'utf8');
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

@Injectable()
export class ScoreRevisionStorageService {
  constructor(
    @Optional() @Inject(OBJECT_STORAGE_TOKEN) private readonly objectStorage?: ObjectStoragePort,
    @Optional() @Inject(MEDIA_CONFIG_TOKEN) private readonly mediaConfig?: MediaConfig,
  ) {}

  computeSnapshotDigest(
    payload: Prisma.InputJsonValue,
    preSerializedJson?: string,
  ): {
    serialized: string;
    byteSize: number;
    sha256Hex: string;
  } {
    const serialized = preSerializedJson ?? JSON.stringify(payload);
    const buf = Buffer.from(serialized, 'utf8');
    return {
      serialized,
      byteSize: buf.byteLength,
      sha256Hex: sha256Hex(buf),
    };
  }

  /**
   * Prepares a validated canonical Music IR v1 document for hybrid storage.
   * When serialized bytes exceed `inlineMaxBytes`, performs write-verify-commit upload
   * to private S3-compatible object storage (streaming back to verify exact SHA-256)
   * BEFORE the PostgreSQL transaction commits.
   */
  async prepareMusicIrSnapshot(params: {
    document: MusicIrScoreDocument;
    workspaceId: string;
    scoreId: string;
    revisionId: string;
    validationOptions?: MusicIrBusinessValidationOptions;
    inlineMaxBytes?: number;
  }): Promise<{
    serializedJson: string;
    canonicalPayload: Prisma.InputJsonValue;
    byteSize: number;
    sha256Hex: string;
    externalStorage?: { bucket: string; key: string };
    noteCount: number;
    trackCount: number;
  }> {
    const inlineMaxBytes = params.inlineMaxBytes ?? resolveInlineSnapshotMaxBytes();
    const maxDocBytes =
      params.validationOptions?.maxDocumentBytes ?? resolveMaxMusicIrDocumentBytes();

    const { json, byteSize } = serializeMusicIr(params.document, {
      ...params.validationOptions,
      maxDocumentBytes: maxDocBytes,
    });
    const buf = Buffer.from(json, 'utf8');
    const digest = sha256Hex(buf);
    const canonicalPayload = canonicalizeJson(params.document) as Prisma.InputJsonValue;
    const noteCount = params.document.tracks.reduce((acc, t) => acc + t.notes.length, 0);
    const trackCount = params.document.tracks.length;

    if (byteSize <= inlineMaxBytes) {
      return {
        serializedJson: json,
        canonicalPayload,
        byteSize,
        sha256Hex: digest,
        noteCount,
        trackCount,
      };
    }

    if (!this.objectStorage || !this.mediaConfig) {
      throw new InternalServerErrorException({
        errorCode: 'OBJECT_STORAGE_NOT_CONFIGURED',
        message: 'Object storage is required for Music IR snapshots exceeding inline threshold.',
      });
    }

    const bucket = this.mediaConfig.s3BucketMedia;
    const key = buildRevisionSnapshotObjectKey(params.workspaceId, params.scoreId, params.revisionId);

    // Write-verify-commit step 1: write to private versioned bucket
    await this.objectStorage.putObject({
      bucket,
      key,
      body: buf,
      contentType: 'application/json',
    });

    // Write-verify-commit step 2: read back & verify byte size + cryptographic SHA-256 (never trust ETag!)
    const readStream = await this.objectStorage.getObjectStream(bucket, key);
    const hasher = createHash('sha256');
    let readBytes = 0;
    for await (const chunk of readStream) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      readBytes += b.byteLength;
      hasher.update(b);
    }
    const readDigest = hasher.digest('hex');

    if (readBytes !== byteSize || !constantTimeHexEqual(readDigest, digest)) {
      throw new InternalServerErrorException({
        errorCode: 'REVISION_STORAGE_INTEGRITY_FAILED',
        message: 'Uploaded Music IR snapshot failed read-back SHA-256 integrity verification.',
      });
    }

    return {
      serializedJson: json,
      canonicalPayload,
      byteSize,
      sha256Hex: digest,
      externalStorage: { bucket, key },
      noteCount,
      trackCount,
    };
  }

  /**
   * Loads a stored ScoreRevision snapshot from PostgreSQL (`INLINE_POSTGRES`) or
   * private Object Storage (`OBJECT_STORAGE`), cryptographically verifies SHA-256
   * against `revision.contentChecksumSha256`, and validates the Music IR v1 schema.
   */
  async loadVerifiedMusicIrDocument(
    revision: Pick<
      ScoreRevision,
      | 'id'
      | 'workspaceId'
      | 'scoreId'
      | 'storageMode'
      | 'snapshotInlineJson'
      | 'snapshotStorageBucket'
      | 'snapshotStorageKey'
      | 'contentChecksumSha256'
    >,
    validationOptions?: MusicIrBusinessValidationOptions,
  ): Promise<MusicIrScoreDocument> {
    let rawJson: string;

    if (revision.storageMode === SnapshotStorageMode.INLINE_POSTGRES) {
      if (revision.snapshotInlineJson === null || revision.snapshotInlineJson === undefined) {
        throw new InternalServerErrorException({
          errorCode: 'REVISION_SNAPSHOT_MISSING',
          message: `Inline snapshot missing for revision ${revision.id}.`,
        });
      }
      // PostgreSQL JSONB reorders keys when returning JSON; canonicalize before hashing!
      rawJson = JSON.stringify(canonicalizeJson(revision.snapshotInlineJson));
    } else {
      if (
        !this.objectStorage ||
        !revision.snapshotStorageBucket ||
        !revision.snapshotStorageKey
      ) {
        throw new InternalServerErrorException({
          errorCode: 'OBJECT_STORAGE_NOT_CONFIGURED',
          message: `External object storage metadata unavailable for revision ${revision.id}.`,
        });
      }
      const expectedPrefix = `workspaces/${revision.workspaceId}/scores/${revision.scoreId}/`;
      if (!revision.snapshotStorageKey.startsWith(expectedPrefix)) {
        throw new InternalServerErrorException({
          errorCode: 'REVISION_STORAGE_KEY_VIOLATION',
          message: 'Revision object storage key escaped workspace/score prefix.',
        });
      }
      const stream = await this.objectStorage.getObjectStream(
        revision.snapshotStorageBucket,
        revision.snapshotStorageKey,
      );
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
      }
      rawJson = Buffer.concat(chunks).toString('utf8');
    }

    const computedDigest = sha256Hex(Buffer.from(rawJson, 'utf8'));
    if (!constantTimeHexEqual(computedDigest, revision.contentChecksumSha256)) {
      throw new InternalServerErrorException({
        errorCode: 'REVISION_CHECKSUM_MISMATCH',
        message: `Revision ${revision.id} failed SHA-256 content integrity verification.`,
      });
    }

    const { document } = deserializeMusicIr(rawJson, {
      ...validationOptions,
      maxDocumentBytes:
        validationOptions?.maxDocumentBytes ?? resolveMaxMusicIrDocumentBytes(),
      allowMigration: true,
    });
    return document;
  }

  /**
   * Persists an immutable ScoreRevision using hybrid storage selection:
   * - Snapshots <= `inlineMaxBytes` are stored inline in PostgreSQL (`INLINE_POSTGRES`).
   * - Snapshots > `inlineMaxBytes` require pre-verified private Object Storage metadata
   *   (`OBJECT_STORAGE`), avoiding TOAST bloat in PostgreSQL.
   */
  async createImmutableRevision(
    tx: Prisma.TransactionClient,
    input: CreateScoreRevisionInput,
    inlineMaxBytes = resolveInlineSnapshotMaxBytes(),
  ): Promise<ScoreRevision> {
    const { byteSize, sha256Hex: digest } = this.computeSnapshotDigest(
      input.snapshotPayload,
      input.preSerializedJson,
    );
    const useObjectStorage = byteSize > inlineMaxBytes || input.externalStorage !== undefined;

    if (useObjectStorage && !input.externalStorage) {
      throw new BadRequestException(
        `Snapshot size (${byteSize} bytes) exceeds configured inline threshold (${inlineMaxBytes} bytes); external object storage bucket and key are required.`,
      );
    }

    const revision = await tx.scoreRevision.create({
      data: {
        ...(input.revisionId ? { id: input.revisionId } : {}),
        workspaceId: input.workspaceId,
        scoreId: input.scoreId,
        revisionNumber: input.revisionNumber,
        parentRevisionId: input.parentRevisionId ?? null,
        restoredFromRevisionId: input.restoredFromRevisionId ?? null,
        authorUserId: input.authorUserId ?? null,
        sourceTranscriptionJob: input.sourceTranscriptionJob ?? null,
        source: input.source,
        documentSourceType: input.documentSourceType?.slice(0, 32) ?? null,
        irSchemaVersion: input.irSchemaVersion,
        contentChecksumSha256: digest,
        snapshotByteSize: byteSize,
        storageMode: useObjectStorage
          ? SnapshotStorageMode.OBJECT_STORAGE
          : SnapshotStorageMode.INLINE_POSTGRES,
        snapshotInlineJson: useObjectStorage ? Prisma.JsonNull : input.snapshotPayload,
        snapshotStorageBucket: useObjectStorage ? input.externalStorage!.bucket : null,
        snapshotStorageKey: useObjectStorage ? input.externalStorage!.key : null,
        ppq: input.ppq ?? 480,
        durationTicks: input.durationTicks ?? 0,
        trackCount: input.trackCount ?? 0,
        noteCount: input.noteCount ?? 0,
        changeSummary: input.changeSummary ?? null,
      },
    });

    if (
      typeof input.initialTempoBpm === 'number' &&
      Number.isFinite(input.initialTempoBpm) &&
      input.initialTempoBpm > 0
    ) {
      const safeTempo = Math.min(9999.999, Math.round(input.initialTempoBpm * 1000) / 1000);
      const safeTimeNum =
        typeof input.initialTimeNum === 'number' &&
        Number.isInteger(input.initialTimeNum) &&
        input.initialTimeNum >= 1 &&
        input.initialTimeNum <= 32767
          ? input.initialTimeNum
          : 4;
      const safeTimeDen =
        typeof input.initialTimeDen === 'number' &&
        Number.isInteger(input.initialTimeDen) &&
        input.initialTimeDen >= 1 &&
        input.initialTimeDen <= 32767
          ? input.initialTimeDen
          : 4;
      const safeKeyFifths =
        typeof input.initialKeyFifths === 'number' &&
        Number.isInteger(input.initialKeyFifths) &&
        input.initialKeyFifths >= -7 &&
        input.initialKeyFifths <= 7
          ? input.initialKeyFifths
          : 0;
      await tx.scoreMetadata.create({
        data: {
          scoreRevisionId: revision.id,
          workspaceId: input.workspaceId,
          title: input.metadataTitle?.slice(0, 200) ?? null,
          composer: input.metadataComposer?.slice(0, 200) ?? null,
          arranger: input.metadataArranger?.slice(0, 200) ?? null,
          ppq: input.ppq ?? 480,
          initialTempoBpm: safeTempo,
          initialKeyFifths: safeKeyFifths,
          initialTimeNum: safeTimeNum,
          initialTimeDen: safeTimeDen,
        },
      });
    }

    await tx.score.update({
      where: { id: input.scoreId },
      data: {
        currentRevisionId: revision.id,
        version: { increment: 1 },
        ...(input.titleUpdate ? { title: input.titleUpdate } : {}),
      },
    });

    return revision;
  }
}
