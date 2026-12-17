'use client';

import { type ChangeEvent, useCallback, useEffect, useRef, useState } from 'react';
import { apiRequest } from '../../lib/api-client';
import {
  computeStreamingFileSha256Hex,
  uploadMultipartFile,
  type MultipartPartUrl,
} from './multipart-uploader';

interface MediaAssetItem {
  id: string;
  originalFilename: string;
  detectedMimeType: string | null;
  containerFormat: string | null;
  codecName: string | null;
  byteSize: string;
  durationMs: number | null;
  sampleRateHz: number | null;
  channels: number | null;
  status: string;
  rejectionReason: string | null;
  retentionExpiresAt: string | null;
  createdAt: string;
}

interface QuotaInfo {
  quotaLimitBytes: string;
  usedBytes: string;
  activeUsedBytes: string;
  retainedBytes: string;
  physicalUsedBytes: string;
  reservedBytes: string;
  availableBytes: string;
  assetCount: number;
  retainedAssetCount: number;
  activeUploadCount: number;
}

interface ActiveResumeContext {
  file: File;
  idempotencyKey: string;
  sha256Hex: string;
  sessionId: string;
  isMultipart: boolean;
  uploadUrl?: string;
  partSizeBytes?: number;
  partUrls?: MultipartPartUrl[];
  completedParts: Map<number, string>;
}

