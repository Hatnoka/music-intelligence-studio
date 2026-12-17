import type { Readable } from 'node:stream';

export type StorageObjectCategory =
  | 'original'
  | 'derived'
  | 'preview'
  | 'waveform'
  | 'tmp'
  | 'quarantine';

export interface HeadObjectResult {
  exists: boolean;
  contentLength: bigint;
  etag: string | null;
  versionId: string | null;
}

export interface CompletedMultipartPart {
  partNumber: number;
  etag: string;
}

export interface ListedObjectItem {
  key: string;
  size: bigint;
}

export interface ListedObjectPage {
  objects: ListedObjectItem[];
  nextContinuationToken: string | null;
  isTruncated: boolean;
}

export interface ObjectVersionInfo {
  key: string;
  versionId: string;
  isLatest: boolean;
  isDeleteMarker: boolean;
  size: bigint;
}

export interface ObjectStoragePort {
  ensurePrivateBucket(bucket: string): Promise<void>;

  getBucketVersioningStatus(bucket: string): Promise<'Enabled' | 'Suspended' | 'Disabled' | 'Unknown'>;

  createPresignedPutUrl(params: {
    bucket: string;
    key: string;
    contentLength: number;
    expiresInSeconds: number;
  }): Promise<string>;

  initiateMultipartUpload(params: { bucket: string; key: string }): Promise<{ uploadId: string }>;

  createPresignedPartUrl(params: {
    bucket: string;
    key: string;
    uploadId: string;
    partNumber: number;
    expiresInSeconds: number;
  }): Promise<string>;

  completeMultipartUpload(params: {
    bucket: string;
    key: string;
    uploadId: string;
    parts: CompletedMultipartPart[];
  }): Promise<{ etag: string | null; versionId: string | null }>;

  abortMultipartUpload(params: { bucket: string; key: string; uploadId: string }): Promise<void>;

  createPresignedGetUrl(params: {
    bucket: string;
    key: string;
    contentDisposition: string;
    responseContentType: string;
    responseCacheControl?: string;
    expiresInSeconds: number;
  }): Promise<string>;

  headObject(bucket: string, key: string): Promise<HeadObjectResult>;

  putObject(params: {
    bucket: string;
    key: string;
    body: Buffer;
    contentType: string;
  }): Promise<{ etag: string | null; versionId: string | null }>;

  getObjectStream(bucket: string, key: string): Promise<Readable>;

  copyObject(params: {
    sourceBucket: string;
    sourceKey: string;
    destBucket: string;
    destKey: string;
  }): Promise<void>;

  deleteObject(bucket: string, key: string): Promise<{ deleteMarker: boolean; versionId: string | null }>;

  deleteObjectVersion(bucket: string, key: string, versionId: string): Promise<void>;

  listObjectVersions(bucket: string, prefix: string): Promise<ObjectVersionInfo[]>;

  listObjectKeys(bucket: string, prefix: string): Promise<string[]>;

  listObjectPage(params: {
    bucket: string;
    prefix: string;
    maxKeys: number;
    continuationToken?: string;
  }): Promise<ListedObjectPage>;
}

/**
 * Generates a deterministic, client-independent private object key.
 * NEVER embeds user-controlled filenames or path segments (prevents path traversal).
 */
export function buildCanonicalObjectKey(
  workspaceId: string,
  assetId: string,
  category: StorageObjectCategory = 'original',
): string {
  return `workspaces/${workspaceId}/${category}/${assetId}/object.bin`;
}

export const OBJECT_STORAGE_TOKEN = Symbol('OBJECT_STORAGE_TOKEN');
export const MEDIA_CONFIG_TOKEN = Symbol('MEDIA_CONFIG_TOKEN');
