-- =============================================================================
-- Migration 0002: Constraints, Append-Only Triggers, Double-Entry Ledger,
-- Immutability Guards, Role Grants, and PostgreSQL Row-Level Security (RLS)
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. DOMAIN CHECK CONSTRAINTS
-- -----------------------------------------------------------------------------

ALTER TABLE media_assets
  ADD CONSTRAINT chk_media_assets_byte_size_nonneg CHECK (byte_size >= 0),
  ADD CONSTRAINT chk_media_assets_duration_nonneg CHECK (duration_ms IS NULL OR duration_ms >= 0),
  ADD CONSTRAINT chk_media_assets_sample_rate_pos CHECK (sample_rate_hz IS NULL OR sample_rate_hz > 0),
  ADD CONSTRAINT chk_media_assets_channels_pos CHECK (channels IS NULL OR channels > 0);

ALTER TABLE media_upload_sessions
  ADD CONSTRAINT chk_media_upload_sessions_size_nonneg CHECK (expected_byte_size >= 0);

ALTER TABLE score_revisions
  ADD CONSTRAINT chk_score_revisions_rev_pos CHECK (revision_number >= 1),
  ADD CONSTRAINT chk_score_revisions_byte_size_nonneg CHECK (snapshot_byte_size >= 0),
  ADD CONSTRAINT chk_score_revisions_hybrid_storage CHECK (
    (storage_mode = 'INLINE_POSTGRES' AND snapshot_inline_json IS NOT NULL AND snapshot_storage_key IS NULL)
    OR
    (storage_mode = 'OBJECT_STORAGE' AND snapshot_storage_bucket IS NOT NULL AND snapshot_storage_key IS NOT NULL)
  );

ALTER TABLE score_metadata
  ADD CONSTRAINT chk_score_metadata_ppq_pos CHECK (ppq > 0),
  ADD CONSTRAINT chk_score_metadata_tempo_pos CHECK (initial_tempo_bpm > 0),
  ADD CONSTRAINT chk_score_metadata_time_sig_pos CHECK (initial_time_num > 0 AND initial_time_den > 0);

ALTER TABLE measures
  ADD CONSTRAINT chk_measures_number_pos CHECK (measure_number >= 1),
  ADD CONSTRAINT chk_measures_start_nonneg CHECK (start_tick >= 0),
  ADD CONSTRAINT chk_measures_duration_pos CHECK (duration_ticks > 0);

ALTER TABLE notes
  ADD CONSTRAINT chk_notes_midi_pitch_range CHECK (midi_pitch BETWEEN 0 AND 127),
  ADD CONSTRAINT chk_notes_velocity_range CHECK (velocity BETWEEN 1 AND 127),
  ADD CONSTRAINT chk_notes_start_nonneg CHECK (start_tick >= 0),
  ADD CONSTRAINT chk_notes_duration_pos CHECK (duration_ticks > 0),
  ADD CONSTRAINT chk_notes_staff_pos CHECK (staff_number >= 1),
  ADD CONSTRAINT chk_notes_voice_pos CHECK (voice_number >= 1);

ALTER TABLE transcription_jobs
  ADD CONSTRAINT chk_transcription_jobs_progress_range CHECK (progress_pct BETWEEN 0 AND 100),
  ADD CONSTRAINT chk_transcription_jobs_est_credits_nonneg CHECK (estimated_credits >= 0),
  ADD CONSTRAINT chk_transcription_jobs_final_credits_nonneg CHECK (final_credits IS NULL OR final_credits >= 0),
  ADD CONSTRAINT chk_transcription_jobs_attempts_nonneg CHECK (attempt_count >= 0);

ALTER TABLE plans
  ADD CONSTRAINT chk_plans_price_monthly_nonneg CHECK (price_monthly >= 0),
  ADD CONSTRAINT chk_plans_price_yearly_nonneg CHECK (price_yearly >= 0),
  ADD CONSTRAINT chk_plans_monthly_grant_nonneg CHECK (monthly_credit_grant >= 0),
  ADD CONSTRAINT chk_plans_max_seats_pos CHECK (max_team_seats >= 1),
  ADD CONSTRAINT chk_plans_max_upload_pos CHECK (max_upload_mb > 0),
  ADD CONSTRAINT chk_plans_max_duration_pos CHECK (max_audio_duration_sec > 0);

ALTER TABLE credit_accounts
  ADD CONSTRAINT chk_credit_accounts_posted_nonneg CHECK (posted_balance >= 0),
  ADD CONSTRAINT chk_credit_accounts_reserved_nonneg CHECK (reserved_balance >= 0),
  ADD CONSTRAINT chk_credit_accounts_available_nonneg CHECK (posted_balance - reserved_balance >= 0);

