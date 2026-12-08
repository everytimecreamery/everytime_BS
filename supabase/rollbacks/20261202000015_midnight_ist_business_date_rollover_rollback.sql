-- =============================================================================
-- ROLLBACK FOR MIGRATION 15: MIDNIGHT IST BUSINESS-DATE ROLLOVER
-- Rollback Script: 20261202000015_midnight_ist_business_date_rollover_rollback.sql
--
-- Scope:
--   1. Restores public.stores.business_day_cutoff_hour from
--      private.migration_15_store_cutoff_backups (or default 4 if no backup row).
--   2. Restores public.stores.business_day_cutoff_hour column default to 4.
--   3. Restores public.resolve_business_date() to the pre-Migration 15 STABLE
--      store-configured cutoff hour (default 04:00 AM IST) implementation.
--   4. Restores the four Migration 11 business-day functions modified by Migration 15
--      (public.business_day_unresolved_items(), public.open_business_day(),
--      public.get_business_day_overview(), and public.get_owner_financial_dashboard())
--      to their original Migration 11 definitions and grants, and drops the
--      Migration 15 helper public.compute_business_day_unresolved_items().
--   5. Drops private.migration_15_store_cutoff_backups once cleanly restored.
--   6. Preserves ALL historical orders, Migration 14 backup tables, and RLS/grants.
-- =============================================================================

DO $$
BEGIN
    ALTER TABLE public.stores
        ALTER COLUMN business_day_cutoff_hour SET DEFAULT 4;

    IF EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'private'
          AND table_name = 'migration_15_store_cutoff_backups'
    ) THEN
        UPDATE public.stores s
        SET business_day_cutoff_hour = b.prev_business_day_cutoff_hour
        FROM private.migration_15_store_cutoff_backups b
        WHERE s.id = b.store_id;

        DROP TABLE IF EXISTS private.migration_15_store_cutoff_backups;
    ELSE
        UPDATE public.stores
        SET business_day_cutoff_hour = 4
        WHERE business_day_cutoff_hour = 0;
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public.resolve_business_date(
    p_store_id UUID,
    p_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS DATE
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_cutoff INT;
BEGIN
    SELECT business_day_cutoff_hour INTO v_cutoff
    FROM public.stores
    WHERE id = p_store_id;

    v_cutoff := COALESCE(v_cutoff, 4);
    IF v_cutoff < 0 OR v_cutoff > 23 THEN
        v_cutoff := 4;
    END IF;

    RETURN ((COALESCE(p_at, pg_catalog.now()) AT TIME ZONE 'Asia/Kolkata')
            - pg_catalog.make_interval(hours => v_cutoff))::DATE;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.resolve_business_date(UUID, TIMESTAMPTZ) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_business_date(UUID, TIMESTAMPTZ) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- RESTORE MIGRATION 11 BUSINESS-DAY FUNCTIONS TO PRE-MIGRATION 15 DEFINITIONS
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.business_day_unresolved_items(
    p_store_id UUID,
    p_business_date DATE,
    p_financials JSONB,
    p_cash_position JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_items JSONB := '[]'::jsonb;
    v_current_date DATE;
    v_active INT;
    v_disc INT;
    v_tax_mismatch INT;
    v_total_mismatch INT;
    v_pending INT;
    v_pending_total BIGINT;
    v_cash_status TEXT;
BEGIN
    v_current_date := public.resolve_business_date(p_store_id, pg_catalog.now());
    v_active := COALESCE((p_financials->>'active_billing_sessions')::INT, 0);
    v_disc := COALESCE((p_financials->'payments'->>'discrepancy_count')::INT, 0);
    v_tax_mismatch := COALESCE((p_financials->'integrity'->>'tax_split_mismatch_count')::INT, 0);
    v_total_mismatch := COALESCE((p_financials->'integrity'->>'order_total_mismatch_count')::INT, 0);
    v_pending := COALESCE((p_financials->'delayed'->>'pending_count')::INT, 0);
    v_pending_total := COALESCE((p_financials->'delayed'->>'pending_total_paise')::BIGINT, 0);
    v_cash_status := COALESCE(p_cash_position->>'status', 'NOT_RECONCILED');

    -- Active billing can still create orders for the current business date
    IF v_active > 0 AND p_business_date >= v_current_date THEN
        v_items := v_items || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
            'code', 'ACTIVE_BILLING_SESSIONS',
            'severity', 'BLOCKING',
            'count', v_active,
            'message', 'Billing is still ON for ' || v_active || ' terminal(s). Stop billing before closing the current business day.'
        ));
    END IF;

    IF v_disc > 0 THEN
        v_items := v_items || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
            'code', 'PAYMENT_DISCREPANCIES',
            'severity', 'BLOCKING',
            'count', v_disc,
            'message', v_disc || ' completed order(s) have payment totals that do not equal the order total.'
        ));
    END IF;

    IF v_tax_mismatch > 0 OR v_total_mismatch > 0 THEN
        v_items := v_items || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
            'code', 'ORDER_TOTAL_INTEGRITY',
            'severity', 'BLOCKING',
            'count', v_tax_mismatch + v_total_mismatch,
            'message', 'Order tax split or total integrity check failed for ' || (v_tax_mismatch + v_total_mismatch) || ' order(s).'
        ));
    END IF;

    IF v_pending > 0 THEN
        v_items := v_items || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
            'code', 'PENDING_DELAYED_ORDERS',
            'severity', 'ACKNOWLEDGE',
            'count', v_pending,
            'amount_paise', v_pending_total,
            'message', v_pending || ' delayed offline order(s) are awaiting owner review and are NOT included in finalized sales. Approving them later generates an amended Z-report for this business date.'
        ));
    END IF;

    IF v_cash_status = 'NOT_RECONCILED' THEN
        v_items := v_items || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
            'code', 'CASH_NOT_RECONCILED',
            'severity', 'ACKNOWLEDGE',
            'count', 1,
            'message', 'No cash count has been recorded for this business day.'
        ));
    ELSIF v_cash_status = 'STALE' THEN
        v_items := v_items || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
            'code', 'CASH_RECONCILIATION_STALE',
            'severity', 'ACKNOWLEDGE',
            'count', 1,
            'message', 'Finalized cash sales changed after the latest cash count. Record a new cash count.'
        ));
    ELSIF v_cash_status IN ('OVER', 'SHORT') THEN
        v_items := v_items || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
            'code', 'CASH_DISCREPANCY',
            'severity', 'ACKNOWLEDGE',
            'count', 1,
            'amount_paise', COALESCE((p_cash_position->>'difference_paise')::BIGINT, 0),
            'message', 'Counted cash is ' || v_cash_status || ' by ' || pg_catalog.abs(COALESCE((p_cash_position->>'difference_paise')::BIGINT, 0)) || ' paise.'
        ));
    END IF;

    RETURN v_items;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.business_day_unresolved_items(UUID, DATE, JSONB, JSONB) FROM PUBLIC, anon, authenticated;

