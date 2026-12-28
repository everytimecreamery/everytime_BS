-- =============================================================================
-- EVERYTIME CREAMERY — CONFIRMED HOT CHOCOLATE CATALOG VARIANTS (MIGRATION 14)
-- Migration: 20261201000014_hot_chocolate_variants.sql
--
-- Owner-Confirmed Option B Configuration:
--   Preserve both existing Hot Chocolate products as distinct menu_items:
--     1. hot-choc-classic  ("Classic Thick Hot Chocolate")
--     2. hot-choc-hazelnut ("Hazelnut Hot Chocolate")
--
--   Configure exactly two active menu_variants for each product:
--     - Small: 7900 paise (₹79)
--     - Large: 14900 paise (₹149)
--
-- Expected Initial State (per local DB diagnostic):
--   - Both products exist in public.menu_items under category_id = 'hot_chocolate'
--     with zero existing rows in public.menu_variants.
--   - All safety checks for pre-existing variants, duplicate labels, and
--     canonical variant ID collisions are retained for staging/production safety.
--
-- Schema vs. Data Scope:
--   - Existing application schema (DDL): Zero structural schema alterations
--     (no columns, constraints, indexes, triggers, or RLS policies added or
--     changed) on public.menu_items, public.menu_variants, public.categories,
--     public.orders, or public.order_items.
--   - Internal rollback state (DDL): Creates two minimal, RLS-enabled,
--     non-API-exposed snapshot tables in the private schema
--     (private.migration_14_menu_item_backups and
--     private.migration_14_menu_variant_backups) solely to capture exact
--     pre-/post-migration state so rollback can:
--       (a) restore exact pre-migration menu_items pricing & interaction_type,
--       (b) restore pre-existing variants archived or updated by Migration 14
--           without touching variants that were already archived beforehand,
--       (c) detect and preserve post-migration owner changes without overwriting.
--     Rollback drops these snapshot tables automatically once cleanly restored.
--   - Catalog records modified (DML): Updates only base_price_paise,
--     interaction_type, and (when changed) updated_at on the two existing
--     Hot Chocolate rows in public.menu_items, and inserts/updates/soft-archives
--     rows in public.menu_variants strictly for those two products.
--   - Unrelated records untouched: Never modifies unrelated menu_items,
--     unrelated menu_variants, public.categories, public.orders, or
--     public.order_items.
--
-- Safety & Idempotency Guarantees:
--   - Does NOT delete, merge, rename, or recreate either Hot Chocolate
--     menu_items row.
--   - Preserves is_available, is_archived, is_premium, is_frequent,
--     portion_grams, description, name, and updated_by on both products.
--   - Concurrency- and collision-safe canonical ID allocation: serializes
--     concurrent runs with a transaction advisory lock and inserts via an atomic
--     INSERT ... ON CONFLICT (id) DO NOTHING RETURNING id retry loop so
--     concurrent inserts cannot cause a unique_violation failure or overwrite
--     another product's variant; falls back deterministically to
--     <canonical>-m14[-N] when the canonical ID is already occupied.
--   - Fully idempotent: re-running when already converged performs zero row
--     writes, never churns updated_at, and preserves the original pre-migration
--     snapshot via ON CONFLICT DO NOTHING.
--   - Soft-deletion only: never issues hard DELETE against catalog tables.
--   - All prices are strictly integer paise (BIGINT).
-- =============================================================================

DO $$
DECLARE
    v_item_ids CONSTANT TEXT[] := ARRAY['hot-choc-classic', 'hot-choc-hazelnut'];
    v_small_label CONSTANT TEXT := 'Small';
    v_large_label CONSTANT TEXT := 'Large';
    v_small_price_paise CONSTANT BIGINT := 7900;
    v_large_price_paise CONSTANT BIGINT := 14900;
    v_target_interaction_type CONSTANT TEXT := 'hot_chocolate_options';

    v_now CONSTANT TIMESTAMPTZ := pg_catalog.now();
    v_item_id TEXT;
    v_item public.menu_items%ROWTYPE;
    v_snapshotted_variant_count INT;

    v_slot_idx INT;
    v_target_label TEXT;
    v_target_price BIGINT;
    v_canonical_id TEXT;
    v_exclude_id TEXT;

    v_existing_variant public.menu_variants%ROWTYPE;
    v_found BOOLEAN;
    v_candidate_id TEXT;
    v_inserted_id TEXT;
    v_suffix INT;

    v_kept_small_id TEXT;
    v_kept_large_id TEXT;
    v_extra_variant public.menu_variants%ROWTYPE;

    v_active_count INT;
    v_small_match_count INT;
    v_large_match_count INT;