ALTER TABLE credit_transactions
  ADD CONSTRAINT chk_credit_transactions_amount_pos CHECK (amount > 0),
  ADD CONSTRAINT chk_credit_transactions_contra_side CHECK (
    (account_side = 'WORKSPACE' AND contra_account_key IS NULL)
    OR
    (account_side = 'SYSTEM_CONTRA' AND contra_account_key IS NOT NULL)
  );

ALTER TABLE credit_reservations
  ADD CONSTRAINT chk_credit_reservations_amount_pos CHECK (amount > 0);

ALTER TABLE payment_transactions
  ADD CONSTRAINT chk_payment_transactions_amount_pos CHECK (amount > 0);

ALTER TABLE outbox_events
  ADD CONSTRAINT chk_outbox_events_retry_nonneg CHECK (retry_count >= 0);

-- Partial index for fast Transactional Outbox relay polling (FOR UPDATE SKIP LOCKED)
CREATE INDEX idx_outbox_events_unpublished_poll
  ON outbox_events (available_at ASC, created_at ASC)
  WHERE status = 'UNPUBLISHED';

-- -----------------------------------------------------------------------------
-- 2. APPEND-ONLY & IMMUTABILITY TRIGGERS
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION mis_prevent_append_only_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Table % is append-only; % operations are prohibited.', TG_TABLE_NAME, TG_OP
    USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_credit_transactions_append_only
  BEFORE UPDATE OR DELETE ON credit_transactions
  FOR EACH ROW EXECUTE FUNCTION mis_prevent_append_only_mutation();

CREATE TRIGGER trg_audit_logs_append_only
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION mis_prevent_append_only_mutation();

CREATE TRIGGER trg_score_revisions_immutable
  BEFORE UPDATE ON score_revisions
  FOR EACH ROW EXECUTE FUNCTION mis_prevent_append_only_mutation();

-- -----------------------------------------------------------------------------
-- 3. DOUBLE-ENTRY CREDIT LEDGER & PROJECTION INTEGRITY TRIGGERS
-- -----------------------------------------------------------------------------

-- Block direct balance mutations on credit_accounts outside internal ledger triggers
CREATE OR REPLACE FUNCTION mis_guard_credit_account_balance_update()
RETURNS TRIGGER AS $$
BEGIN
  IF (NEW.posted_balance IS DISTINCT FROM OLD.posted_balance
      OR NEW.reserved_balance IS DISTINCT FROM OLD.reserved_balance)
     AND current_setting('app.ledger_internal_mutation', true) IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'Direct balance manipulation on credit_accounts is prohibited. Post a balanced credit_transactions journal or credit_reservations entry instead.'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_credit_accounts_guard_balance
  BEFORE UPDATE ON credit_accounts
  FOR EACH ROW EXECUTE FUNCTION mis_guard_credit_account_balance_update();

-- Maintain posted_balance projection atomically when a WORKSPACE ledger entry is appended
CREATE OR REPLACE FUNCTION mis_sync_posted_balance_on_credit_tx()
RETURNS TRIGGER AS $$
DECLARE
  v_delta BIGINT;
BEGIN
  IF NEW.account_side = 'WORKSPACE' THEN
    v_delta := CASE WHEN NEW.direction = 'CREDIT' THEN NEW.amount ELSE -NEW.amount END;

    PERFORM set_config('app.ledger_internal_mutation', 'true', true);

    UPDATE credit_accounts
       SET posted_balance = posted_balance + v_delta,
           version = version + 1,
           updated_at = NOW()
     WHERE id = NEW.credit_account_id
       AND workspace_id = NEW.workspace_id;

    PERFORM set_config('app.ledger_internal_mutation', 'false', true);
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_credit_transactions_sync_balance
  AFTER INSERT ON credit_transactions
  FOR EACH ROW EXECUTE FUNCTION mis_sync_posted_balance_on_credit_tx();

-- Enforce balanced double-entry journal (SUM(CREDIT) == SUM(DEBIT) and >= 2 legs) at COMMIT
CREATE OR REPLACE FUNCTION mis_verify_double_entry_journal()
RETURNS TRIGGER AS $$
DECLARE
  v_net BIGINT;
  v_count INTEGER;
BEGIN
  SELECT
    COALESCE(SUM(CASE WHEN direction = 'CREDIT' THEN amount ELSE -amount END), 0),
    COUNT(*)
  INTO v_net, v_count
  FROM credit_transactions
  WHERE journal_id = NEW.journal_id;

  IF v_count < 2 OR v_net <> 0 THEN
    RAISE EXCEPTION 'Unbalanced double-entry credit journal % (legs=%, net=%). Every journal must contain at least 2 legs summing to 0.',
      NEW.journal_id, v_count, v_net
      USING ERRCODE = '23514';
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER trg_credit_transactions_balanced_journal
  AFTER INSERT ON credit_transactions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION mis_verify_double_entry_journal();

