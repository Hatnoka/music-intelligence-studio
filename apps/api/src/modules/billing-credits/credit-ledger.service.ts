import { BadRequestException, Injectable } from '@nestjs/common';
import {
  CreditReservation,
  CreditTransactionType,
  LedgerAccountSide,
  LedgerDirection,
  Prisma,
} from '@prisma/client';
import { randomUUID } from 'node:crypto';

export interface PostCreditMovementInput {
  workspaceId: string;
  creditAccountId: string;
  amount: bigint;
  transactionType: CreditTransactionType;
  contraAccountKey: string;
  referenceType: string;
  referenceId: string;
  idempotencyKey: string;
  reason?: string;
  actorUserId?: string;
}

export interface ReserveCreditsInput {
  workspaceId: string;
  creditAccountId: string;
  amount: bigint;
  referenceType: string;
  referenceId: string;
  idempotencyKey: string;
  expiresAt: Date;
}

export interface ReconciledBalance {
  postedBalance: bigint;
  reservedBalance: bigint;
  availableBalance: bigint;
  ledgerSum: bigint;
  isReconciled: boolean;
}

function assertPositiveAmount(amount: bigint): void {
  if (amount <= 0n) {
    throw new BadRequestException('Credit movement amount must be strictly positive.');
  }
}

@Injectable()
export class CreditLedgerService {
  /**
   * Appends a balanced double-entry journal crediting the workspace account
   * and debiting the corresponding system contra account (e.g., SYSTEM_ISSUANCE,
   * SYSTEM_PURCHASE_CLEARING, SYSTEM_REFUND_CLEARING).
   *
   * Idempotent by `idempotencyKey`.
   */
  async creditWorkspace(
    tx: Prisma.TransactionClient,
    input: PostCreditMovementInput,
  ): Promise<{ journalId: string; alreadyProcessed: boolean }> {
    assertPositiveAmount(input.amount);

    const existing = await tx.creditTransaction.findUnique({
      where: {
        idempotencyKey_accountSide: {
          idempotencyKey: input.idempotencyKey,
          accountSide: LedgerAccountSide.WORKSPACE,
        },
      },
      select: { journalId: true },
    });

    if (existing) {
      return { journalId: existing.journalId, alreadyProcessed: true };
    }

    const journalId = randomUUID();

    await tx.creditTransaction.createMany({
      data: [
        {
          journalId,
          workspaceId: input.workspaceId,
          creditAccountId: input.creditAccountId,
          accountSide: LedgerAccountSide.WORKSPACE,
          contraAccountKey: null,
          direction: LedgerDirection.CREDIT,
          transactionType: input.transactionType,
          amount: input.amount,
          referenceType: input.referenceType,
          referenceId: input.referenceId,
          idempotencyKey: input.idempotencyKey,
          reason: input.reason ?? null,
          actorUserId: input.actorUserId ?? null,
        },
        {
          journalId,
          workspaceId: input.workspaceId,
          creditAccountId: input.creditAccountId,
          accountSide: LedgerAccountSide.SYSTEM_CONTRA,
          contraAccountKey: input.contraAccountKey,
          direction: LedgerDirection.DEBIT,
          transactionType: input.transactionType,
          amount: input.amount,
          referenceType: input.referenceType,
          referenceId: input.referenceId,
          idempotencyKey: input.idempotencyKey,
          reason: input.reason ?? null,
          actorUserId: input.actorUserId ?? null,
        },
      ],
    });

    return { journalId, alreadyProcessed: false };
  }

