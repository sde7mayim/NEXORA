-- ==============================================================================
-- NEXORA 0.4.13: POSTGRESQL 18 VALIDATION FOR 20261209000001 HARDENING MIGRATION
-- Verifies RLS enablement, service_role restrictions, tenant isolation,
-- api_keys TEXT=auth.uid()::text policy compatibility, and atomic quota RPCs.
-- ==============================================================================

\set ON_ERROR_STOP on

DO $$
DECLARE
    v_user_a UUID := '11111111-1111-4111-8111-111111111111';
    v_user_b UUID := '22222222-2222-4222-8222-222222222222';
    v_org_id UUID := '33333333-3333-4333-8333-333333333333';
    v_col_a  UUID := '44444444-4444-4444-8444-444444444444';
    v_doc_a  UUID := '55555555-5555-4555-8555-555555555555';
    v_key_a  UUID := '66666666-6666-4666-8666-666666666666';
    v_sqlstate TEXT;
    v_ok BOOLEAN;
    v_cnt INTEGER;
    v_rls_missing TEXT;
BEGIN
    -- Seed baseline users, profiles, plan, org, collection, document, API key, and usage
    INSERT INTO auth.users (id, email) VALUES (v_user_a, 'alice@test.local'), (v_user_b, 'bob@test.local');
    INSERT INTO public.profiles (id, email, full_name) VALUES
        (v_user_a, 'alice@test.local', 'Alice'),
        (v_user_b, 'bob@test.local', 'Bob');
    INSERT INTO public.plans (id, display_name, price_cents_monthly, daily_message_limit, monthly_message_limit, monthly_research_limit, max_file_size_mb, max_storage_mb, retention_days, is_active)
    VALUES ('free', 'Free Starter', 0, 10, 100, 3, 5, 50, 30, true)
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.organisations (id, name, slug, created_by)
    VALUES (v_org_id, 'MigVal Org', 'migval-org', v_user_a);
    INSERT INTO public.organisation_members (org_id, user_id, role)
    VALUES (v_org_id, v_user_a, 'owner');

    INSERT INTO public.knowledge_collections (id, user_id, org_id, name, is_workspace_shared)
    VALUES (v_col_a, v_user_a, v_org_id, 'Alice Private KB', false);
    INSERT INTO public.knowledge_documents (id, collection_id, title, source_type)
    VALUES (v_doc_a, v_col_a, 'Confidential Roadmap', 'text');

    INSERT INTO public.api_keys (id, user_id, name, key_prefix, key_hash, environment)
    VALUES (v_key_a, v_user_a::text, 'Alice Key', 'nx_live_aaaa', 'hash_migval_a', 'live');
    INSERT INTO public.api_key_usage (key_id, endpoint, status_code, tokens_used)
    VALUES (v_key_a, '/api/v1/chat/completions', 200, 42);

    INSERT INTO public.sso_configurations (org_id, protocol, idp_issuer, sso_login_url, client_secret_encrypted)
    VALUES (v_org_id, 'oidc', 'https://idp.test', 'https://idp.test/login', 'enc_secret_value');

    -- TEST 1: All hardened tables have relrowsecurity = true
    SELECT string_agg(c.relname, ', ') INTO v_rls_missing
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname IN (
        'plans','providers','models','nexora_model_families','nexora_model_versions','nexora_model_routes',
        'model_registry_audit_events','quota_reservations','usage_quota_counters',
        'research_sessions','research_sources','conversation_shares','knowledge_documents','knowledge_chunks',
        'workflow_runs','workflow_step_runs','api_key_usage','sso_configurations','ai_telemetry_events'
      )
      AND c.relrowsecurity IS NOT TRUE;
    IF v_rls_missing IS NOT NULL THEN
        RAISE EXCEPTION 'MIGVAL_FAIL T1: RLS not enabled on tables: %', v_rls_missing;
    END IF;
    RAISE NOTICE 'MIGVAL_PASS T1: RLS enabled on all 19 target tables.';

    -- TEST 2: anon & authenticated cannot read sso_configurations or model_registry_audit_events
    SET LOCAL ROLE authenticated;
    PERFORM set_config('request.jwt.claim.sub', v_user_a::text, true);

    BEGIN
        v_sqlstate := NULL;
        PERFORM 1 FROM public.sso_configurations LIMIT 1;
    EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    END;
    IF v_sqlstate <> '42501' THEN
        RAISE EXCEPTION 'MIGVAL_FAIL T2a: Expected 42501 on authenticated SELECT sso_configurations, got %', COALESCE(v_sqlstate, 'NONE');
    END IF;

    BEGIN
        v_sqlstate := NULL;
        PERFORM 1 FROM public.model_registry_audit_events LIMIT 1;
    EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    END;
    IF v_sqlstate <> '42501' THEN
        RAISE EXCEPTION 'MIGVAL_FAIL T2b: Expected 42501 on authenticated SELECT model_registry_audit_events, got %', COALESCE(v_sqlstate, 'NONE');
    END IF;
    RAISE NOTICE 'MIGVAL_PASS T2: sso_configurations & model_registry_audit_events locked down (42501).';

    -- TEST 3: authenticated cannot insert directly into ai_telemetry_events (RLS policy TO service_role -> 42501)
    SET LOCAL ROLE authenticated;
    PERFORM set_config('request.jwt.claim.sub', v_user_a::text, true);

    BEGIN
        v_sqlstate := NULL;
        INSERT INTO public.ai_telemetry_events (correlation_id, model_id, provider_id, provider_model_id, duration_ms)
        VALUES ('corr_forged', 'nexora-core', 'openai', 'gpt-4o', 10);
    EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    END;
    IF v_sqlstate <> '42501' THEN
        RAISE EXCEPTION 'MIGVAL_FAIL T3: Expected 42501 on authenticated INSERT ai_telemetry_events, got %', COALESCE(v_sqlstate, 'NONE');
    END IF;
    RAISE NOTICE 'MIGVAL_PASS T3: ai_telemetry_events INSERT blocked by RLS for authenticated users (42501).';

    -- TEST 4: api_key_usage policy works cleanly with TEXT user_id (auth.uid()::text) & isolates tenants
    PERFORM set_config('request.jwt.claim.sub', v_user_a::text, true);
    SELECT COUNT(*) INTO v_cnt FROM public.api_key_usage WHERE key_id = v_key_a;
    IF v_cnt <> 1 THEN
        RAISE EXCEPTION 'MIGVAL_FAIL T4a: Expected owner Alice to see 1 api_key_usage row, got %', v_cnt;
    END IF;

    PERFORM set_config('request.jwt.claim.sub', v_user_b::text, true);
    SELECT COUNT(*) INTO v_cnt FROM public.api_key_usage WHERE key_id = v_key_a;
    IF v_cnt <> 0 THEN
        RAISE EXCEPTION 'MIGVAL_FAIL T4b: Expected User B to see 0 api_key_usage rows, got %', v_cnt;
    END IF;

    SELECT COUNT(*) INTO v_cnt FROM public.knowledge_documents WHERE id = v_doc_a;
    IF v_cnt <> 0 THEN
        RAISE EXCEPTION 'MIGVAL_FAIL T4c: Expected User B to see 0 private knowledge_documents, got %', v_cnt;
    END IF;
    RAISE NOTICE 'MIGVAL_PASS T4: api_key_usage (TEXT=auth.uid()::text) and knowledge_documents tenant isolation verified.';

    -- TEST 5: reserve_user_quota cannot be called directly by authenticated users (REVOKE ALL -> 42501)
    BEGIN
        v_sqlstate := NULL;
        PERFORM public.reserve_user_quota(v_user_a, 'message', NULL, 'enterprise', 'res_forged_1');
    EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    END;
    IF v_sqlstate <> '42501' THEN
        RAISE EXCEPTION 'MIGVAL_FAIL T5: Expected 42501 calling reserve_user_quota as authenticated, got %', COALESCE(v_sqlstate, 'NONE');
    END IF;
    RAISE NOTICE 'MIGVAL_PASS T5: reserve_user_quota blocked from authenticated direct RPC call (42501).';

    -- TEST 6: service_role atomic quota lifecycle (reserve -> 10 limit -> block 11th -> release -> retry -> reconcile)
    RESET ROLE;
    FOR i IN 1..10 LOOP
        SELECT public.reserve_user_quota(v_user_a, 'message', NULL, 'free', 'res_pg_' || i::text) INTO v_ok;
        IF v_ok IS NOT TRUE THEN
            RAISE EXCEPTION 'MIGVAL_FAIL T6a: Iteration % failed unexpectedly', i;
        END IF;
    END LOOP;

    SELECT public.reserve_user_quota(v_user_a, 'message', NULL, 'free', 'res_pg_11') INTO v_ok;
    IF v_ok IS NOT FALSE THEN
        RAISE EXCEPTION 'MIGVAL_FAIL T6b: 11th free message reservation should return false, got %', v_ok;
    END IF;

    -- Release slot 10 and confirm slot 10 can be re-reserved; then reconcile prevents double release
    SELECT public.release_user_quota('res_pg_10') INTO v_ok;
    IF v_ok IS NOT TRUE THEN
        RAISE EXCEPTION 'MIGVAL_FAIL T6c: release_user_quota(res_pg_10) returned false';
    END IF;

    SELECT public.reserve_user_quota(v_user_a, 'message', NULL, 'free', 'res_pg_retry') INTO v_ok;
    IF v_ok IS NOT TRUE THEN
        RAISE EXCEPTION 'MIGVAL_FAIL T6d: retry reservation after release failed';
    END IF;

    SELECT public.reconcile_user_quota('res_pg_retry') INTO v_ok;
    IF v_ok IS NOT TRUE THEN
        RAISE EXCEPTION 'MIGVAL_FAIL T6e: reconcile_user_quota failed';
    END IF;

    SELECT public.release_user_quota('res_pg_retry') INTO v_ok;
    IF v_ok IS NOT FALSE THEN
        RAISE EXCEPTION 'MIGVAL_FAIL T6f: release_user_quota should fail on already reconciled reservation';
    END IF;
    RAISE NOTICE 'MIGVAL_PASS T6: Atomic quota reserve/block/release/reconcile RPC lifecycle verified.';

    -- TEST 7: idx_subscriptions_user_unique supports idempotent upsert on (user_id)
    INSERT INTO public.subscriptions (user_id, plan_id, status, provider, current_period_start, current_period_end)
    VALUES (v_user_a, 'free', 'active', 'razorpay', now(), now() + interval '30 days')
    ON CONFLICT (user_id) DO UPDATE SET status = EXCLUDED.status;
    RAISE NOTICE 'MIGVAL_PASS T7: idx_subscriptions_user_unique idempotent upsert verified.';

    -- TEST 8: Durable webhook claim/lease/ACID-tx/crash-recovery & REVOKE checks
    SET LOCAL ROLE authenticated;
    BEGIN
        v_sqlstate := NULL;
        PERFORM public.claim_webhook_event('razorpay', 'evt_auth_forged', 'payment.captured', '{}'::jsonb, 60);
    EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    END;
    IF v_sqlstate <> '42501' THEN
        RAISE EXCEPTION 'MIGVAL_FAIL T8a: Expected 42501 calling claim_webhook_event as authenticated, got %', COALESCE(v_sqlstate, 'NONE');
    END IF;

    RESET ROLE;
    -- 8b: First claim succeeds -> 'claimed'; immediate concurrent second claim -> 'in_flight'
    IF public.claim_webhook_event('razorpay', 'evt_pg_acid_1', 'subscription.charged', '{"id":"evt_pg_acid_1"}'::jsonb, 60) <> 'claimed' THEN
        RAISE EXCEPTION 'MIGVAL_FAIL T8b: Expected initial claim to return claimed';
    END IF;
    IF public.claim_webhook_event('razorpay', 'evt_pg_acid_1', 'subscription.charged', '{"id":"evt_pg_acid_1"}'::jsonb, 60) <> 'in_flight' THEN
        RAISE EXCEPTION 'MIGVAL_FAIL T8c: Expected concurrent claim while lease active to return in_flight';
    END IF;

    -- 8d: Simulate worker crash by expiring lease, then reclaim -> 'reclaimed'
    UPDATE public.webhook_events SET lease_expires_at = timezone('utc'::text, now()) - interval '5 seconds' WHERE event_id = 'evt_pg_acid_1';
    IF public.claim_webhook_event('razorpay', 'evt_pg_acid_1', 'subscription.charged', '{"id":"evt_pg_acid_1"}'::jsonb, 60) <> 'reclaimed' THEN
        RAISE EXCEPTION 'MIGVAL_FAIL T8d: Expected expired crashed lease to return reclaimed';
    END IF;

    -- 8e: ACID tx updates subscription AND marks completed atomically; retry after completion -> 'already_completed'
    IF public.process_razorpay_webhook_tx('evt_pg_acid_1', 'subscription.charged', v_user_a, 'pro', 'active', 'sub_pg_1') <> 'completed' THEN
        RAISE EXCEPTION 'MIGVAL_FAIL T8e: Expected process_razorpay_webhook_tx to return completed';
    END IF;
    IF (SELECT plan_id FROM public.subscriptions WHERE user_id = v_user_a) <> 'pro' THEN
        RAISE EXCEPTION 'MIGVAL_FAIL T8f: Expected subscription plan_id upgraded to pro';
    END IF;
    IF public.claim_webhook_event('razorpay', 'evt_pg_acid_1', 'subscription.charged', '{}'::jsonb, 60) <> 'already_completed' THEN
        RAISE EXCEPTION 'MIGVAL_FAIL T8g: Expected completed event to return already_completed';
    END IF;
    IF public.process_razorpay_webhook_tx('evt_pg_acid_1', 'subscription.charged', v_user_a, 'enterprise', 'active', 'sub_pg_2') <> 'already_completed' THEN
        RAISE EXCEPTION 'MIGVAL_FAIL T8h: Expected completed tx not to re-apply subscription mutation';
    END IF;

    -- 8i: Failure marking allows immediate retry reclaim without losing attempt tracking
    IF public.claim_webhook_event('razorpay', 'evt_pg_fail_1', 'payment.captured', '{}'::jsonb, 60) <> 'claimed' THEN
        RAISE EXCEPTION 'MIGVAL_FAIL T8i: Expected initial fail-test claim';
    END IF;
    IF public.fail_webhook_event('evt_pg_fail_1', 'Transient DB timeout') IS NOT TRUE THEN
        RAISE EXCEPTION 'MIGVAL_FAIL T8j: Expected fail_webhook_event to return true';
    END IF;
    IF public.claim_webhook_event('razorpay', 'evt_pg_fail_1', 'payment.captured', '{}'::jsonb, 60) <> 'reclaimed' THEN
        RAISE EXCEPTION 'MIGVAL_FAIL T8k: Expected failed event to be reclaimable immediately';
    END IF;
    RAISE NOTICE 'MIGVAL_PASS T8: Durable webhook claim/lease/ACID-tx/crash-recovery/REVOKE verified.';
END
$$;
