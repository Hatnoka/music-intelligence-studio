import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  ListObjectsV2Command,
  PutBucketVersioningCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Injectable } from '@nestjs/common';
import type { Readable } from 'node:stream';
import type { MediaConfig } from '../../common/config/media.config.js';
import type {
  CompletedMultipartPart,
  HeadObjectResult,
  ListedObjectPage,
  ObjectStoragePort,
  ObjectVersionInfo,
} from './object-storage.port.js';

@Injectable()
export class S3ObjectStorageAdapter implements ObjectStoragePort {
  private readonly client: S3Client;

  constructor(private readonly config: MediaConfig) {
    this.client = new S3Client({
      region: config.s3Region,
      endpoint: config.s3Endpoint,
      forcePathStyle: config.s3ForcePathStyle,
      credentials: {
        accessKeyId: config.s3AccessKeyId,
        secretAccessKey: config.s3SecretAccessKey,
      },
    });
  }

  async ensurePrivateBucket(bucket: string): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: bucket }));
    } catch {
      await this.client.send(new CreateBucketCommand({ Bucket: bucket }));
    }

    // Enable bucket versioning for object durability & recovery
    try {
      await this.client.send(
        new PutBucketVersioningCommand({
          Bucket: bucket,
          VersioningConfiguration: { Status: 'Enabled' },
        }),
      );
    } catch {
      // Some local S3 emulators may skip versioning when not configured for erasure coding
    }
  }

  async getBucketVersioningStatus(
    bucket: string,
  ): Promise<'Enabled' | 'Suspended' | 'Disabled' | 'Unknown'> {
    try {
      const res = await this.client.send(new GetBucketVersioningCommand({ Bucket: bucket }));
      if (res.Status === 'Enabled') return 'Enabled';
      if (res.Status === 'Suspended') return 'Suspended';
      return 'Disabled';
    } catch {
      return 'Unknown';
    }
  }

  async createPresignedPutUrl(params: {
    bucket: string;
    key: string;
    contentLength: number;
    expiresInSeconds: number;
  }): Promise<string> {
    const cmd = new PutObjectCommand({
      Bucket: params.bucket,
      Key: params.key,
      ContentLength: params.contentLength,
    });
    return getSignedUrl(this.client, cmd, { expiresIn: params.expiresInSeconds });
  }

  async initiateMultipartUpload(params: {
    bucket: string;
    key: string;
  }): Promise<{ uploadId: string }> {
    const res = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: params.bucket,
        Key: params.key,
      }),
    );
    if (!res.UploadId) {
      throw new Error('Object storage did not return a multipart UploadId.');
    }
    return { uploadId: res.UploadId };
  }

  async createPresignedPartUrl(params: {
    bucket: string;
    key: string;
    uploadId: string;
    partNumber: number;
    expiresInSeconds: number;
  }): Promise<string> {
    const cmd = new UploadPartCommand({
      Bucket: params.bucket,
      Key: params.key,
      UploadId: params.uploadId,
      PartNumber: params.partNumber,
    });
    return getSignedUrl(this.client, cmd, { expiresIn: params.expiresInSeconds });
  }

  async completeMultipartUpload(params: {
    bucket: string;
    key: string;
    uploadId: string;
    parts: CompletedMultipartPart[];
  }): Promise<{ etag: string | null; versionId: string | null }> {
    const res = await this.client.send(
      new CompleteMultipartUploadCommand({
        Bucket: params.bucket,
        Key: params.key,
        UploadId: params.uploadId,
        MultipartUpload: {
          Parts: params.parts
            .slice()
            .sort((a, b) => a.partNumber - b.partNumber)
            .map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })),
        },
      }),
    );
    return {
      etag: res.ETag ?? null,
      versionId: res.VersionId ?? null,
    };
  }

  async abortMultipartUpload(params: {
    bucket: string;
    key: string;
    uploadId: string;
  }): Promise<void> {
    await this.client.send(
      new AbortMultipartUploadCommand({
        Bucket: params.bucket,
        Key: params.key,
        UploadId: params.uploadId,
      }),
    );
  }

  async createPresignedGetUrl(params: {
    bucket: string;
    key: string;
    contentDisposition: string;
    responseContentType: string;
    responseCacheControl?: string;
    expiresInSeconds: number;
  }): Promise<string> {
    const cmd = new GetObjectCommand({
      Bucket: params.bucket,
      Key: params.key,
      ResponseContentDisposition: params.contentDisposition,
      ResponseContentType: params.responseContentType,
      ResponseCacheControl: params.responseCacheControl ?? 'private, no-store, max-age=0',
    });
    return getSignedUrl(this.client, cmd, { expiresIn: params.expiresInSeconds });
  }

  async headObject(bucket: string, key: string): Promise<HeadObjectResult> {
    try {
      const res = await this.client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      return {
        exists: true,
        contentLength: BigInt(res.ContentLength ?? 0),
        etag: res.ETag ?? null,
        versionId: res.VersionId ?? null,
      };
    } catch {
      return { exists: false, contentLength: 0n, etag: null, versionId: null };
    }
  }

  async putObject(params: {
    bucket: string;
    key: string;
    body: Buffer;
    contentType: string;
  }): Promise<{ etag: string | null; versionId: string | null }> {
    const res = await this.client.send(
      new PutObjectCommand({
        Bucket: params.bucket,
        Key: params.key,
        Body: params.body,
        ContentType: params.contentType,
        ContentLength: params.body.byteLength,
      }),
    );
    return {
      etag: res.ETag ?? null,
      versionId: res.VersionId ?? null,
    };
  }

  async getObjectStream(bucket: string, key: string): Promise<Readable> {
    const res = await this.client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    if (!res.Body) {
      throw new Error(`Empty object body for ${bucket}/${key}`);
    }
    return res.Body as Readable;
  }

  async copyObject(params: {
    sourceBucket: string;
    sourceKey: string;
    destBucket: string;
    destKey: string;
  }): Promise<void> {
    await this.client.send(
      new CopyObjectCommand({
        Bucket: params.destBucket,
        Key: params.destKey,
        CopySource: `${params.sourceBucket}/${params.sourceKey}`,
      }),
    );
  }

  async deleteObject(
    bucket: string,
    key: string,
  ): Promise<{ deleteMarker: boolean; versionId: string | null }> {
    const res = await this.client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    return {
      deleteMarker: Boolean(res.DeleteMarker),
      versionId: res.VersionId ?? null,
    };
  }

  async deleteObjectVersion(bucket: string, key: string, versionId: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: bucket, Key: key, VersionId: versionId }),
    );
  }

  async listObjectVersions(bucket: string, prefix: string): Promise<ObjectVersionInfo[]> {
    const items: ObjectVersionInfo[] = [];
    let keyMarker: string | undefined;
    let versionIdMarker: string | undefined;

    do {
      const res = await this.client.send(
        new ListObjectVersionsCommand({
          Bucket: bucket,
          Prefix: prefix,
          KeyMarker: keyMarker,
          VersionIdMarker: versionIdMarker,
          MaxKeys: 500,
        }),
      );
      for (const v of res.Versions ?? []) {
        if (v.Key && v.VersionId) {
          items.push({
            key: v.Key,
            versionId: v.VersionId,
            isLatest: Boolean(v.IsLatest),
            isDeleteMarker: false,
            size: BigInt(v.Size ?? 0),
          });
        }
      }
      for (const dm of res.DeleteMarkers ?? []) {
        if (dm.Key && dm.VersionId) {
          items.push({
            key: dm.Key,
            versionId: dm.VersionId,
            isLatest: Boolean(dm.IsLatest),
            isDeleteMarker: true,
            size: 0n,
          });
        }
      }
      if (res.IsTruncated && res.NextKeyMarker) {
        keyMarker = res.NextKeyMarker;
        versionIdMarker = res.NextVersionIdMarker;
      } else {
        keyMarker = undefined;
        versionIdMarker = undefined;
      }
    } while (keyMarker);

    return items;
  }

  async listObjectPage(params: {
    bucket: string;
    prefix: string;
    maxKeys: number;
    continuationToken?: string;
  }): Promise<ListedObjectPage> {
    const res = await this.client.send(
      new ListObjectsV2Command({
        Bucket: params.bucket,
        Prefix: params.prefix,
        MaxKeys: params.maxKeys,
        ContinuationToken: params.continuationToken,
      }),
    );
    return {
      objects: (res.Contents ?? [])
        .filter((o): o is { Key: string; Size?: number } => Boolean(o.Key))
        .map((o) => ({ key: o.Key, size: BigInt(o.Size ?? 0) })),
      nextContinuationToken: res.IsTruncated ? (res.NextContinuationToken ?? null) : null,
      isTruncated: Boolean(res.IsTruncated),
    };
  }

  async listObjectKeys(bucket: string, prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let continuationToken: string | undefined;

    do {
      const page = await this.listObjectPage({
        bucket,
        prefix,
        maxKeys: 500,
        continuationToken,
      });
      for (const obj of page.objects) {
        keys.push(obj.key);
      }
      continuationToken = page.nextContinuationToken ?? undefined;
    } while (continuationToken);

    return keys;
  }
}