  /**
   * Reserves credits atomically. Database trigger updates `credit_accounts.reserved_balance`
   * and enforces `posted_balance - reserved_balance >= 0`.
   */
  async reserveCredits(
    tx: Prisma.TransactionClient,
    input: ReserveCreditsInput,
  ): Promise<{ reservation: CreditReservation; alreadyExists: boolean }> {
    assertPositiveAmount(input.amount);

    const existing = await tx.creditReservation.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
    });

    if (existing) {
      return { reservation: existing, alreadyExists: true };
    }

    const reservation = await tx.creditReservation.create({
      data: {
        workspaceId: input.workspaceId,
        creditAccountId: input.creditAccountId,
        amount: input.amount,
        status: 'RESERVED',
        referenceType: input.referenceType,
        referenceId: input.referenceId,
        idempotencyKey: input.idempotencyKey,
        expiresAt: input.expiresAt,
      },
    });

    return { reservation, alreadyExists: false };
  }

  /**
   * Captures a RESERVED credit hold: transitions reservation to CAPTURED
   * (releasing `reserved_balance`) and appends a balanced double-entry DEBIT
   * against the workspace account (crediting `SYSTEM_USAGE_REVENUE`).
   */
  async captureReservation(
    tx: Prisma.TransactionClient,
    params: {
      workspaceId: string;
      reservationId: string;
      idempotencyKey: string;
      actorUserId?: string;
    },
  ): Promise<{ journalId: string; alreadyProcessed: boolean }> {
    const existingLedger = await tx.creditTransaction.findUnique({
      where: {
        idempotencyKey_accountSide: {
          idempotencyKey: params.idempotencyKey,
          accountSide: LedgerAccountSide.WORKSPACE,
        },
      },
      select: { journalId: true },
    });

    if (existingLedger) {
      return { journalId: existingLedger.journalId, alreadyProcessed: true };
    }

    const reservation = await tx.creditReservation.update({
      where: { id: params.reservationId },
      data: {
        status: 'CAPTURED',
        settledAt: new Date(),
      },
    });

    const journalId = randomUUID();

    await tx.creditTransaction.createMany({
      data: [
        {
          journalId,
          workspaceId: params.workspaceId,
          creditAccountId: reservation.creditAccountId,
          accountSide: LedgerAccountSide.WORKSPACE,
          contraAccountKey: null,
          direction: LedgerDirection.DEBIT,
          transactionType: CreditTransactionType.CAPTURE,
          amount: reservation.amount,
          referenceType: reservation.referenceType,
          referenceId: reservation.referenceId,
          idempotencyKey: params.idempotencyKey,
          reason: `Capture reservation ${reservation.id}`,
          actorUserId: params.actorUserId ?? null,
        },
        {
          journalId,
          workspaceId: params.workspaceId,
          creditAccountId: reservation.creditAccountId,
          accountSide: LedgerAccountSide.SYSTEM_CONTRA,
          contraAccountKey: 'SYSTEM_USAGE_REVENUE',
          direction: LedgerDirection.CREDIT,
          transactionType: CreditTransactionType.CAPTURE,
          amount: reservation.amount,
          referenceType: reservation.referenceType,
          referenceId: reservation.referenceId,
          idempotencyKey: params.idempotencyKey,
          reason: `Capture reservation ${reservation.id}`,
          actorUserId: params.actorUserId ?? null,
        },
      ],
    });

    return { journalId, alreadyProcessed: false };
  }

  /**
   * Releases a RESERVED hold back to available balance without posting a ledger debit.
   */
  async releaseReservation(
    tx: Prisma.TransactionClient,
    reservationId: string,
  ): Promise<CreditReservation> {
    return tx.creditReservation.update({
      where: { id: reservationId },
      data: {
        status: 'RELEASED',
        settledAt: new Date(),
      },
    });
  }

  /**
   * Reconciles the projected `credit_accounts.posted_balance` against the
   * authoritative append-only `credit_transactions` ledger sum.
   */
  async getReconciledBalance(
    tx: Prisma.TransactionClient,
    creditAccountId: string,
  ): Promise<ReconciledBalance> {
    const account = await tx.creditAccount.findUniqueOrThrow({
      where: { id: creditAccountId },
      select: { postedBalance: true, reservedBalance: true },
    });

    const rows = await tx.$queryRaw<Array<{ ledger_sum: string | bigint | null }>>`
      SELECT COALESCE(
        SUM(CASE WHEN direction = 'CREDIT' THEN amount ELSE -amount END),
        0
      )::BIGINT AS ledger_sum
      FROM credit_transactions
      WHERE credit_account_id = ${creditAccountId}::uuid
        AND account_side = 'WORKSPACE'
    `;

    const ledgerSum = BigInt(rows[0]?.ledger_sum ?? 0);

    return {
      postedBalance: account.postedBalance,
      reservedBalance: account.reservedBalance,
      availableBalance: account.postedBalance - account.reservedBalance,
      ledgerSum,
      isReconciled: account.postedBalance === ledgerSum,
    };
  }
}
