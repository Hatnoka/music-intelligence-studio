import {
  CreditTransactionType,
  LedgerAccountSide,
  LedgerDirection,
  ScoreRevisionSource,
  SnapshotStorageMode,
  WorkspaceMemberRole,
} from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/infrastructure/database/prisma.service.js';
import { TenantContextService } from '../src/infrastructure/database/tenant-context.service.js';
import { OutboxService } from '../src/infrastructure/outbox/outbox.service.js';
import { CreditLedgerService } from '../src/modules/billing-credits/credit-ledger.service.js';
import { ScoreRevisionStorageService } from '../src/modules/music/score-revision-storage.service.js';

const APP_DB_URL =
  process.env.DATABASE_URL ??
  'postgresql://mis_app:CHANGE_ME_APP_LOCAL_DEV@localhost:5432/music_intelligence_studio?schema=public';

describe('Credit Ledger Integrity, Outbox Atomicity, and Immutable Revisions', () => {
  const prisma = new PrismaService({ connectionString: APP_DB_URL, maxPoolSize: 4 });
  const tenantContext = new TenantContextService(prisma);
  const creditLedger = new CreditLedgerService();
  const outbox = new OutboxService(prisma);
  const revisionStorage = new ScoreRevisionStorageService();

  const runSuffix = randomUUID().slice(0, 8);
  let userId: string;
  let workspaceId: string;
  let creditAccountId: string;
  let projectId: string;
  let scoreId: string;

  beforeAll(async () => {
    await prisma.$connect();

    const user = await prisma.user.create({
      data: { email: `ledger-test-${runSuffix}@example.com` },
    });
    userId = user.id;

    const workspace = await prisma.workspace.create({
      data: {
        name: `Ledger Workspace ${runSuffix}`,
        slug: `ledger-ws-${runSuffix}`,
        ownerUserId: userId,
        members: { create: { userId, role: WorkspaceMemberRole.OWNER } },
      },
    });
    workspaceId = workspace.id;

    await tenantContext.runAsWorkspaceMember(
      userId,
      workspaceId,
      [WorkspaceMemberRole.OWNER],
      async (tx) => {
        const account = await tx.creditAccount.create({
          data: { workspaceId },
        });
        creditAccountId = account.id;

        const project = await tx.project.create({
          data: {
            workspaceId,
            title: 'Sonata No. 14',
            createdByUserId: userId,
          },
        });
        projectId = project.id;

        const score = await tx.score.create({
          data: {
            workspaceId,
            projectId,
            title: 'Moonlight Sonata Mvt 1',
          },
        });
        scoreId = score.id;
      },
    );
  });

  afterAll(async () => {
    await prisma.outboxEvent.deleteMany({ where: { workspaceId } });
    await prisma.paymentWebhookEvent.deleteMany({
      where: { providerEventId: { startsWith: `evt_${runSuffix}` } },
    });
    await prisma.onModuleDestroy();
  });

  it('Double-entry grant updates balance projection atomically, reconciles with ledger sum, and enforces idempotency', async () => {
    const idempotencyKey = `grant-${runSuffix}-1`;
    const refId = randomUUID();

    const first = await tenantContext.runAsWorkspaceMember(
      userId,
      workspaceId,
      [WorkspaceMemberRole.OWNER],
      (tx) =>
        creditLedger.creditWorkspace(tx, {
          workspaceId,
          creditAccountId,
          amount: 1000n,
          transactionType: CreditTransactionType.GRANT,
          contraAccountKey: 'SYSTEM_ISSUANCE',
          referenceType: 'SUBSCRIPTION',
          referenceId: refId,
          idempotencyKey,
          reason: 'Monthly Pro plan grant',
          actorUserId: userId,
        }),
    );

    expect(first.alreadyProcessed).toBe(false);

    // Replaying the same idempotencyKey must be a no-op
    const replay = await tenantContext.runAsWorkspaceMember(
      userId,
      workspaceId,
      [WorkspaceMemberRole.OWNER],
      (tx) =>
        creditLedger.creditWorkspace(tx, {
          workspaceId,
          creditAccountId,
          amount: 1000n,
          transactionType: CreditTransactionType.GRANT,
          contraAccountKey: 'SYSTEM_ISSUANCE',
          referenceType: 'SUBSCRIPTION',
          referenceId: refId,
          idempotencyKey,
        }),
    );

    expect(replay.alreadyProcessed).toBe(true);
    expect(replay.journalId).toBe(first.journalId);

    const reconciled = await tenantContext.runAsWorkspaceMember(
      userId,
      workspaceId,
      [WorkspaceMemberRole.OWNER],
      (tx) => creditLedger.getReconciledBalance(tx, creditAccountId),
    );

    expect(reconciled.postedBalance).toBe(1000n);
    expect(reconciled.reservedBalance).toBe(0n);
    expect(reconciled.availableBalance).toBe(1000n);
    expect(reconciled.ledgerSum).toBe(1000n);
    expect(reconciled.isReconciled).toBe(true);
  });

  it('Rejects unbalanced single-leg ledger inserts at PostgreSQL COMMIT', async () => {
    await expect(
      tenantContext.runAsWorkspaceMember(
        userId,
        workspaceId,
        [WorkspaceMemberRole.OWNER],
        (tx) =>
          tx.creditTransaction.create({
            data: {
              journalId: randomUUID(),
              workspaceId,
              creditAccountId,
              accountSide: LedgerAccountSide.WORKSPACE,
              direction: LedgerDirection.CREDIT,
              transactionType: CreditTransactionType.GRANT,
              amount: 500n,
              referenceType: 'UNBALANCED_TEST',
              referenceId: randomUUID(),
              idempotencyKey: `unbalanced-${runSuffix}`,
            },
          }),
      ),
    ).rejects.toThrow(/Unbalanced double-entry credit journal/i);
  });

  it('Blocks direct balance manipulation on credit_accounts and append-only mutations on credit_transactions', async () => {
    await expect(
      tenantContext.runAsWorkspaceMember(
        userId,
        workspaceId,
        [WorkspaceMemberRole.OWNER],
        (tx) =>
          tx.creditAccount.update({
            where: { id: creditAccountId },
            data: { postedBalance: 999_999n },
          }),
      ),
    ).rejects.toThrow(/Direct balance manipulation on credit_accounts is prohibited/i);

    await expect(
      tenantContext.runAsWorkspaceMember(
        userId,
        workspaceId,
        [WorkspaceMemberRole.OWNER],
        (tx) =>
          tx.creditTransaction.updateMany({
            where: { creditAccountId },
            data: { reason: 'tampered' },
          }),
      ),
    ).rejects.toThrow(/permission denied|append-only/i);
  });

  it('Supports credit reservation -> capture, release, refund, and rejects overdraft reservations', async () => {
    const jobRef1 = randomUUID();
    const jobRef2 = randomUUID();

    // Reserve 300 credits (available: 1000 -> 700)
    const { reservation: res1 } = await tenantContext.runAsWorkspaceMember(
      userId,
      workspaceId,
      [WorkspaceMemberRole.OWNER],
      (tx) =>
        creditLedger.reserveCredits(tx, {
          workspaceId,
          creditAccountId,
          amount: 300n,
          referenceType: 'TRANSCRIPTION_JOB',
          referenceId: jobRef1,
          idempotencyKey: `res-${runSuffix}-1`,
          expiresAt: new Date(Date.now() + 3_600_000),
        }),
    );

    // Overdraft attempt (800 > 700 available) must fail DB check constraint
    await expect(
      tenantContext.runAsWorkspaceMember(
        userId,
        workspaceId,
        [WorkspaceMemberRole.OWNER],
        (tx) =>
          creditLedger.reserveCredits(tx, {
            workspaceId,
            creditAccountId,
            amount: 800n,
            referenceType: 'TRANSCRIPTION_JOB',
            referenceId: randomUUID(),
            idempotencyKey: `res-${runSuffix}-overdraft`,
            expiresAt: new Date(Date.now() + 3_600_000),
          }),
      ),
    ).rejects.toThrow(/chk_credit_accounts_available_nonneg/i);

    // Capture res1 -> postedBalance: 700, reservedBalance: 0
    await tenantContext.runAsWorkspaceMember(
      userId,
      workspaceId,
      [WorkspaceMemberRole.OWNER],
      (tx) =>
        creditLedger.captureReservation(tx, {
          workspaceId,
          reservationId: res1.id,
          idempotencyKey: `cap-${runSuffix}-1`,
          actorUserId: userId,
        }),
    );

    // Reserve 200 and then Release -> postedBalance: 700, reservedBalance: 0
    const { reservation: res2 } = await tenantContext.runAsWorkspaceMember(
      userId,
      workspaceId,
      [WorkspaceMemberRole.OWNER],
      (tx) =>
        creditLedger.reserveCredits(tx, {
          workspaceId,
          creditAccountId,
          amount: 200n,
          referenceType: 'TRANSCRIPTION_JOB',
          referenceId: jobRef2,
          idempotencyKey: `res-${runSuffix}-2`,
          expiresAt: new Date(Date.now() + 3_600_000),
        }),
    );

    await tenantContext.runAsWorkspaceMember(
      userId,
      workspaceId,
      [WorkspaceMemberRole.OWNER],
      (tx) => creditLedger.releaseReservation(tx, res2.id),
    );

    // Refund 100 credits -> postedBalance: 800
    await tenantContext.runAsWorkspaceMember(
      userId,
      workspaceId,
      [WorkspaceMemberRole.OWNER],
      (tx) =>
        creditLedger.creditWorkspace(tx, {
          workspaceId,
          creditAccountId,
          amount: 100n,
          transactionType: CreditTransactionType.REFUND,
          contraAccountKey: 'SYSTEM_REFUND_CLEARING',
          referenceType: 'TRANSCRIPTION_JOB',
          referenceId: jobRef1,
          idempotencyKey: `refund-${runSuffix}-1`,
          reason: 'Partial refund',
          actorUserId: userId,
        }),
    );

    const finalBalance = await tenantContext.runAsWorkspaceMember(
      userId,
      workspaceId,
      [WorkspaceMemberRole.OWNER],
      (tx) => creditLedger.getReconciledBalance(tx, creditAccountId),
    );

    expect(finalBalance.postedBalance).toBe(800n);
    expect(finalBalance.reservedBalance).toBe(0n);
    expect(finalBalance.availableBalance).toBe(800n);
    expect(finalBalance.ledgerSum).toBe(800n);
    expect(finalBalance.isReconciled).toBe(true);
  });

  it('Prevents duplicate payment webhook processing via unique (provider, provider_event_id)', async () => {
    const providerEventId = `evt_${runSuffix}_paid`;

    await prisma.paymentWebhookEvent.create({
      data: {
        provider: 'stripe',
        providerEventId,
        eventType: 'invoice.paid',
        signatureVerified: true,
        payloadJson: { id: providerEventId },
      },
    });

    await expect(
      prisma.paymentWebhookEvent.create({
        data: {
          provider: 'stripe',
          providerEventId,
          eventType: 'invoice.paid',
          signatureVerified: true,
          payloadJson: { id: providerEventId },
        },
      }),
    ).rejects.toThrow(/Unique constraint/i);
  });

  it('Transactional Outbox rolls back atomically on business failure and claims/publishes on commit', async () => {
    const failedAggregateId = randomUUID();

    // 1. Rollback atomicity test
    await expect(
      tenantContext.runAsWorkspaceMember(
        userId,
        workspaceId,
        [WorkspaceMemberRole.OWNER],
        async (tx) => {
          await outbox.enqueue(tx, {
            workspaceId,
            aggregateId: failedAggregateId,
            aggregateType: 'TRANSCRIPTION_JOB',
            eventType: 'transcription.requested',
            payload: { test: 'should-rollback' },
          });
          throw new Error('Simulated downstream DB failure');
        },
      ),
    ).rejects.toThrow('Simulated downstream DB failure');

    const rolledBackRows = await prisma.outboxEvent.findMany({
      where: { aggregateId: failedAggregateId },
    });
    expect(rolledBackRows).toHaveLength(0);

    // 2. Commit + claim + publish test
    const committedAggregateId = randomUUID();
    const createdEvent = await tenantContext.runAsWorkspaceMember(
      userId,
      workspaceId,
      [WorkspaceMemberRole.OWNER],
      (tx) =>
        outbox.enqueue(tx, {
          workspaceId,
          aggregateId: committedAggregateId,
          aggregateType: 'TRANSCRIPTION_JOB',
          eventType: 'transcription.requested',
          payload: { jobId: committedAggregateId },
        }),
    );

    const claimed = await outbox.claimPendingBatch(10);
    expect(claimed.some((e) => e.id === createdEvent.id)).toBe(true);

    const published = await outbox.markPublished(createdEvent.id);
    expect(published.status).toBe('PUBLISHED');
    expect(published.publishedAt).not.toBeNull();
  });

  it('Stores hybrid immutable Music IR revisions and blocks updates to published revisions', async () => {
    // 1. Small snapshot -> INLINE_POSTGRES
    const rev1 = await tenantContext.runAsWorkspaceMember(
      userId,
      workspaceId,
      [WorkspaceMemberRole.OWNER],
      (tx) =>
        revisionStorage.createImmutableRevision(
          tx,
          {
            workspaceId,
            scoreId,
            revisionNumber: 1,
            authorUserId: userId,
            source: ScoreRevisionSource.AI_TRANSCRIPTION,
            irSchemaVersion: '1.0.0',
            snapshotPayload: { schemaVersion: '1.0.0', ppq: 480, notes: [{ pitch: 60 }] },
            changeSummary: 'Initial piano transcription',
          },
          4096,
        ),
    );

    expect(rev1.storageMode).toBe(SnapshotStorageMode.INLINE_POSTGRES);
    expect(rev1.contentChecksumSha256).toHaveLength(64);
    expect(rev1.snapshotStorageKey).toBeNull();

    // 2. Snapshot exceeding configurable threshold -> OBJECT_STORAGE
    const rev2 = await tenantContext.runAsWorkspaceMember(
      userId,
      workspaceId,
      [WorkspaceMemberRole.OWNER],
      (tx) =>
        revisionStorage.createImmutableRevision(
          tx,
          {
            workspaceId,
            scoreId,
            revisionNumber: 2,
            parentRevisionId: rev1.id,
            authorUserId: userId,
            source: ScoreRevisionSource.USER_EDIT,
            irSchemaVersion: '1.0.0',
            snapshotPayload: { schemaVersion: '1.0.0', data: 'x'.repeat(256) },
            externalStorage: {
              bucket: 'mis-revisions-private-dev',
              key: `ws-${workspaceId}/scores/${scoreId}/rev-2.json`,
            },
            changeSummary: 'Large score edit stored in object storage',
          },
          64, // Configurable threshold passed explicitly
        ),
    );

    expect(rev2.storageMode).toBe(SnapshotStorageMode.OBJECT_STORAGE);
    expect(rev2.snapshotStorageKey).toContain('rev-2.json');
    expect(rev2.parentRevisionId).toBe(rev1.id);

    // 3. Published revision cannot be overwritten
    await expect(
      tenantContext.runAsWorkspaceMember(
        userId,
        workspaceId,
        [WorkspaceMemberRole.OWNER],
        (tx) =>
          tx.scoreRevision.update({
            where: { id: rev1.id },
            data: { changeSummary: 'Tampered revision' },
          }),
      ),
    ).rejects.toThrow(/permission denied|append-only/i);
  });
});