function formatBytes(raw: string | number): string {
  const n = typeof raw === 'string' ? Number(raw) : raw;
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDuration(ms: number | null): string {
  if (!ms || ms <= 0) return '—';
  const totalSec = Math.round(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export function MediaLibraryPanel({
  workspaceId,
  projectId,
}: {
  workspaceId: string;
  projectId?: string;
}) {
  const [assets, setAssets] = useState<MediaAssetItem[]>([]);
  const [quota, setQuota] = useState<QuotaInfo | null>(null);
  const [viewMode, setViewMode] = useState<'list' | 'grid'>('list');
  const [search, setSearch] = useState('');
  const [formatFilter, setFormatFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');

  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [uploadState, setUploadState] = useState<
    'idle' | 'hashing' | 'uploading' | 'processing' | 'failed'
  >('idle');
  const resumeCtxRef = useRef<ActiveResumeContext | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  const [previewAudio, setPreviewAudio] = useState<{ assetId: string; url: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const loadLibrary = useCallback(async () => {
    try {
      const qs = new URLSearchParams({ page: '1', limit: '30' });
      if (projectId) qs.set('projectId', projectId);
      if (search.trim()) qs.set('search', search.trim());
      if (formatFilter) qs.set('format', formatFilter);
      if (statusFilter) qs.set('status', statusFilter);

      const [assetsRes, quotaRes] = await Promise.all([
        apiRequest<{ assets: MediaAssetItem[] }>(
          `/api/v1/workspaces/${workspaceId}/media/assets?${qs.toString()}`,
        ),
        apiRequest<QuotaInfo>(`/api/v1/workspaces/${workspaceId}/media/quota`),
      ]);
      setAssets(assetsRes.assets);
      setQuota(quotaRes);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load media library.');
    }
  }, [workspaceId, projectId, search, formatFilter, statusFilter]);

  useEffect(() => {
    void loadLibrary();
  }, [loadLibrary]);

  async function startOrResumeUpload(file: File, existing?: ActiveResumeContext | null) {
    setError(null);
    setStatusMsg(null);
    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      let ctx = existing ?? null;

      if (!ctx) {
        setUploadState('hashing');
        setUploadProgress(0);
        const sha256Hex = await computeStreamingFileSha256Hex(
          file,
          (pct) => setUploadProgress(pct),
          controller.signal,
        );

        const idempotencyKey = `web-${crypto.randomUUID()}`;
        const session = await apiRequest<{
          sessionId: string;
          assetId: string;
          isMultipart: boolean;
          uploadUrl?: string;
          partSizeBytes?: number;
          partUrls?: MultipartPartUrl[];
        }>(`/api/v1/workspaces/${workspaceId}/media/upload-sessions`, {
          method: 'POST',
          body: {
            originalFilename: file.name,
            declaredMimeType: file.type || 'application/octet-stream',
            byteSize: file.size,
            sha256Hex,
            idempotencyKey,
            ...(projectId ? { projectId } : {}),
          },
        });

        ctx = {
          file,
          idempotencyKey,
          sha256Hex,
          sessionId: session.sessionId,
          isMultipart: session.isMultipart,
          uploadUrl: session.uploadUrl,
          partSizeBytes: session.partSizeBytes,
          partUrls: session.partUrls,
          completedParts: new Map<number, string>(),
        };
        resumeCtxRef.current = ctx;
      }

      setUploadState('uploading');
      setUploadProgress(0);

      let completedPartsPayload: Array<{ partNumber: number; etag: string }> | undefined;

      if (ctx.isMultipart) {
        if (!ctx.partSizeBytes || !ctx.partUrls || ctx.partUrls.length === 0) {
          throw new Error('Server did not return multipart part URLs.');
        }
        completedPartsPayload = await uploadMultipartFile({
          file: ctx.file,
          partSizeBytes: ctx.partSizeBytes,
          partUrls: ctx.partUrls,
          completedParts: ctx.completedParts,
          concurrency: 3,
          maxRetriesPerPart: 3,
          signal: controller.signal,
          onProgress: (pct) => setUploadProgress(pct),
        });
      } else {
        if (!ctx.uploadUrl) {
          throw new Error('Server did not return presigned upload URL.');
        }
        await new Promise<void>((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          const onAbort = () => xhr.abort();
          controller.signal.addEventListener('abort', onAbort, { once: true });
          xhr.open('PUT', ctx!.uploadUrl!, true);
          xhr.upload.onprogress = (ev) => {
            if (ev.lengthComputable) {
              setUploadProgress(Math.round((ev.loaded / ev.total) * 100));
            }
          };
          xhr.onload = () => {
            controller.signal.removeEventListener('abort', onAbort);
            if (xhr.status >= 200 && xhr.status < 300) resolve();
            else reject(new Error(`Storage upload failed (${xhr.status})`));
          };
          xhr.onerror = () => {
            controller.signal.removeEventListener('abort', onAbort);
            reject(new Error('Network error during direct storage upload.'));
          };
          xhr.onabort = () => {
            controller.signal.removeEventListener('abort', onAbort);
            reject(new Error('Upload cancelled by user.'));
          };
          xhr.send(ctx!.file);
        });
      }

      setUploadState('processing');
      const completed = await apiRequest<{ status: string; rejectionReason?: string }>(
        `/api/v1/workspaces/${workspaceId}/media/upload-sessions/${ctx.sessionId}/complete`,
        {
          method: 'POST',
          body: completedPartsPayload ? { parts: completedPartsPayload } : {},
        },
      );

      if (completed.status === 'READY') {
        setStatusMsg(`"${file.name}" verified via SHA-256 & FFprobe and is READY.`);
      } else if (completed.status === 'PROCESSING') {
        setStatusMsg(`"${file.name}" uploaded and queued for background audio verification.`);
      } else {
        setError(
          `"${file.name}" was ${completed.status}: ${completed.rejectionReason ?? 'Invalid audio'}`,
        );
      }
      setUploadState('idle');
      setUploadProgress(null);
      resumeCtxRef.current = null;
      await loadLibrary();
    } catch (err) {
      setUploadState('failed');
      setError(err instanceof Error ? err.message : 'Upload failed.');
    }
  }

  function handleFileChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (file) {
      resumeCtxRef.current = null;
      void startOrResumeUpload(file, null);
    }
    e.target.value = '';
  }

  async function handleCancelUpload() {
    abortControllerRef.current?.abort();
    const sessionId = resumeCtxRef.current?.sessionId;
    if (sessionId) {
      await apiRequest(
        `/api/v1/workspaces/${workspaceId}/media/upload-sessions/${sessionId}/abort`,
        { method: 'POST' },
      ).catch(() => undefined);
    }
    setUploadState('idle');
    setUploadProgress(null);
    resumeCtxRef.current = null;
    await loadLibrary();
  }

  async function handleDownloadOrPreview(assetId: string, mode: 'download' | 'preview') {
    setError(null);
    try {
      const qs = new URLSearchParams({ mode });
      if (projectId) qs.set('projectId', projectId);
      const res = await apiRequest<{ url: string }>(
        `/api/v1/workspaces/${workspaceId}/media/assets/${assetId}/download-url?${qs.toString()}`,
      );
      if (mode === 'preview') {
        setPreviewAudio({ assetId, url: res.url });
      } else {
        window.open(res.url, '_blank', 'noopener,noreferrer');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to issue presigned URL.');
    }
  }

  async function handleSoftDelete(assetId: string, filename: string) {
    if (
      !window.confirm(
        `Soft-delete "${filename}"? Physical storage remains counted during the 30-day retention window until permanently purged.`,
      )
    ) {
      return;
    }
    await apiRequest(`/api/v1/workspaces/${workspaceId}/media/assets/${assetId}`, {
      method: 'DELETE',
    });
    if (previewAudio?.assetId === assetId) setPreviewAudio(null);
    await loadLibrary();
  }

  async function handleRestore(assetId: string) {
    setError(null);
    try {
      await apiRequest(`/api/v1/workspaces/${workspaceId}/media/assets/${assetId}/restore`, {
        method: 'POST',
      });
      setStatusMsg('Media asset restored to READY.');
      await loadLibrary();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to restore asset.');
    }
  }

  async function handlePermanentDelete(assetId: string, filename: string) {
    if (
      !window.confirm(
        `Permanently purge "${filename}" from private object storage? This cannot be undone and releases retained quota.`,
      )
    ) {
      return;
    }
    setError(null);
    try {
      await apiRequest(`/api/v1/workspaces/${workspaceId}/media/assets/${assetId}/permanent`, {
        method: 'DELETE',
      });
      setStatusMsg(`"${filename}" permanently purged and storage quota released.`);
      await loadLibrary();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to purge asset.');
    }
  }

  const physicalPct =
    quota && Number(quota.quotaLimitBytes) > 0
      ? Math.min(
          100,
          Math.round((Number(quota.physicalUsedBytes) / Number(quota.quotaLimitBytes)) * 100),
        )
      : 0;

  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-sm font-semibold text-white">Audio Media Library</h2>
            <p className="text-xs text-zinc-400">
              Private S3 storage • Streaming SHA-256 • Chunked Multipart • FFprobe validation
            </p>
          </div>
          <label className="cursor-pointer rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-indigo-500">
            Upload Audio
            <input
              type="file"
              accept=".wav,.mp3,.flac,.m4a,.aac,.ogg,audio/*"
              onChange={handleFileChange}
              disabled={
                uploadState === 'hashing' ||
                uploadState === 'uploading' ||
                uploadState === 'processing'
              }
              className="hidden"
            />
          </label>
        </div>

        {quota && (
          <div className="space-y-1.5 text-xs">
            <div className="flex flex-wrap justify-between gap-2 text-zinc-400">
              <span>
                Physical Used:{' '}
                <strong className="text-zinc-200">{formatBytes(quota.physicalUsedBytes)}</strong> /{' '}
                {formatBytes(quota.quotaLimitBytes)} (Active: {formatBytes(quota.activeUsedBytes)} •{' '}
                Retained: {formatBytes(quota.retainedBytes)})
              </span>
              <span>
                Reserved: {formatBytes(quota.reservedBytes)} • Available:{' '}
                {formatBytes(quota.availableBytes)}
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
              <div
                className="h-full bg-indigo-500 transition-all"
                style={{ width: `${physicalPct}%` }}
              />
            </div>
          </div>
        )}

        {uploadState !== 'idle' && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-indigo-500/30 bg-indigo-950/30 px-4 py-2.5 text-xs">
            <span className="text-indigo-200">
              {uploadState === 'hashing' &&
                `Computing streaming SHA-256 checksum... ${uploadProgress ?? 0}%`}
              {uploadState === 'uploading' &&
                `Uploading directly to private storage${resumeCtxRef.current?.isMultipart ? ' (multipart)' : ''}... ${uploadProgress ?? 0}%`}
              {uploadState === 'processing' &&
                'Verifying SHA-256 checksum & extracting FFprobe metadata...'}
              {uploadState === 'failed' && 'Upload interrupted or failed.'}
            </span>
            <div className="flex gap-2">
              {(uploadState === 'hashing' || uploadState === 'uploading') && (
                <button
                  onClick={handleCancelUpload}
                  className="rounded border border-red-500/40 px-2.5 py-1 text-red-300"
                >
                  Cancel
                </button>
              )}
              {uploadState === 'failed' && resumeCtxRef.current && (
                <button
                  onClick={() =>
                    void startOrResumeUpload(resumeCtxRef.current!.file, resumeCtxRef.current)
                  }
                  className="rounded bg-indigo-600 px-2.5 py-1 text-white"
                >
                  Resume / Retry Upload
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {error && (
        <div className="rounded-lg border border-red-500/40 bg-red-950/50 px-4 py-2 text-xs text-red-200">
          {error}
        </div>
      )}
      {statusMsg && (
        <div className="rounded-lg border border-emerald-500/40 bg-emerald-950/50 px-4 py-2 text-xs text-emerald-200">
          {statusMsg}
        </div>
      )}

      {previewAudio && (
        <div className="rounded-xl border border-indigo-500/40 bg-zinc-900/70 p-4 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-indigo-300">
              Audio Preview (Short-Lived Presigned URL)
            </span>
            <button
              onClick={() => setPreviewAudio(null)}
              className="text-zinc-400 hover:text-white"
            >
              Close
            </button>
          </div>
          <audio controls src={previewAudio.url} className="w-full" />
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <input
          type="search"
          placeholder="Search audio files..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="flex-1 min-w-[180px] rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs text-white"
        />
        <select
          value={formatFilter}
          onChange={(e) => setFormatFilter(e.target.value)}
          className="rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs text-white"
        >
          <option value="">All Formats</option>
          {['wav', 'mp3', 'flac', 'm4a', 'aac', 'ogg'].map((f) => (
            <option key={f} value={f}>
              {f.toUpperCase()}
            </option>
          ))}
        </select>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs text-white"
        >
          <option value="">All Active States</option>
          <option value="READY">READY</option>
          <option value="PROCESSING">PROCESSING</option>
          <option value="REJECTED">REJECTED</option>
          <option value="FAILED">FAILED</option>
          <option value="DELETED">DELETED (Retained)</option>
        </select>
        <button
          onClick={() => setViewMode(viewMode === 'list' ? 'grid' : 'list')}
          className="rounded-lg border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300"
        >
          {viewMode === 'list' ? 'Grid' : 'List'}
        </button>
      </div>

      {assets.length === 0 ? (
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-8 text-center text-xs text-zinc-500">
          No audio assets match the current filter.
        </div>
      ) : (
        <div className={viewMode === 'grid' ? 'grid gap-3 sm:grid-cols-2' : 'space-y-2'}>
          {assets.map((a) => (
            <div
              key={a.id}
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 text-xs"
            >
              <div>
                <p className="font-medium text-white">{a.originalFilename}</p>
                <p className="text-zinc-400">
                  {a.status} • {a.containerFormat?.toUpperCase() ?? '—'} ({a.codecName ?? '—'}) •{' '}
                  {formatDuration(a.durationMs)} • {a.sampleRateHz ? `${a.sampleRateHz} Hz` : '—'} •{' '}
                  {formatBytes(a.byteSize)}
                </p>
                {a.rejectionReason && (
                  <p className="mt-1 text-red-400">Reason: {a.rejectionReason}</p>
                )}
              </div>
              <div className="flex gap-2">
                {a.status === 'READY' && (
                  <>
                    <button
                      onClick={() => handleDownloadOrPreview(a.id, 'preview')}
                      className="rounded border border-indigo-500/40 px-2.5 py-1 text-indigo-300"
                    >
                      Preview
                    </button>
                    <button
                      onClick={() => handleDownloadOrPreview(a.id, 'download')}
                      className="rounded border border-zinc-700 px-2.5 py-1 text-zinc-200"
                    >
                      Download
                    </button>
                  </>
                )}
                {a.status === 'DELETED' ? (
                  <>
                    <button
                      onClick={() => handleRestore(a.id)}
                      className="rounded border border-emerald-500/40 px-2.5 py-1 text-emerald-300"
                    >
                      Restore
                    </button>
                    <button
                      onClick={() => handlePermanentDelete(a.id, a.originalFilename)}
                      className="rounded border border-red-500/40 px-2.5 py-1 text-red-300"
                    >
                      Purge Forever
                    </button>
                  </>
                ) : (
                  a.status !== 'PURGED' && (
                    <button
                      onClick={() => handleSoftDelete(a.id, a.originalFilename)}
                      className="rounded border border-red-500/40 px-2.5 py-1 text-red-300"
                    >
                      Delete
                    </button>
                  )
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
