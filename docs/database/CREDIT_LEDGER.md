# Double-Entry Credit Ledger Architecture — Music Intelligence Studio

**Status:** Implemented & Verified via Live PostgreSQL Integration Tests  
**Implementation:** [credit-ledger.service.ts](file:///d:/music/apps/api/src/modules/billing-credits/credit-ledger.service.ts) & [Migration 0002](file:///d:/music/apps/api/prisma/migrations/20261215000002_rls_ledger_immutability_constraints/migration.sql)

---

## 1. Accounting Model

Every credit movement is recorded in **`credit_transactions`** as a **balanced double-entry journal** sharing a single `journal_id` (UUID) with at least two legs:
- **Workspace Leg (`account_side = 'WORKSPACE'`)**: Debits or credits the workspace's `credit_account_id`.
- **System Contra Leg (`account_side = 'SYSTEM_CONTRA'`)**: Offsets the exact same `amount` against a named contra account (`SYSTEM_ISSUANCE`, `SYSTEM_PURCHASE_CLEARING`, `SYSTEM_USAGE_REVENUE`, `SYSTEM_REFUND_CLEARING`, `SYSTEM_ADMIN_ADJUSTMENT`, `SYSTEM_EXPIRATION`).

### Database-Enforced Invariants
1. **Balanced Journal Constraint (`DEFERRABLE INITIALLY DEFERRED`):** At `COMMIT`, PostgreSQL trigger `trg_credit_transactions_balanced_journal` asserts `COUNT(*) >= 2` and `SUM(CASE WHEN direction = 'CREDIT' THEN amount ELSE -amount END) = 0` for every `journal_id`. Single-leg or unbalanced entries roll back the entire transaction.
2. **Append-Only Ledger:** `trg_credit_transactions_append_only` rejects all `UPDATE` and `DELETE` statements on `credit_transactions`, reinforced by `REVOKE UPDATE, DELETE ON credit_transactions FROM mis_app`.
3. **No Direct Balance Manipulation:** `credit_accounts` maintains `posted_balance` and `reserved_balance` as **trigger-maintained projections** only. `trg_credit_accounts_guard_balance` rejects any direct `UPDATE` to balance columns outside the internal ledger/reservation triggers.
4. **Non-Negative & No-Overdraft Constraints:**
   - `CHECK (posted_balance >= 0)`
   - `CHECK (reserved_balance >= 0)`
   - `CHECK (posted_balance - reserved_balance >= 0)` (`available_balance` can never drop below zero).
5. **Strict Monetary Precision:** Monetary payment amounts (`plans`, `payment_transactions`) use PostgreSQL `NUMERIC(19, 4)`. Credit units use `BIGINT` (`CHECK (amount > 0)`). Floating point is never used.
6. **Idempotency & Webhook Deduplication:**
   - `credit_transactions`: `UNIQUE(idempotency_key, account_side)`
   - `credit_reservations`: `UNIQUE(idempotency_key)`
   - `payment_transactions`: `UNIQUE(provider, provider_transaction_id)` and `UNIQUE(idempotency_key)`
   - `payment_webhook_events`: `UNIQUE(provider, provider_event_id)`

---

## 2. Reservation -> Capture / Release / Refund Lifecycle

```mermaid
stateDiagram-v2
    [*] --> RESERVED: reserveCredits() (+reserved_balance)
    RESERVED --> CAPTURED: captureReservation() (-reserved_balance, DEBIT WORKSPACE / CREDIT SYSTEM_USAGE_REVENUE)
    RESERVED --> RELEASED: releaseReservation() (-reserved_balance)
    RESERVED --> EXPIRED: expiration sweep (-reserved_balance)
    CAPTURED --> [*]
    RELEASED --> [*]
    EXPIRED --> [*]
```

- **Refunds** never mutate or delete prior `CAPTURE` rows; they append a new balanced `REFUND` journal (`CREDIT WORKSPACE` / `DEBIT SYSTEM_REFUND_CLEARING`) with a new idempotency key.
- **Reconciliation:** `CreditLedgerService.getReconciledBalance()` verifies `credit_accounts.posted_balance === SUM(CREDIT - DEBIT)` over `credit_transactions` where `account_side = 'WORKSPACE'`. This assertion also runs during isolated backup restore drills.
- **Server-Only Pricing:** The frontend never supplies credit balances, unit prices, or transaction amounts; all credit calculations are computed server-side from authoritative `plans` and usage metering rules.