-- Maintain reserved_balance projection atomically on credit_reservations lifecycle
CREATE OR REPLACE FUNCTION mis_validate_reservation_transition()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.amount <> OLD.amount OR NEW.credit_account_id <> OLD.credit_account_id OR NEW.workspace_id <> OLD.workspace_id THEN
    RAISE EXCEPTION 'Immutable fields on credit_reservations cannot be modified.'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.status <> 'RESERVED' THEN
    RAISE EXCEPTION 'Credit reservation % is already in terminal state % and cannot transition to %.',
      OLD.id, OLD.status, NEW.status
      USING ERRCODE = '23514';
  END IF;

  IF NEW.status NOT IN ('CAPTURED', 'RELEASED', 'EXPIRED') THEN
    RAISE EXCEPTION 'Invalid reservation state transition from % to %.', OLD.status, NEW.status
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_credit_reservations_validate_transition
  BEFORE UPDATE ON credit_reservations
  FOR EACH ROW EXECUTE FUNCTION mis_validate_reservation_transition();

CREATE OR REPLACE FUNCTION mis_sync_reserved_balance_on_insert()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.status = 'RESERVED' THEN
    PERFORM set_config('app.ledger_internal_mutation', 'true', true);

    UPDATE credit_accounts
       SET reserved_balance = reserved_balance + NEW.amount,
           version = version + 1,
           updated_at = NOW()
     WHERE id = NEW.credit_account_id
       AND workspace_id = NEW.workspace_id;

    PERFORM set_config('app.ledger_internal_mutation', 'false', true);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_credit_reservations_sync_insert
  AFTER INSERT ON credit_reservations
  FOR EACH ROW EXECUTE FUNCTION mis_sync_reserved_balance_on_insert();

CREATE OR REPLACE FUNCTION mis_sync_reserved_balance_on_settle()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD.status = 'RESERVED' AND NEW.status IN ('CAPTURED', 'RELEASED', 'EXPIRED') THEN
    PERFORM set_config('app.ledger_internal_mutation', 'true', true);

    UPDATE credit_accounts
       SET reserved_balance = reserved_balance - OLD.amount,
           version = version + 1,
           updated_at = NOW()
     WHERE id = OLD.credit_account_id
       AND workspace_id = OLD.workspace_id;

    PERFORM set_config('app.ledger_internal_mutation', 'false', true);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_credit_reservations_sync_settle
  AFTER UPDATE ON credit_reservations
  FOR EACH ROW EXECUTE FUNCTION mis_sync_reserved_balance_on_settle();

-- -----------------------------------------------------------------------------
-- 4. MULTI-TENANT ROW-LEVEL SECURITY (RLS)
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION current_tenant_workspace_id()
RETURNS UUID AS $$
DECLARE
  v_raw TEXT;
BEGIN
  v_raw := current_setting('app.current_workspace_id', true);
  IF v_raw IS NULL OR btrim(v_raw) = '' THEN
    RETURN NULL;
  END IF;
  RETURN v_raw::UUID;
EXCEPTION WHEN invalid_text_representation THEN
  RETURN NULL;
END;
$$ LANGUAGE plpgsql STABLE;

DO $$
DECLARE
  tbl TEXT;
  rls_tables TEXT[] := ARRAY[
    'workspace_invitations',
    'projects',
    'project_members',
    'media_assets',
    'media_upload_sessions',
    'project_sources',
    'scores',
    'score_revisions',
    'score_metadata',
    'tracks',
    'measures',
    'notes',
    'transcription_jobs',
    'transcription_inputs',
    'transcription_outputs',
    'job_events',
    'subscriptions',
    'credit_accounts',
    'credit_transactions',
    'credit_reservations',
    'payment_transactions'
  ];
BEGIN
  FOREACH tbl IN ARRAY rls_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON %I;', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON %I
         USING (workspace_id = current_tenant_workspace_id())
         WITH CHECK (workspace_id = current_tenant_workspace_id());',
      tbl
    );
  END LOOP;
END
$$;

-- -----------------------------------------------------------------------------
-- 5. LEAST-PRIVILEGE GRANTS FOR RUNTIME ROLE (mis_app)
-- -----------------------------------------------------------------------------

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mis_app') THEN
    GRANT USAGE ON SCHEMA public TO mis_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO mis_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO mis_app;

    -- Enforce append-only / immutability at privilege layer as defense-in-depth
    REVOKE UPDATE, DELETE ON credit_transactions FROM mis_app;
    REVOKE UPDATE, DELETE ON audit_logs FROM mis_app;
    REVOKE UPDATE, DELETE ON score_revisions FROM mis_app;

    -- Protect Prisma migration history table from runtime role
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = '_prisma_migrations') THEN
      REVOKE INSERT, UPDATE, DELETE ON _prisma_migrations FROM mis_app;
    END IF;
  END IF;
END
$$;
