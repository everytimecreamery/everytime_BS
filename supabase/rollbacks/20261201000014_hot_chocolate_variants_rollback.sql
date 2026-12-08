-- =============================================================================
-- ROLLBACK SCRIPT FOR MIGRATION 14: CONFIRMED HOT CHOCOLATE CATALOG VARIANTS
-- Target: supabase/migrations/20261201000014_hot_chocolate_variants.sql
--
-- Schema vs. Data Scope:
--   - Existing application schema (DDL): Zero structural schema alterations on
--     public.menu_items, public.menu_variants, public.categories, public.orders,
--     or public.order_items.
--   - Internal rollback state (DDL): Drops the temporary Migration 14 snapshot
--     tables in schema private (and drops schema private via RESTRICT if empty)
--     once all Hot Chocolate products have rolled back cleanly.
--   - Catalog records modified (DML): Reverts only the Hot Chocolate records in
--     public.menu_items and public.menu_variants touched by Migration 14 when
--     no post-migration pricing or variant changes exist.
--   - Unrelated records untouched: Never modifies unrelated menu_items,
--     unrelated menu_variants, public.categories, public.orders, or
--     public.order_items.
--
-- Safety & Restoration Guarantees:
--   1. Full original-state restoration (snapshot-backed):
--      - Soft-archives variants inserted by Migration 14 (canonical or
--        collision-fallback IDs; respects soft-deletion-only invariant).
--      - Restores exact original label, price_paise, volume_ml, and is_archived
--        on any pre-existing variants that Migration 14 updated or archived.
--      - Never resurrects variants that were already archived before Migration 14.
--      - Restores exact original base_price_paise and interaction_type on
--        hot-choc-classic and hot-choc-hazelnut (not hardcoded seed guesses).
--   2. Post-migration change protection (non-destructive):
--      - Unrelated columns on hot-choc-classic / hot-choc-hazelnut (is_available,
--        is_archived, is_frequent, is_premium, name, description, portion_grams,
--        updated_by) are NEVER overwritten.
--      - Before mutating a product, verifies that its category_id,
--        base_price_paise, interaction_type, and entire variant lineup still
--        match the exact post-migration snapshot (no post-migration variant
--        edits, removals, or newly added variants).
--      - If post-migration pricing or variant changes exist on one product,
--        that product is coherently skipped with a RAISE NOTICE (preventing
--        half-rolled-back menus or broken POS checkout state) and its backup
--        rows are retained for operator audit, while the other untouched
--        product still rolls back cleanly.
--   3. Clean schema hygiene & idempotency:
--      - When all products roll back cleanly, drops the temporary Migration 14
--        snapshot tables and drops the private schema if empty (RESTRICT).
--      - Re-running rollback after cleanup (or against an un-snapshotted DB)
--        uses a guarded canonical fallback that only reverts rows still in the
--        exact Migration 14 state and never overwrites post-migration edits.
--   4. Never modifies unrelated products, categories, orders, or order_items.
--   5. All prices remain strictly integer paise (BIGINT).
-- =============================================================================

DO $$
DECLARE
    v_item_ids CONSTANT TEXT[] := ARRAY['hot-choc-classic', 'hot-choc-hazelnut'];
    v_small_label CONSTANT TEXT := 'Small';
    v_large_label CONSTANT TEXT := 'Large';
    v_small_price_paise CONSTANT BIGINT := 7900;
    v_large_price_paise CONSTANT BIGINT := 14900;
    v_m14_interaction_type CONSTANT TEXT := 'hot_chocolate_options';

    v_has_item_backup BOOLEAN;
    v_has_variant_backup BOOLEAN;

    v_item_backup RECORD;
    v_var_backup RECORD;
    v_live_item public.menu_items%ROWTYPE;

    v_added_after_count INT;
    v_drifted_variants_count INT;
    v_drift_reason TEXT;
    v_skipped_items INT := 0;
    v_restored_items INT := 0;

    v_remaining_item_backups INT := 0;
    v_remaining_variant_backups INT := 0;

    -- Variables for guarded canonical fallback (when snapshot tables are absent)
    v_item_id TEXT;
    v_default_prev_price BIGINT;
    v_small_canonical_id TEXT;
    v_large_canonical_id TEXT;
    v_active_count INT;
    v_m14_small_id TEXT;
    v_m14_large_id TEXT;
