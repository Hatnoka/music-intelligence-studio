import 'reflect-metadata';
import { hostname } from 'node:os';
import { loadMediaConfig } from '../common/config/media.config.js';
import { PrismaService } from '../infrastructure/database/prisma.service.js';
import { TenantContextService } from '../infrastructure/database/tenant-context.service.js';
import { S3ObjectStorageAdapter } from '../infrastructure/storage/s3-object-storage.adapter.js';
import { AuditLogService } from '../modules/audit-governance/audit-log.service.js';
import { AudioVerifierService } from '../modules/media/audio-verifier.service.js';

/**
 * Standalone Audio Verification Worker Entrypoint.
 * Runs as an independent, non-root process/container with no HTTP server exposed.
 * Polls workspace verification jobs via PostgreSQL FOR UPDATE SKIP LOCKED with
 * lease heartbeats, exponential backoff retries, and dead-letter handling.
 */
async function bootstrapMediaWorker() {
  const mediaConfig = loadMediaConfig();
  const prisma = new PrismaService();
  await prisma.$connect();

  const tenantContext = new TenantContextService(prisma);
  const storage = new S3ObjectStorageAdapter(mediaConfig);
  const auditLog = new AuditLogService(prisma);
  const verifier = new AudioVerifierService(tenantContext, storage, mediaConfig, auditLog);
  const workerId = `media-worker-${hostname()}-${process.pid}`;

  let shuttingDown = false;
  const shutdown = () => {
    shuttingDown = true;
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  const pollIntervalMs = Number(process.env.MEDIA_WORKER_POLL_MS ?? 2000);
  console.log(JSON.stringify({ event: 'media_worker.started', workerId, pollIntervalMs }));

  while (!shuttingDown) {
    try {
      // Discover workspaces with pending verification work (RLS-aware per-workspace claim)
      const activeWorkspaces = await prisma.workspace.findMany({
        where: { status: 'ACTIVE' },
        select: { id: true },
        take: 100,
      });

      let processedAny = false;
      for (const ws of activeWorkspaces) {
        if (shuttingDown) break;
        const result = await verifier.claimAndProcessJob({
          workspaceId: ws.id,
          workerId,
        });
        if (result) {
          processedAny = true;
        }
      }

      if (!processedAny && !shuttingDown) {
        await new Promise((r) => setTimeout(r, pollIntervalMs));
      }
    } catch (err) {
          console.error(
        JSON.stringify({
          event: 'media_worker.poll_error',
          workerId,
          error: err instanceof Error ? err.message : 'unknown',
        }),
      );
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
  }

  await prisma.$disconnect();
  console.log(JSON.stringify({ event: 'media_worker.stopped', workerId }));
}

void bootstrapMediaWorker();