BEGIN
    -- Serialize concurrent executions of Migration 14 and Rollback 14
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtext('migration_14_hot_chocolate_variants')
    );

    -- -------------------------------------------------------------------------
    -- 1. Create minimal, non-API-exposed private snapshot tables for exact rollback
    --    (Strictly necessary because public.menu_variants has no updated_at or
    --    version history to distinguish pre-existing archived variants from
    --    variants archived by Migration 14, or to detect post-migration edits.)
    -- -------------------------------------------------------------------------
    CREATE SCHEMA IF NOT EXISTS private;
    REVOKE ALL ON SCHEMA private FROM PUBLIC;

    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON SCHEMA private FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON SCHEMA private FROM authenticated';
    END IF;

    CREATE TABLE IF NOT EXISTS private.migration_14_menu_item_backups (
        menu_item_id TEXT PRIMARY KEY
            CHECK (menu_item_id IN ('hot-choc-classic', 'hot-choc-hazelnut')),
        prev_base_price_paise BIGINT NOT NULL,
        prev_interaction_type TEXT NOT NULL,
        prev_updated_at TIMESTAMPTZ NOT NULL,
        prev_updated_by UUID,
        post_base_price_paise BIGINT NOT NULL,
        post_interaction_type TEXT NOT NULL,
        post_updated_at TIMESTAMPTZ NOT NULL,
        migrated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
    );

    CREATE TABLE IF NOT EXISTS private.migration_14_menu_variant_backups (
        variant_id TEXT PRIMARY KEY,
        menu_item_id TEXT NOT NULL
            CHECK (menu_item_id IN ('hot-choc-classic', 'hot-choc-hazelnut')),
        action TEXT NOT NULL
            CHECK (action IN ('inserted', 'updated', 'archived', 'unchanged')),
        prev_label TEXT,
        prev_price_paise BIGINT,
        prev_volume_ml INT,
        prev_is_archived BOOLEAN,
        post_label TEXT NOT NULL,
        post_price_paise BIGINT NOT NULL,
        post_volume_ml INT,
        post_is_archived BOOLEAN NOT NULL,
        migrated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
    );

    ALTER TABLE private.migration_14_menu_item_backups ENABLE ROW LEVEL SECURITY;
    ALTER TABLE private.migration_14_menu_variant_backups ENABLE ROW LEVEL SECURITY;

    REVOKE ALL ON TABLE private.migration_14_menu_item_backups FROM PUBLIC;
    REVOKE ALL ON TABLE private.migration_14_menu_variant_backups FROM PUBLIC;

    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON TABLE private.migration_14_menu_item_backups FROM anon';
        EXECUTE 'REVOKE ALL ON TABLE private.migration_14_menu_variant_backups FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON TABLE private.migration_14_menu_item_backups FROM authenticated';
        EXECUTE 'REVOKE ALL ON TABLE private.migration_14_menu_variant_backups FROM authenticated';
    END IF;

    -- -------------------------------------------------------------------------
    -- 2. Lock target menu_items and their existing menu_variants in deterministic
    --    primary-key order to prevent concurrent owner-portal races or deadlocks
    -- -------------------------------------------------------------------------
    PERFORM 1
    FROM public.menu_items
    WHERE id = ANY (v_item_ids)
    ORDER BY id ASC
    FOR UPDATE;

    PERFORM 1
    FROM public.menu_variants
    WHERE menu_item_id = ANY (v_item_ids)
    ORDER BY id ASC
    FOR UPDATE;

    -- Verify both existing Hot Chocolate products exist (never recreate or rename)
    FOREACH v_item_id IN ARRAY v_item_ids
    LOOP
        IF NOT EXISTS (
            SELECT 1
            FROM public.menu_items
            WHERE id = v_item_id
              AND category_id = 'hot_chocolate'
        ) THEN
            RAISE EXCEPTION
                'Migration 14 aborted: Expected existing hot_chocolate product "%" was not found.',
                v_item_id;
        END IF;
    END LOOP;

    -- -------------------------------------------------------------------------
    -- 3. Snapshot pre-migration state, update menu_items, and configure variants
    -- -------------------------------------------------------------------------
    FOREACH v_item_id IN ARRAY v_item_ids
    LOOP
        SELECT *
        INTO v_item
        FROM public.menu_items
        WHERE id = v_item_id
          AND category_id = 'hot_chocolate';

        -- 3A. Capture immutable original menu_items snapshot (first run only)
        INSERT INTO private.migration_14_menu_item_backups (
            menu_item_id,
            prev_base_price_paise,
            prev_interaction_type,
            prev_updated_at,
            prev_updated_by,
            post_base_price_paise,
            post_interaction_type,
            post_updated_at,
            migrated_at
        ) VALUES (
            v_item.id,
            v_item.base_price_paise,
            v_item.interaction_type,
            v_item.updated_at,
            v_item.updated_by,
            v_item.base_price_paise,
            v_item.interaction_type,
            v_item.updated_at,
            v_now
        )
        ON CONFLICT (menu_item_id) DO NOTHING;

        -- 3B. Capture immutable snapshot of ALL pre-existing variants for this item
        --     (including already-archived ones) before any variant mutations occur
        INSERT INTO private.migration_14_menu_variant_backups (
            variant_id,
            menu_item_id,
            action,
            prev_label,
            prev_price_paise,
            prev_volume_ml,
            prev_is_archived,
            post_label,
            post_price_paise,
            post_volume_ml,
            post_is_archived,
            migrated_at
        )
        SELECT
            mv.id,
            mv.menu_item_id,
            'unchanged',
            mv.label,
            mv.price_paise,
            mv.volume_ml,
            mv.is_archived,
            mv.label,
            mv.price_paise,
            mv.volume_ml,
            mv.is_archived,
            v_now
        FROM public.menu_variants mv
        WHERE mv.menu_item_id = v_item_id
        ORDER BY mv.id ASC
        ON CONFLICT (variant_id) DO NOTHING;

        GET DIAGNOSTICS v_snapshotted_variant_count = ROW_COUNT;

        IF v_snapshotted_variant_count > 0 THEN
            RAISE NOTICE
                'Migration 14: Snapshotted % existing variant(s) on "%" before reconciliation.',
                v_snapshotted_variant_count, v_item_id;
        END IF;

        -- 3C. Update only base_price_paise and interaction_type when not already converged
        IF v_item.base_price_paise IS DISTINCT FROM v_small_price_paise
           OR v_item.interaction_type IS DISTINCT FROM v_target_interaction_type THEN
            UPDATE public.menu_items
            SET
                base_price_paise = v_small_price_paise,
                interaction_type = v_target_interaction_type,
                updated_at = v_now
            WHERE id = v_item_id
              AND category_id = 'hot_chocolate';

            UPDATE private.migration_14_menu_item_backups
            SET
                post_base_price_paise = v_small_price_paise,
                post_interaction_type = v_target_interaction_type,
                post_updated_at = v_now,
                migrated_at = v_now
            WHERE menu_item_id = v_item_id;
        END IF;

        -- 3D. Configure Small (7900 paise) and Large (14900 paise) idempotently
        v_kept_small_id := NULL;
        v_kept_large_id := NULL;

        FOR v_slot_idx IN 1..2
        LOOP
            IF v_slot_idx = 1 THEN
                v_target_label := v_small_label;
                v_target_price := v_small_price_paise;
                v_canonical_id := v_item_id || '-small';
                v_exclude_id := NULL;
            ELSE
                v_target_label := v_large_label;
                v_target_price := v_large_price_paise;
                v_canonical_id := v_item_id || '-large';
                v_exclude_id := v_kept_small_id;
            END IF;

            -- Priority 1: Reuse an existing ACTIVE variant on this item with matching label
            SELECT *
            INTO v_existing_variant
            FROM public.menu_variants
            WHERE menu_item_id = v_item_id
              AND is_archived = false
              AND pg_catalog.lower(pg_catalog.btrim(label)) = pg_catalog.lower(v_target_label)
              AND (v_exclude_id IS NULL OR id <> v_exclude_id)
            ORDER BY
                (id = v_canonical_id) DESC,
                (
                    id = v_canonical_id || '-m14'
                    OR pg_catalog.starts_with(id, v_canonical_id || '-m14-')
                ) DESC,
                created_at ASC,
                id ASC
            LIMIT 1;
            v_found := FOUND;

            -- Priority 2: Reuse an archived canonical or Migration-14 fallback variant
            --             on this same item with matching label (prevents row bloat
            --             across migrate -> rollback -> re-migrate cycles without
            --             resurrecting unrelated owner-archived variants)
            IF NOT v_found THEN
                SELECT *
                INTO v_existing_variant
                FROM public.menu_variants
                WHERE menu_item_id = v_item_id
                  AND is_archived = true
                  AND pg_catalog.lower(pg_catalog.btrim(label)) = pg_catalog.lower(v_target_label)
                  AND (
                      id = v_canonical_id
                      OR id = v_canonical_id || '-m14'
                      OR pg_catalog.starts_with(id, v_canonical_id || '-m14-')
                  )
                  AND (v_exclude_id IS NULL OR id <> v_exclude_id)
                ORDER BY
                    (id = v_canonical_id) DESC,
                    created_at ASC,
                    id ASC
                LIMIT 1;
                v_found := FOUND;
            END IF;

            IF v_found THEN
                -- Only write if label, price_paise, or archive state actually needs updating
                IF v_existing_variant.label IS DISTINCT FROM v_target_label
                   OR v_existing_variant.price_paise IS DISTINCT FROM v_target_price
                   OR v_existing_variant.is_archived IS DISTINCT FROM false THEN
                    UPDATE public.menu_variants
                    SET
                        label = v_target_label,
                        price_paise = v_target_price,
                        is_archived = false
                    WHERE id = v_existing_variant.id
                      AND menu_item_id = v_item_id;

                    UPDATE private.migration_14_menu_variant_backups
                    SET
                        action = CASE
                            WHEN action IN ('unchanged', 'archived') THEN 'updated'
                            ELSE action
                        END,
                        post_label = v_target_label,
                        post_price_paise = v_target_price,
                        post_volume_ml = v_existing_variant.volume_ml,
                        post_is_archived = false,
                        migrated_at = v_now
                    WHERE variant_id = v_existing_variant.id
                      AND menu_item_id = v_item_id;
                END IF;

                v_candidate_id := v_existing_variant.id;
            ELSE
                -- Priority 3: Atomically allocate canonical ID if globally free;
                --             otherwise retry with deterministic collision-safe
                --             fallback IDs (<canonical>-m14, <canonical>-m14-2, ...).
                --             Using ON CONFLICT (id) DO NOTHING RETURNING id
                --             eliminates TOCTOU races under concurrent inserts
                --             and guarantees another product's variant is never
                --             overwritten.
                v_candidate_id := v_canonical_id;
                v_inserted_id := NULL;
                v_suffix := 1;

                LOOP
                    v_inserted_id := NULL;

                    INSERT INTO public.menu_variants (
                        id,
                        menu_item_id,
                        label,
                        price_paise,
                        volume_ml,
                        is_archived
                    ) VALUES (
                        v_candidate_id,
                        v_item_id,
                        v_target_label,
                        v_target_price,
                        NULL,
                        false
                    )
                    ON CONFLICT (id) DO NOTHING
                    RETURNING id INTO v_inserted_id;

                    EXIT WHEN FOUND AND v_inserted_id IS NOT NULL;

                    IF v_suffix > 1000 THEN
                        RAISE EXCEPTION
                            'Migration 14 aborted: Unable to allocate a collision-free variant ID for item "%" after % attempts (base canonical ID "%").',
                            v_item_id, v_suffix - 1, v_canonical_id;
                    END IF;

                    IF v_suffix = 1 THEN
                        v_candidate_id := v_canonical_id || '-m14';
                    ELSE
                        v_candidate_id := v_canonical_id || '-m14-' || v_suffix::TEXT;
                    END IF;
                    v_suffix := v_suffix + 1;
                END LOOP;

                v_candidate_id := v_inserted_id;

                IF v_candidate_id <> v_canonical_id THEN
                    RAISE NOTICE
                        'Migration 14: Canonical variant ID "%" already exists on another record; allocated collision-safe ID "%" for item "%".',
                        v_canonical_id, v_candidate_id, v_item_id;
                END IF;

                INSERT INTO private.migration_14_menu_variant_backups (
                    variant_id,
                    menu_item_id,
                    action,
                    prev_label,
                    prev_price_paise,
                    prev_volume_ml,
                    prev_is_archived,
                    post_label,
                    post_price_paise,
                    post_volume_ml,
                    post_is_archived,
                    migrated_at
                ) VALUES (
                    v_candidate_id,
                    v_item_id,
                    'inserted',
                    NULL,
                    NULL,
                    NULL,
                    NULL,
                    v_target_label,
                    v_target_price,
                    NULL,
                    false,
                    v_now
                )
                ON CONFLICT (variant_id) DO NOTHING;
            END IF;

            IF v_slot_idx = 1 THEN
                v_kept_small_id := v_candidate_id;
            ELSE
                v_kept_large_id := v_candidate_id;
            END IF;
        END LOOP;

        -- 3E. Soft-archive any duplicate or unexpected active variants strictly on this item
        FOR v_extra_variant IN
            SELECT *
            FROM public.menu_variants
            WHERE menu_item_id = v_item_id
              AND is_archived = false
              AND id NOT IN (v_kept_small_id, v_kept_large_id)
            ORDER BY id ASC
        LOOP
            UPDATE public.menu_variants
            SET is_archived = true
            WHERE id = v_extra_variant.id
              AND menu_item_id = v_item_id;

            UPDATE private.migration_14_menu_variant_backups
            SET
                action = CASE
                    WHEN action = 'unchanged' THEN 'archived'
                    ELSE action
                END,
                post_is_archived = true,
                migrated_at = v_now
            WHERE variant_id = v_extra_variant.id
              AND menu_item_id = v_item_id;
        END LOOP;
    END LOOP;

    -- -------------------------------------------------------------------------
    -- 4. Post-migration invariant verification (atomic abort on any mismatch)
    -- -------------------------------------------------------------------------
    FOREACH v_item_id IN ARRAY v_item_ids
    LOOP
        IF NOT EXISTS (
            SELECT 1
            FROM public.menu_items
            WHERE id = v_item_id
              AND category_id = 'hot_chocolate'
              AND base_price_paise = v_small_price_paise
              AND interaction_type = v_target_interaction_type
        ) THEN
            RAISE EXCEPTION
                'Migration 14 verification failed: Product "%" did not converge to base_price_paise = % and interaction_type = "%".',
                v_item_id, v_small_price_paise, v_target_interaction_type;
        END IF;

        SELECT
            pg_catalog.count(*)::INT,
            pg_catalog.count(*) FILTER (
                WHERE label = v_small_label AND price_paise = v_small_price_paise
            )::INT,
            pg_catalog.count(*) FILTER (
                WHERE label = v_large_label AND price_paise = v_large_price_paise
            )::INT
        INTO
            v_active_count,
            v_small_match_count,
            v_large_match_count
        FROM public.menu_variants
        WHERE menu_item_id = v_item_id
          AND is_archived = false;

        IF v_active_count <> 2 OR v_small_match_count <> 1 OR v_large_match_count <> 1 THEN
            RAISE EXCEPTION
                'Migration 14 verification failed: Product "%" expected exactly 2 active variants (Small=% paise, Large=% paise), found total=%, small=%, large=%.',
                v_item_id, v_small_price_paise, v_large_price_paise,
                v_active_count, v_small_match_count, v_large_match_count;
        END IF;
    END LOOP;
END $$;
