import { WorkspaceMemberRole } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/infrastructure/database/prisma.service.js';
import { TenantContextService } from '../src/infrastructure/database/tenant-context.service.js';

const APP_DB_URL =
  process.env.DATABASE_URL ??
  'postgresql://mis_app:CHANGE_ME_APP_LOCAL_DEV@localhost:5432/music_intelligence_studio?schema=public';

const MIGRATOR_DB_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://mis_migrator:CHANGE_ME_MIGRATOR_LOCAL_DEV@localhost:5432/music_intelligence_studio?schema=public';

describe('PostgreSQL Multi-Tenant RLS Isolation (Separate DB Roles)', () => {
  // Single-connection pool intentionally used to prove pooled connections never leak tenant context
  const appPrisma = new PrismaService({ connectionString: APP_DB_URL, maxPoolSize: 1 });
  const migratorPrisma = new PrismaService({ connectionString: MIGRATOR_DB_URL, maxPoolSize: 2 });
  const tenantContext = new TenantContextService(appPrisma);

  const runSuffix = randomUUID().slice(0, 8);
  let userAId: string;
  let userBId: string;
  let workspaceAId: string;
  let workspaceBId: string;
  let projectAId: string;
  let projectBId: string;
  let mediaBId: string;

  beforeAll(async () => {
    await appPrisma.$connect();
    await migratorPrisma.$connect();

    const userA = await appPrisma.user.create({
      data: { email: `rls-user-a-${runSuffix}@example.com` },
    });
    const userB = await appPrisma.user.create({
      data: { email: `rls-user-b-${runSuffix}@example.com` },
    });
    userAId = userA.id;
    userBId = userB.id;

    const wsA = await appPrisma.workspace.create({
      data: {
        name: `Workspace A ${runSuffix}`,
        slug: `ws-a-${runSuffix}`,
        ownerUserId: userAId,
        members: { create: { userId: userAId, role: WorkspaceMemberRole.OWNER } },
      },
    });
    const wsB = await appPrisma.workspace.create({
      data: {
        name: `Workspace B ${runSuffix}`,
        slug: `ws-b-${runSuffix}`,
        ownerUserId: userBId,
        members: { create: { userId: userBId, role: WorkspaceMemberRole.OWNER } },
      },
    });
    workspaceAId = wsA.id;
    workspaceBId = wsB.id;

    const projA = await tenantContext.runAsWorkspaceMember(
      userAId,
      workspaceAId,
      [WorkspaceMemberRole.OWNER],
      (tx) =>
        tx.project.create({
          data: {
            workspaceId: workspaceAId,
            title: 'Nocturne Op. 9 No. 2 (Tenant A)',
            createdByUserId: userAId,
          },
        }),
    );
    projectAId = projA.id;

    const projB = await tenantContext.runAsWorkspaceMember(
      userBId,
      workspaceBId,
      [WorkspaceMemberRole.OWNER],
      async (tx) => {
        const project = await tx.project.create({
          data: {
            workspaceId: workspaceBId,
            title: 'Clair de Lune (Tenant B)',
            createdByUserId: userBId,
          },
        });
        const media = await tx.mediaAsset.create({
          data: {
            workspaceId: workspaceBId,
            uploadedByUserId: userBId,
            storageBucket: 'mis-media-private-dev',
            storageKey: `ws-${workspaceBId}/test-${runSuffix}.wav`,
            originalFilename: 'clair.wav',
            mimeType: 'audio/wav',
            byteSize: 1024n,
            sha256Hex: 'a'.repeat(64),
            status: 'VERIFIED',
            verifiedAt: new Date(),
          },
        });
        mediaBId = media.id;
        return project;
      },
    );
    projectBId = projB.id;
  });

  afterAll(async () => {
    // Cleanup via verified workspace transactions then top-level records
    await tenantContext.runForBackgroundJob(
      { workspaceId: workspaceAId, jobId: 'cleanup-a', workerName: 'test' },
      async (tx) => {
        await tx.project.deleteMany({ where: { workspaceId: workspaceAId } });
      },
    );
    await tenantContext.runForBackgroundJob(
      { workspaceId: workspaceBId, jobId: 'cleanup-b', workerName: 'test' },
      async (tx) => {
        await tx.mediaAsset.deleteMany({ where: { workspaceId: workspaceBId } });
        await tx.project.deleteMany({ where: { workspaceId: workspaceBId } });
      },
    );
    await appPrisma.workspace.deleteMany({ where: { id: { in: [workspaceAId, workspaceBId] } } });
    await appPrisma.user.deleteMany({ where: { id: { in: [userAId, userBId] } } });

    await appPrisma.onModuleDestroy();
    await migratorPrisma.onModuleDestroy();
  });

  it('1. Workspace A can access its own projects', async () => {
    const projects = await tenantContext.runAsWorkspaceMember(
      userAId,
      workspaceAId,
      [WorkspaceMemberRole.OWNER],
      (tx) => tx.project.findMany(),
    );

    expect(projects.map((p) => p.id)).toContain(projectAId);
    expect(projects.every((p) => p.workspaceId === workspaceAId)).toBe(true);
  });

  it('2. Workspace B can access its own projects', async () => {
    const projects = await tenantContext.runAsWorkspaceMember(
      userBId,
      workspaceBId,
      [WorkspaceMemberRole.OWNER],
      (tx) => tx.project.findMany(),
    );

    expect(projects.map((p) => p.id)).toContain(projectBId);
    expect(projects.every((p) => p.workspaceId === workspaceBId)).toBe(true);
  });

  it('3. Workspace A cannot read Workspace B projects (even by explicit ID)', async () => {
    const leaked = await tenantContext.runAsWorkspaceMember(
      userAId,
      workspaceAId,
      [WorkspaceMemberRole.OWNER],
      (tx) => tx.project.findUnique({ where: { id: projectBId } }),
    );

    expect(leaked).toBeNull();
  });

  it('4. Workspace A cannot update Workspace B projects', async () => {
    const updated = await tenantContext.runAsWorkspaceMember(
      userAId,
      workspaceAId,
      [WorkspaceMemberRole.OWNER],
      (tx) =>
        tx.project.updateMany({
          where: { id: projectBId },
          data: { title: 'TAMPERED BY TENANT A' },
        }),
    );

    expect(updated.count).toBe(0);

    const verifiedB = await tenantContext.runAsWorkspaceMember(
      userBId,
      workspaceBId,
      [WorkspaceMemberRole.OWNER],
      (tx) => tx.project.findUniqueOrThrow({ where: { id: projectBId } }),
    );
    expect(verifiedB.title).toBe('Clair de Lune (Tenant B)');
  });

  it('5. Workspace A cannot delete Workspace B projects', async () => {
    const deleted = await tenantContext.runAsWorkspaceMember(
      userAId,
      workspaceAId,
      [WorkspaceMemberRole.OWNER],
      (tx) => tx.project.deleteMany({ where: { id: projectBId } }),
    );

    expect(deleted.count).toBe(0);

    const stillExists = await tenantContext.runAsWorkspaceMember(
      userBId,
      workspaceBId,
      [WorkspaceMemberRole.OWNER],
      (tx) => tx.project.findUnique({ where: { id: projectBId } }),
    );
    expect(stillExists).not.toBeNull();
  });

  it('6. Request with missing tenant context is denied (0 rows visible, insert rejected)', async () => {
    const visibleWithoutContext = await appPrisma.project.findMany();
    expect(visibleWithoutContext).toHaveLength(0);

    await expect(
      appPrisma.project.create({
        data: {
          workspaceId: workspaceAId,
          title: 'Unauthorized Insert Without Tenant Context',
          createdByUserId: userAId,
        },
      }),
    ).rejects.toThrow(/row-level security policy/i);
  });

  it('7. Connection pooling (maxPoolSize=1) does not leak tenant context across transactions', async () => {
    // First transaction sets Workspace A context on the single pooled connection
    const firstRead = await tenantContext.runAsWorkspaceMember(
      userAId,
      workspaceAId,
      [WorkspaceMemberRole.OWNER],
      (tx) => tx.project.findMany(),
    );
    expect(firstRead.length).toBeGreaterThanOrEqual(1);

    // Immediately reuse the SAME pooled connection without tenant context -> must see 0 rows
    const afterCommitRead = await appPrisma.project.findMany();
    expect(afterCommitRead).toHaveLength(0);

    // Next transaction on SAME connection for Workspace B -> sees ONLY Workspace B
    const secondRead = await tenantContext.runAsWorkspaceMember(
      userBId,
      workspaceBId,
      [WorkspaceMemberRole.OWNER],
      (tx) => tx.project.findMany(),
    );
    expect(secondRead.every((p) => p.workspaceId === workspaceBId)).toBe(true);
    expect(secondRead.some((p) => p.id === projectAId)).toBe(false);
  });

  it('8. Application role (mis_app) is non-superuser, NOBYPASSRLS, does not own protected tables, and cannot disable RLS', async () => {
    const roleRows = await appPrisma.$queryRaw<
      Array<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>
    >`
      SELECT rolname, rolsuper, rolbypassrls
      FROM pg_roles
      WHERE rolname = current_user
    `;

    expect(roleRows).toHaveLength(1);
    expect(roleRows[0]!.rolname).toBe('mis_app');
    expect(roleRows[0]!.rolsuper).toBe(false);
    expect(roleRows[0]!.rolbypassrls).toBe(false);

    const ownershipRows = await appPrisma.$queryRaw<
      Array<{ tablename: string; tableowner: string; rowsecurity: boolean }>
    >`
      SELECT tablename, tableowner, rowsecurity
      FROM pg_tables
      WHERE schemaname = 'public' AND tablename = 'projects'
    `;

    expect(ownershipRows[0]!.tableowner).toBe('mis_migrator');
    expect(ownershipRows[0]!.tableowner).not.toBe('mis_app');
    expect(ownershipRows[0]!.rowsecurity).toBe(true);

    // Attempting SET row_security = off as mis_app must fail when querying an RLS table
    await expect(
      appPrisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL row_security = off');
        return tx.project.findMany();
      }),
    ).rejects.toThrow(/row-level security/i);
  });

  it('9. Cross-tenant foreign-key relationships are rejected by PostgreSQL', async () => {
    // Even if Workspace A tries to link its own project to Workspace B's media asset,
    // composite FK (media_asset_id, workspace_id) -> media_assets(id, workspace_id) rejects it.
    await expect(
      tenantContext.runAsWorkspaceMember(
        userAId,
        workspaceAId,
        [WorkspaceMemberRole.OWNER],
        (tx) =>
          tx.projectSource.create({
            data: {
              workspaceId: workspaceAId,
              projectId: projectAId,
              mediaAssetId: mediaBId,
              label: 'Cross-tenant hijack attempt',
            },
          }),
      ),
    ).rejects.toThrow(/foreign key constraint/i);

    // Even as table owner (migrator), cross-tenant FK between Workspace A score and Workspace B project is rejected
    await expect(
      migratorPrisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${workspaceAId}, true)`;
        return tx.score.create({
          data: {
            workspaceId: workspaceAId,
            projectId: projectBId,
            title: 'Cross-tenant score hijack',
          },
        });
      }),
    ).rejects.toThrow(/foreign key constraint/i);
  });

  it('10. Background jobs establish the correct tenant context and cannot access other tenants', async () => {
    const jobVisibleProjects = await tenantContext.runForBackgroundJob(
      {
        workspaceId: workspaceAId,
        jobId: randomUUID(),
        workerName: 'transcription-worker',
      },
      (tx) => tx.project.findMany(),
    );

    expect(jobVisibleProjects.map((p) => p.id)).toContain(projectAId);
    expect(jobVisibleProjects.map((p) => p.id)).not.toContain(projectBId);
  });

  it('11. Server-side membership check blocks User A from establishing Workspace B tenant context', async () => {
    await expect(
      tenantContext.runAsWorkspaceMember(
        userAId,
        workspaceBId,
        [WorkspaceMemberRole.OWNER, WorkspaceMemberRole.EDITOR, WorkspaceMemberRole.VIEWER],
        (tx) => tx.project.findMany(),
      ),
    ).rejects.toThrow(/Workspace membership not found/i);
  });
});