DROP FUNCTION IF EXISTS public.compute_business_day_unresolved_items(UUID, DATE, JSONB, JSONB, DATE);

CREATE OR REPLACE FUNCTION public.open_business_day(
    p_store_id UUID,
    p_business_date DATE DEFAULT NULL,
    p_opening_float_paise BIGINT DEFAULT 0,
    p_notes TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_profile public.profiles%ROWTYPE;
    v_current_date DATE;
    v_date DATE;
    v_existing public.business_days%ROWTYPE;
    v_day public.business_days%ROWTYPE;
    v_notes TEXT;
    v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
BEGIN
    v_profile := public.assert_active_store_owner(p_store_id);

    v_current_date := public.resolve_business_date(p_store_id, pg_catalog.now());
    v_date := COALESCE(p_business_date, v_current_date);

    IF v_date > v_current_date THEN
        RAISE EXCEPTION 'Validation error: Cannot open a future business date (%). The current business date is %.', v_date, v_current_date;
    END IF;

    IF p_opening_float_paise IS NULL OR p_opening_float_paise < 0 OR p_opening_float_paise > 100000000000 THEN
        RAISE EXCEPTION 'Validation error: Opening cash float must be a non-negative integer amount in paise.';
    END IF;

    v_notes := nullif(pg_catalog.btrim(COALESCE(p_notes, '')), '');
    IF v_notes IS NOT NULL AND pg_catalog.char_length(v_notes) > 500 THEN
        RAISE EXCEPTION 'Validation error: Notes must be 500 characters or fewer.';
    END IF;

    -- Serialize all open/close operations for this store
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('business_day_store_' || p_store_id::TEXT));

    SELECT * INTO v_existing
    FROM public.business_days
    WHERE store_id = p_store_id AND business_date = v_date
    FOR UPDATE;

    IF FOUND THEN
        RAISE EXCEPTION 'Conflict: Business day % already exists for this store with status %.', v_date, v_existing.status;
    END IF;

    SELECT * INTO v_existing
    FROM public.business_days
    WHERE store_id = p_store_id AND status = 'OPEN'
    FOR UPDATE;

    IF FOUND THEN
        RAISE EXCEPTION 'Conflict: Business day % is still OPEN. Close it before opening another business day.', v_existing.business_date;
    END IF;

    PERFORM pg_catalog.set_config('app.business_day_rpc', 'true', true);
    INSERT INTO public.business_days (
        store_id, business_date, status, opening_float_paise, opened_at, opened_by, opening_notes, created_at, updated_at
    ) VALUES (
        p_store_id, v_date, 'OPEN', p_opening_float_paise, v_now, v_profile.id, v_notes, v_now, v_now
    )
    RETURNING * INTO v_day;
    PERFORM pg_catalog.set_config('app.business_day_rpc', 'false', true);

    PERFORM public.log_business_day_event(
        v_day.id, p_store_id, 'OPENED', v_profile.id, v_notes,
        pg_catalog.jsonb_build_object(
            'business_date', v_date,
            'opening_float_paise', p_opening_float_paise,
            'resolved_current_business_date', v_current_date
        )
    );

    RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'business_day_id', v_day.id,
        'store_id', v_day.store_id,
        'business_date', v_day.business_date,
        'status', v_day.status,
        'opening_float_paise', v_day.opening_float_paise,
        'opened_at', v_day.opened_at,
        'opened_by', v_day.opened_by,
        'opened_by_name', v_profile.full_name
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.open_business_day(UUID, DATE, BIGINT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.open_business_day(UUID, DATE, BIGINT, TEXT) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_business_day_overview(
    p_store_id UUID,
    p_business_date DATE DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_profile public.profiles%ROWTYPE;
    v_current_date DATE;
    v_date DATE;
    v_day public.business_days%ROWTYPE;
    v_has_day BOOLEAN := false;
    v_open_day public.business_days%ROWTYPE;
    v_has_open BOOLEAN := false;
    v_fin JSONB;
    v_cash JSONB;
    v_items JSONB;
    v_day_json JSONB := NULL;
    v_recons JSONB := '[]'::jsonb;
    v_reports JSONB := '[]'::jsonb;
    v_events JSONB := '[]'::jsonb;
    v_corrections JSONB := '[]'::jsonb;
    v_payment_lines JSONB := '[]'::jsonb;
    v_pending JSONB := '[]'::jsonb;
    v_latest_hash TEXT := NULL;
    v_live_hash TEXT;
    v_store_name TEXT;
BEGIN
    v_profile := public.assert_active_store_owner(p_store_id);
    v_current_date := public.resolve_business_date(p_store_id, pg_catalog.now());

    SELECT * INTO v_open_day FROM public.business_days WHERE store_id = p_store_id AND status = 'OPEN';
    v_has_open := FOUND;

    v_date := COALESCE(p_business_date, CASE WHEN v_has_open THEN v_open_day.business_date ELSE v_current_date END);

    SELECT name INTO v_store_name FROM public.stores WHERE id = p_store_id;

    SELECT * INTO v_day FROM public.business_days WHERE store_id = p_store_id AND business_date = v_date;
    v_has_day := FOUND;

    v_fin := public.compute_business_day_financials(p_store_id, v_date);
    v_cash := public.business_day_cash_position(
        CASE WHEN v_has_day THEN v_day.id ELSE NULL END,
        CASE WHEN v_has_day THEN v_day.opening_float_paise ELSE 0 END,
        v_fin
    );
    v_items := public.business_day_unresolved_items(p_store_id, v_date, v_fin, v_cash);

    IF v_has_day THEN
        SELECT pg_catalog.jsonb_build_object(
            'id', v_day.id,
            'store_id', v_day.store_id,
            'business_date', v_day.business_date,
            'status', v_day.status,
            'opening_float_paise', v_day.opening_float_paise,
            'opened_at', v_day.opened_at,
            'opened_by', v_day.opened_by,
            'opened_by_name', op.full_name,
            'opening_notes', v_day.opening_notes,
            'closed_at', v_day.closed_at,
            'closed_by', v_day.closed_by,
            'closed_by_name', cp.full_name,
            'closing_notes', v_day.closing_notes,
            'close_acknowledgements', v_day.close_acknowledgements,
            'amendment_pending', v_day.amendment_pending
        ) INTO v_day_json
        FROM (SELECT 1) AS one
        LEFT JOIN public.profiles op ON op.id = v_day.opened_by
        LEFT JOIN public.profiles cp ON cp.id = v_day.closed_by;

        SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
            'id', r.id,
            'revision', r.revision,
            'opening_float_paise', r.opening_float_paise,
            'cash_sales_paise', r.cash_sales_paise,
            'authorized_payouts_paise', r.authorized_payouts_paise,
            'expected_closing_cash_paise', r.expected_closing_cash_paise,
            'counted_cash_paise', r.counted_cash_paise,
            'difference_paise', r.difference_paise,
            'status', r.status,
            'responsible_staff_member_id', r.responsible_staff_member_id,
            'responsible_staff_member_name', sm.full_name,
            'notes', r.notes,
            'reconciled_by', r.reconciled_by,
            'reconciled_by_name', rp.full_name,
            'created_at', r.created_at
        ) ORDER BY r.revision DESC), '[]'::jsonb)
        INTO v_recons
        FROM public.cash_reconciliations r
        LEFT JOIN public.staff_members sm ON sm.id = r.responsible_staff_member_id
        LEFT JOIN public.profiles rp ON rp.id = r.reconciled_by
        WHERE r.business_day_id = v_day.id;

        SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
            'id', z.id,
            'version', z.version,
            'report_type', z.report_type,
            'status', z.status,
            'generated_at', z.generated_at,
            'generated_by', z.generated_by,
            'generated_by_name', gp.full_name,
            'net_sales_paise', z.net_sales_paise,
            'total_orders', z.total_orders,
            'amendment_reason', z.amendment_reason,
            'amendment_trigger', z.amendment_trigger,
            'added_order_ids', pg_catalog.to_jsonb(z.added_order_ids),
            'previous_report_id', z.previous_report_id
        ) ORDER BY z.version ASC), '[]'::jsonb)
        INTO v_reports
        FROM public.z_reports z
        LEFT JOIN public.profiles gp ON gp.id = z.generated_by
        WHERE z.business_day_id = v_day.id;

        SELECT content_hash INTO v_latest_hash
        FROM public.z_reports
        WHERE business_day_id = v_day.id
        ORDER BY version DESC
        LIMIT 1;

        SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
            'id', e.id,
            'event_type', e.event_type,
            'actor_id', e.actor_id,
            'actor_name', ap.full_name,
            'actor_role', e.actor_role,
            'reason', e.reason,
            'metadata', e.metadata,
            'created_at', e.created_at
        ) ORDER BY e.created_at ASC), '[]'::jsonb)
        INTO v_events
        FROM public.business_day_events e
        LEFT JOIN public.profiles ap ON ap.id = e.actor_id
        WHERE e.business_day_id = v_day.id;
    END IF;

    SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'id', pc.id,
        'payment_id', pc.payment_id,
        'order_id', pc.order_id,
        'token', o.token_terminal || '-' || pg_catalog.lpad(o.token_seq::TEXT, 3, '0'),
        'previous_method', pc.previous_method,
        'new_method', pc.new_method,
        'amount_paise', pc.amount_paise,
        'reason', pc.reason,
        'corrected_by', pc.corrected_by,
        'corrected_by_name', cp.full_name,
        'created_at', pc.created_at
    ) ORDER BY pc.created_at DESC), '[]'::jsonb)
    INTO v_corrections
    FROM public.payment_corrections pc
    JOIN public.orders o ON o.id = pc.order_id
    LEFT JOIN public.profiles cp ON cp.id = pc.corrected_by
    WHERE o.store_id = p_store_id AND o.business_date = v_date;

    SELECT COALESCE(pg_catalog.jsonb_agg(line ORDER BY (line->>'completed_at') DESC), '[]'::jsonb)
    INTO v_payment_lines
    FROM (
        SELECT pg_catalog.jsonb_build_object(
            'payment_id', p.id,
            'order_id', o.id,
            'token', o.token_terminal || '-' || pg_catalog.lpad(o.token_seq::TEXT, 3, '0'),
            'method', p.method,
            'amount_paise', p.amount_paise,
            'upi_utr', p.upi_utr,
            'order_total_paise', o.total_paise,
            'completed_at', o.client_completed_at,
            'billing_session_id', o.billing_session_id,
            'delayed_offline', EXISTS (SELECT 1 FROM public.delayed_offline_orders d WHERE d.id = o.id),
            'corrected', EXISTS (SELECT 1 FROM public.payment_corrections c WHERE c.payment_id = p.id)
        ) AS line
        FROM public.payments p
        JOIN public.orders o ON o.id = p.order_id
        WHERE o.store_id = p_store_id
          AND o.business_date = v_date
          AND o.status = 'COMPLETED'
        ORDER BY o.client_completed_at DESC
        LIMIT 500
    ) AS lines;

    SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'id', d.id,
        'token', d.token_terminal || COALESCE('-' || pg_catalog.lpad(d.token_seq::TEXT, 3, '0'), ''),
        'total_paise', d.total_paise,
        'payments', d.payments,
        'server_received_at', d.server_received_at,
        'billing_session_id', d.billing_session_id
    ) ORDER BY d.server_received_at ASC), '[]'::jsonb)
    INTO v_pending
    FROM public.delayed_offline_orders d
    WHERE d.store_id = p_store_id
      AND d.business_date = v_date
      AND d.review_status = 'PENDING_REVIEW';

    v_live_hash := public.business_day_financial_fingerprint(v_fin, nullif(v_cash->>'reconciliation_id', '')::UUID);

    RETURN pg_catalog.jsonb_build_object(
        'server_now', pg_catalog.now(),
        'store_id', p_store_id,
        'store_name', v_store_name,
        'current_business_date', v_current_date,
        'business_date', v_date,
        'open_business_day', CASE WHEN v_has_open THEN pg_catalog.jsonb_build_object(
            'id', v_open_day.id, 'business_date', v_open_day.business_date, 'opened_at', v_open_day.opened_at
        ) ELSE NULL END,
        'business_day', v_day_json,
        'financials', v_fin - 'order_ids',
        'cash_position', v_cash,
        'unresolved_items', v_items,
        'cash_reconciliations', v_recons,
        'z_reports', v_reports,
        'latest_report_matches_live', CASE WHEN v_latest_hash IS NULL THEN NULL ELSE v_latest_hash = v_live_hash END,
        'events', v_events,
        'payment_corrections', v_corrections,
        'payment_lines', v_payment_lines,
        'pending_delayed_orders', v_pending
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_business_day_overview(UUID, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_business_day_overview(UUID, DATE) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_owner_financial_dashboard(p_store_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_profile public.profiles%ROWTYPE;
    v_current_date DATE;
    v_focus_date DATE;
    v_open_day public.business_days%ROWTYPE;
    v_has_open BOOLEAN := false;
    v_focus_day public.business_days%ROWTYPE;
    v_has_focus BOOLEAN := false;
    v_fin JSONB;
    v_cash JSONB;
    v_latest_report JSONB;
    v_pending_count INT;
    v_pending_total BIGINT;
    v_recent_approved JSONB;
    v_recent_rejected JSONB;
    v_recent_orders JSONB;
    v_recent_corrections JSONB;
    v_recon_discrepancies JSONB;
    v_amendments JSONB;
    v_amendment_pending INT;
BEGIN
    v_profile := public.assert_active_store_owner(p_store_id);
    v_current_date := public.resolve_business_date(p_store_id, pg_catalog.now());

    SELECT * INTO v_open_day FROM public.business_days WHERE store_id = p_store_id AND status = 'OPEN';
    v_has_open := FOUND;
    v_focus_date := CASE WHEN v_has_open THEN v_open_day.business_date ELSE v_current_date END;

    SELECT * INTO v_focus_day FROM public.business_days WHERE store_id = p_store_id AND business_date = v_focus_date;
    v_has_focus := FOUND;

    v_fin := public.compute_business_day_financials(p_store_id, v_focus_date);
    v_cash := public.business_day_cash_position(
        CASE WHEN v_has_focus THEN v_focus_day.id ELSE NULL END,
        CASE WHEN v_has_focus THEN v_focus_day.opening_float_paise ELSE 0 END,
        v_fin
    );

    SELECT pg_catalog.jsonb_build_object(
        'id', z.id, 'business_date', z.shift_date, 'version', z.version, 'report_type', z.report_type,
        'net_sales_paise', z.net_sales_paise, 'generated_at', z.generated_at,
        'amendment_pending', bd.amendment_pending,
        'matches_live', z.content_hash = public.business_day_financial_fingerprint(
            public.compute_business_day_financials(p_store_id, z.shift_date),
            (SELECT r.id FROM public.cash_reconciliations r WHERE r.business_day_id = bd.id ORDER BY r.revision DESC LIMIT 1)
        )
    )
    INTO v_latest_report
    FROM public.z_reports z
    JOIN public.business_days bd ON bd.id = z.business_day_id
    WHERE z.store_id = p_store_id
    ORDER BY z.shift_date DESC, z.version DESC
    LIMIT 1;

    SELECT COUNT(*)::INT, COALESCE(SUM(total_paise), 0)::BIGINT
    INTO v_pending_count, v_pending_total
    FROM public.delayed_offline_orders
    WHERE store_id = p_store_id AND review_status = 'PENDING_REVIEW';

    SELECT COALESCE(pg_catalog.jsonb_agg(x ORDER BY (x->>'reviewed_at') DESC), '[]'::jsonb) INTO v_recent_approved
    FROM (
        SELECT pg_catalog.jsonb_build_object(
            'id', d.id, 'token', d.token_terminal || COALESCE('-' || pg_catalog.lpad(d.token_seq::TEXT, 3, '0'), ''),
            'business_date', d.business_date, 'total_paise', d.total_paise,
            'reviewed_at', d.reviewed_at, 'reviewed_by_name', p.full_name
        ) AS x
        FROM public.delayed_offline_orders d
        LEFT JOIN public.profiles p ON p.id = d.reviewed_by
        WHERE d.store_id = p_store_id AND d.review_status = 'APPROVED'
        ORDER BY d.reviewed_at DESC
        LIMIT 5
    ) s;

    SELECT COALESCE(pg_catalog.jsonb_agg(x ORDER BY (x->>'reviewed_at') DESC), '[]'::jsonb) INTO v_recent_rejected
    FROM (
        SELECT pg_catalog.jsonb_build_object(
            'id', d.id, 'token', d.token_terminal || COALESCE('-' || pg_catalog.lpad(d.token_seq::TEXT, 3, '0'), ''),
            'business_date', d.business_date, 'total_paise', d.total_paise,
            'reviewed_at', d.reviewed_at, 'reviewed_by_name', p.full_name,
            'rejection_reason', d.rejection_reason
        ) AS x
        FROM public.delayed_offline_orders d
        LEFT JOIN public.profiles p ON p.id = d.reviewed_by
        WHERE d.store_id = p_store_id AND d.review_status = 'REJECTED'
        ORDER BY d.reviewed_at DESC
        LIMIT 5
    ) s;

    SELECT COALESCE(pg_catalog.jsonb_agg(x ORDER BY (x->>'server_received_at') DESC), '[]'::jsonb) INTO v_recent_orders
    FROM (
        SELECT pg_catalog.jsonb_build_object(
            'id', o.id,
            'token', o.token_terminal || '-' || pg_catalog.lpad(o.token_seq::TEXT, 3, '0'),
            'business_date', o.business_date,
            'total_paise', o.total_paise,
            'client_completed_at', o.client_completed_at,
            'server_received_at', o.server_received_at,
            'staff_member_name', sm.full_name,
            'methods', (SELECT pg_catalog.jsonb_agg(DISTINCT p.method) FROM public.payments p WHERE p.order_id = o.id)
        ) AS x
        FROM public.orders o
        LEFT JOIN public.staff_members sm ON sm.id = o.staff_member_id
        WHERE o.store_id = p_store_id AND o.status = 'COMPLETED'
        ORDER BY o.server_received_at DESC
        LIMIT 10
    ) s;

    SELECT COALESCE(pg_catalog.jsonb_agg(x ORDER BY (x->>'created_at') DESC), '[]'::jsonb) INTO v_recent_corrections
    FROM (
        SELECT pg_catalog.jsonb_build_object(
            'id', pc.id, 'order_id', pc.order_id,
            'token', o.token_terminal || '-' || pg_catalog.lpad(o.token_seq::TEXT, 3, '0'),
            'business_date', o.business_date,
            'previous_method', pc.previous_method, 'new_method', pc.new_method,
            'amount_paise', pc.amount_paise, 'reason', pc.reason,
            'corrected_by_name', p.full_name, 'created_at', pc.created_at
        ) AS x
        FROM public.payment_corrections pc
        JOIN public.orders o ON o.id = pc.order_id
        LEFT JOIN public.profiles p ON p.id = pc.corrected_by
        WHERE o.store_id = p_store_id
        ORDER BY pc.created_at DESC
        LIMIT 10
    ) s;

    SELECT COALESCE(pg_catalog.jsonb_agg(x ORDER BY (x->>'created_at') DESC), '[]'::jsonb) INTO v_recon_discrepancies
    FROM (
        SELECT pg_catalog.jsonb_build_object(
            'id', r.id, 'business_date', r.business_date, 'revision', r.revision,
            'status', r.status, 'difference_paise', r.difference_paise,
            'expected_closing_cash_paise', r.expected_closing_cash_paise,
            'counted_cash_paise', r.counted_cash_paise,
            'created_at', r.created_at
        ) AS x
        FROM public.cash_reconciliations r
        WHERE r.store_id = p_store_id
          AND r.status <> 'BALANCED'
          AND r.revision = (SELECT MAX(r2.revision) FROM public.cash_reconciliations r2 WHERE r2.business_day_id = r.business_day_id)
        ORDER BY r.created_at DESC
        LIMIT 5
    ) s;

    SELECT COALESCE(pg_catalog.jsonb_agg(x ORDER BY (x->>'generated_at') DESC), '[]'::jsonb) INTO v_amendments
    FROM (
        SELECT pg_catalog.jsonb_build_object(
            'id', z.id, 'business_date', z.shift_date, 'version', z.version,
            'amendment_reason', z.amendment_reason, 'amendment_trigger', z.amendment_trigger,
            'net_sales_paise', z.net_sales_paise, 'generated_at', z.generated_at,
            'difference_net_sales_paise', (z.report_data->'amendment'->'difference'->>'net_sales_paise')::BIGINT
        ) AS x
        FROM public.z_reports z
        WHERE z.store_id = p_store_id AND z.report_type = 'AMENDED'
        ORDER BY z.generated_at DESC
        LIMIT 5
    ) s;

    SELECT COUNT(*)::INT INTO v_amendment_pending
    FROM public.business_days WHERE store_id = p_store_id AND amendment_pending;

    RETURN pg_catalog.jsonb_build_object(
        'server_now', pg_catalog.now(),
        'current_business_date', v_current_date,
        'focus_business_date', v_focus_date,
        'business_day', CASE WHEN v_has_focus THEN pg_catalog.jsonb_build_object(
            'id', v_focus_day.id, 'business_date', v_focus_day.business_date, 'status', v_focus_day.status,
            'opened_at', v_focus_day.opened_at, 'closed_at', v_focus_day.closed_at
        ) ELSE NULL END,
        'open_business_day', CASE WHEN v_has_open THEN pg_catalog.jsonb_build_object(
            'id', v_open_day.id, 'business_date', v_open_day.business_date, 'opened_at', v_open_day.opened_at
        ) ELSE NULL END,
        'sales', v_fin->'sales',
        'payments', (v_fin->'payments') - 'discrepancies',
        'delayed_for_date', v_fin->'delayed',
        'active_billing_sessions', v_fin->'active_billing_sessions',
        'cash_position', v_cash,
        'latest_z_report', v_latest_report,
        'pending_delayed_count', v_pending_count,
        'pending_delayed_total_paise', v_pending_total,
        'recent_approved_delayed', v_recent_approved,
        'recent_rejected_delayed', v_recent_rejected,
        'recent_orders', v_recent_orders,
        'recent_payment_corrections', v_recent_corrections,
        'reconciliation_discrepancies', v_recon_discrepancies,
        'latest_amendments', v_amendments,
        'amendment_pending_days', v_amendment_pending
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_owner_financial_dashboard(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_owner_financial_dashboard(UUID) TO authenticated, service_role;