BEGIN
    -- Serialize concurrent executions of Migration 14 and Rollback 14
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtext('migration_14_hot_chocolate_variants')
    );

    v_has_item_backup := pg_catalog.to_regclass('private.migration_14_menu_item_backups') IS NOT NULL;
    v_has_variant_backup := pg_catalog.to_regclass('private.migration_14_menu_variant_backups') IS NOT NULL;

    IF v_has_item_backup <> v_has_variant_backup THEN
        RAISE EXCEPTION
            'Rollback 14 aborted: Incomplete Migration 14 backup state detected (item_backups=%, variant_backups=%). Manual inspection required.',
            v_has_item_backup, v_has_variant_backup;
    END IF;

    -- Acquire locks in the same deterministic primary-key order as Migration 14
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

    -- =========================================================================
    -- PATH A: Exact snapshot-backed rollback (standard path)
    -- =========================================================================
    IF v_has_item_backup AND v_has_variant_backup THEN
        FOR v_item_backup IN EXECUTE
            'SELECT menu_item_id,
                    prev_base_price_paise,
                    prev_interaction_type,
                    prev_updated_at,
                    prev_updated_by,
                    post_base_price_paise,
                    post_interaction_type,
                    post_updated_at
             FROM private.migration_14_menu_item_backups
             ORDER BY menu_item_id ASC'
        LOOP
            v_drift_reason := NULL;

            SELECT *
            INTO v_live_item
            FROM public.menu_items
            WHERE id = v_item_backup.menu_item_id;

            IF NOT FOUND THEN
                v_drift_reason := 'menu_items row no longer exists';
            ELSIF v_live_item.category_id IS DISTINCT FROM 'hot_chocolate' THEN
                v_drift_reason := pg_catalog.format(
                    'category_id changed post-migration (expected "hot_chocolate", found "%s")',
                    v_live_item.category_id
                );
            ELSIF v_live_item.base_price_paise IS DISTINCT FROM v_item_backup.post_base_price_paise THEN
                v_drift_reason := pg_catalog.format(
                    'base_price_paise changed post-migration (expected %s paise, found %s paise)',
                    v_item_backup.post_base_price_paise, v_live_item.base_price_paise
                );
            ELSIF v_live_item.interaction_type IS DISTINCT FROM v_item_backup.post_interaction_type THEN
                v_drift_reason := pg_catalog.format(
                    'interaction_type changed post-migration (expected "%s", found "%s")',
                    v_item_backup.post_interaction_type, v_live_item.interaction_type
                );
            END IF;

            -- Check for variants added after Migration 14
            IF v_drift_reason IS NULL THEN
                EXECUTE
                    'SELECT pg_catalog.count(*)::INT
                     FROM public.menu_variants mv
                     WHERE mv.menu_item_id = $1
                       AND NOT EXISTS (
                           SELECT 1
                           FROM private.migration_14_menu_variant_backups vb
                           WHERE vb.menu_item_id = $1
                             AND vb.variant_id = mv.id
                       )'
                INTO v_added_after_count
                USING v_item_backup.menu_item_id;

                IF v_added_after_count > 0 THEN
                    v_drift_reason := pg_catalog.format(
                        '%s new variant(s) added after Migration 14',
                        v_added_after_count
                    );
                END IF;
            END IF;

            -- Check for modifications to (or unexpected deletion of) any snapshotted variant
            IF v_drift_reason IS NULL THEN
                EXECUTE
                    'SELECT pg_catalog.count(*)::INT
                     FROM private.migration_14_menu_variant_backups vb
                     LEFT JOIN public.menu_variants mv
                       ON mv.id = vb.variant_id
                      AND mv.menu_item_id = vb.menu_item_id
                     WHERE vb.menu_item_id = $1
                       AND (
                           mv.id IS NULL
                           OR mv.label IS DISTINCT FROM vb.post_label
                           OR mv.price_paise IS DISTINCT FROM vb.post_price_paise
                           OR mv.volume_ml IS DISTINCT FROM vb.post_volume_ml
                           OR mv.is_archived IS DISTINCT FROM vb.post_is_archived
                       )'
                INTO v_drifted_variants_count
                USING v_item_backup.menu_item_id;

                IF v_drifted_variants_count > 0 THEN
                    v_drift_reason := pg_catalog.format(
                        '%s variant(s) modified or removed after Migration 14',
                        v_drifted_variants_count
                    );
                END IF;
            END IF;

            -- Skip this product coherently if post-migration pricing/variant changes exist
            IF v_drift_reason IS NOT NULL THEN
                v_skipped_items := v_skipped_items + 1;
                RAISE NOTICE
                    'Rollback 14: Skipped "%" to preserve post-migration changes (%). Retained its snapshot rows in private.migration_14_* for review.',
                    v_item_backup.menu_item_id, v_drift_reason;
                CONTINUE;
            END IF;

            -- Restore variants for this untouched product
            FOR v_var_backup IN EXECUTE
                'SELECT variant_id,
                        menu_item_id,
                        action,
                        prev_label,
                        prev_price_paise,
                        prev_volume_ml,
                        prev_is_archived
                 FROM private.migration_14_menu_variant_backups
                 WHERE menu_item_id = $1
                 ORDER BY variant_id ASC'
                USING v_item_backup.menu_item_id
            LOOP
                IF v_var_backup.action = 'inserted' THEN
                    -- Soft-delete only: archive variants created by Migration 14
                    UPDATE public.menu_variants
                    SET is_archived = true
                    WHERE id = v_var_backup.variant_id
                      AND menu_item_id = v_var_backup.menu_item_id
                      AND is_archived = false;
                ELSIF v_var_backup.action IN ('updated', 'archived') THEN
                    -- Fully restore pre-existing variant attributes & active status
                    UPDATE public.menu_variants
                    SET
                        label = v_var_backup.prev_label,
                        price_paise = v_var_backup.prev_price_paise,
                        volume_ml = v_var_backup.prev_volume_ml,
                        is_archived = v_var_backup.prev_is_archived
                    WHERE id = v_var_backup.variant_id
                      AND menu_item_id = v_var_backup.menu_item_id;
                END IF;
                -- action = 'unchanged' is intentionally left untouched
            END LOOP;

            -- Restore only base_price_paise and interaction_type on menu_items;
            -- preserve all unrelated columns (is_available, is_archived,
            -- is_frequent, is_premium, name, description, portion_grams, updated_by).
            -- Restore prev_updated_at when the row was otherwise untouched since
            -- Migration 14; otherwise advance updated_at to now() so post-migration
            -- unrelated column edits do not get backdated.
            IF v_live_item.base_price_paise IS DISTINCT FROM v_item_backup.prev_base_price_paise
               OR v_live_item.interaction_type IS DISTINCT FROM v_item_backup.prev_interaction_type THEN
                UPDATE public.menu_items
                SET
                    base_price_paise = v_item_backup.prev_base_price_paise,
                    interaction_type = v_item_backup.prev_interaction_type,
                    updated_at = CASE
                        WHEN updated_at IS NOT DISTINCT FROM v_item_backup.post_updated_at
                        THEN v_item_backup.prev_updated_at
                        ELSE pg_catalog.now()
                    END
                WHERE id = v_item_backup.menu_item_id
                  AND category_id = 'hot_chocolate';
            END IF;

            -- Remove snapshot rows for this cleanly restored product
            EXECUTE 'DELETE FROM private.migration_14_menu_variant_backups WHERE menu_item_id = $1'
            USING v_item_backup.menu_item_id;

            EXECUTE 'DELETE FROM private.migration_14_menu_item_backups WHERE menu_item_id = $1'
            USING v_item_backup.menu_item_id;

            v_restored_items := v_restored_items + 1;
        END LOOP;

        -- Drop snapshot tables only when no skipped products remain
        EXECUTE 'SELECT pg_catalog.count(*)::INT FROM private.migration_14_menu_item_backups'
        INTO v_remaining_item_backups;

        EXECUTE 'SELECT pg_catalog.count(*)::INT FROM private.migration_14_menu_variant_backups'
        INTO v_remaining_variant_backups;

        IF v_remaining_item_backups = 0 AND v_remaining_variant_backups = 0 THEN
            DROP TABLE IF EXISTS private.migration_14_menu_variant_backups;
            DROP TABLE IF EXISTS private.migration_14_menu_item_backups;

            BEGIN
                DROP SCHEMA private RESTRICT;
            EXCEPTION
                WHEN dependent_objects_still_exist OR invalid_schema_name THEN
                    NULL;
            END;

            RAISE NOTICE
                'Rollback 14 completed cleanly: restored % Hot Chocolate product(s) and cleaned up Migration 14 snapshot tables.',
                v_restored_items;
        ELSE
            RAISE NOTICE
                'Rollback 14 partially completed: restored % product(s), skipped % product(s) with post-migration changes. Snapshot tables retained for remaining skipped product(s).',
                v_restored_items, v_skipped_items;
        END IF;

        RETURN;
    END IF;

    -- =========================================================================
    -- PATH B: Guarded canonical fallback (idempotent re-run after cleanup, or
    --         rollback of an environment where snapshot tables do not exist)
    -- =========================================================================
    RAISE NOTICE
        'Rollback 14: Snapshot backup tables were not found; running guarded canonical fallback (preserves any post-migration edits and is a no-op if already reverted).';

    FOREACH v_item_id IN ARRAY v_item_ids
    LOOP
        v_default_prev_price := CASE
            WHEN v_item_id = 'hot-choc-classic' THEN 14900::BIGINT
            ELSE 17900::BIGINT
        END;
        v_small_canonical_id := v_item_id || '-small';
        v_large_canonical_id := v_item_id || '-large';
        v_m14_small_id := NULL;
        v_m14_large_id := NULL;

        SELECT *
        INTO v_live_item
        FROM public.menu_items
        WHERE id = v_item_id;

        IF NOT FOUND
           OR v_live_item.category_id IS DISTINCT FROM 'hot_chocolate'
           OR v_live_item.base_price_paise IS DISTINCT FROM v_small_price_paise
           OR v_live_item.interaction_type IS DISTINCT FROM v_m14_interaction_type THEN
            RAISE NOTICE
                'Rollback 14 (fallback): Skipped "%" (already reverted or modified after Migration 14).',
                v_item_id;
            CONTINUE;
        END IF;

        SELECT pg_catalog.count(*)::INT
        INTO v_active_count
        FROM public.menu_variants
        WHERE menu_item_id = v_item_id
          AND is_archived = false;

        SELECT id
        INTO v_m14_small_id
        FROM public.menu_variants
        WHERE menu_item_id = v_item_id
          AND is_archived = false
          AND label = v_small_label
          AND price_paise = v_small_price_paise
          AND volume_ml IS NULL
          AND (
              id = v_small_canonical_id
              OR id = v_small_canonical_id || '-m14'
              OR pg_catalog.starts_with(id, v_small_canonical_id || '-m14-')
          )
        ORDER BY (id = v_small_canonical_id) DESC, id ASC
        LIMIT 1;

        SELECT id
        INTO v_m14_large_id
        FROM public.menu_variants
        WHERE menu_item_id = v_item_id
          AND is_archived = false
          AND label = v_large_label
          AND price_paise = v_large_price_paise
          AND volume_ml IS NULL
          AND (
              id = v_large_canonical_id
              OR id = v_large_canonical_id || '-m14'
              OR pg_catalog.starts_with(id, v_large_canonical_id || '-m14-')
          )
        ORDER BY (id = v_large_canonical_id) DESC, id ASC
        LIMIT 1;

        -- Only revert if the active variant lineup still matches exact Migration 14 state
        IF v_active_count <> 2 OR v_m14_small_id IS NULL OR v_m14_large_id IS NULL THEN
            RAISE NOTICE
                'Rollback 14 (fallback): Skipped "%" because its active variants no longer match exact Migration 14 defaults (active_count=%).',
                v_item_id, v_active_count;
            CONTINUE;
        END IF;

        UPDATE public.menu_variants
        SET is_archived = true
        WHERE menu_item_id = v_item_id
          AND id IN (v_m14_small_id, v_m14_large_id)
          AND is_archived = false;

        UPDATE public.menu_items
        SET
            base_price_paise = v_default_prev_price,
            interaction_type = 'direct',
            updated_at = pg_catalog.now()
        WHERE id = v_item_id
          AND category_id = 'hot_chocolate'
          AND base_price_paise = v_small_price_paise
          AND interaction_type = v_m14_interaction_type;

        v_restored_items := v_restored_items + 1;
    END LOOP;

    RAISE NOTICE
        'Rollback 14 (fallback) completed: restored % Hot Chocolate product(s).',
        v_restored_items;
END $$;
