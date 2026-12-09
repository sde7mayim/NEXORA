-- ==============================================================================
-- NEXORA PLATFORM: MIGRATION 20261209000001_production_security_readiness_hardening.sql
-- Forward-only Defense-in-Depth Hardening for:
--   1. Previously unprotected tables (plans, providers, models, model routes, quota_reservations)
--   2. RLS-enabled tables lacking policies (research, knowledge, workflows, shares, api_key_usage, sso)
--   3. Overly permissive ai_telemetry_events INSERT policy
--   4. Persistent atomic quota counters & server-side reservation RPC
--   5. Webhook event lock-down & service_role enforcement
-- NOTE: Does NOT modify 20261121000001_organization_rls_hardening.sql.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. CORE CATALOG & REGISTRY TABLES: Enable RLS, Public/Auth Read, Service Write
-- ------------------------------------------------------------------------------
ALTER TABLE public.plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.providers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.models ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.nexora_model_families ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.nexora_model_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.nexora_model_routes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.model_registry_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quota_reservations ENABLE ROW LEVEL SECURITY;

-- Plans: Readable by anon & authenticated users; writable only by service_role
DROP POLICY IF EXISTS "plans_public_read" ON public.plans;
CREATE POLICY "plans_public_read"
    ON public.plans FOR SELECT
    TO anon, authenticated
    USING (is_active = true);

-- Providers / Models / Families / Versions / Routes: Read-only to authenticated users
DROP POLICY IF EXISTS "providers_auth_read" ON public.providers;
CREATE POLICY "providers_auth_read"
    ON public.providers FOR SELECT
    TO authenticated
    USING (status = 'active');

DROP POLICY IF EXISTS "models_auth_read" ON public.models;
CREATE POLICY "models_auth_read"
    ON public.models FOR SELECT
    TO authenticated
    USING (status = 'active');

DROP POLICY IF EXISTS "nexora_model_families_auth_read" ON public.nexora_model_families;
CREATE POLICY "nexora_model_families_auth_read"
    ON public.nexora_model_families FOR SELECT
    TO authenticated
    USING (status = 'active');

DROP POLICY IF EXISTS "nexora_model_versions_auth_read" ON public.nexora_model_versions;
CREATE POLICY "nexora_model_versions_auth_read"
    ON public.nexora_model_versions FOR SELECT
    TO authenticated
    USING (status = 'published');

DROP POLICY IF EXISTS "nexora_model_routes_auth_read" ON public.nexora_model_routes;
CREATE POLICY "nexora_model_routes_auth_read"
    ON public.nexora_model_routes FOR SELECT
    TO authenticated
    USING (enabled = true);

-- Model registry audit events: service_role only (no client access)
DROP POLICY IF EXISTS "model_registry_audit_service_only" ON public.model_registry_audit_events;
CREATE POLICY "model_registry_audit_service_only"
    ON public.model_registry_audit_events FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

REVOKE ALL ON TABLE public.model_registry_audit_events FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.model_registry_audit_events TO service_role;

-- ------------------------------------------------------------------------------
-- 2. FIX OVER-PERMISSIVE TELEMETRY INSERT POLICY
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Service role can insert telemetry" ON public.ai_telemetry_events;
CREATE POLICY "Service role can insert telemetry"
    ON public.ai_telemetry_events FOR INSERT
    TO service_role
    WITH CHECK (true);

-- ------------------------------------------------------------------------------
-- 3. POLICIES FOR PREVIOUSLY UNPOLICY-PROTECTED RLS TABLES
-- ------------------------------------------------------------------------------

-- Research sessions & sources
DROP POLICY IF EXISTS "Users can manage own research sessions" ON public.research_sessions;
CREATE POLICY "Users can manage own research sessions"
    ON public.research_sessions FOR ALL
    TO authenticated
    USING (auth.uid() = user_id)
    WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can manage own research sources" ON public.research_sources;
CREATE POLICY "Users can manage own research sources"
    ON public.research_sources FOR ALL
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.research_sessions rs
            WHERE rs.id = research_sources.session_id
              AND rs.user_id = auth.uid()
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.research_sessions rs
            WHERE rs.id = research_sources.session_id
              AND rs.user_id = auth.uid()
        )
    );

-- Conversation shares: conversation owner manages shares; target user/org reads share
DROP POLICY IF EXISTS "Owners manage conversation shares" ON public.conversation_shares;
CREATE POLICY "Owners manage conversation shares"
    ON public.conversation_shares FOR ALL
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.conversations c
            WHERE c.id = conversation_shares.conversation_id
              AND c.user_id = auth.uid()
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.conversations c
            WHERE c.id = conversation_shares.conversation_id
              AND c.user_id = auth.uid()
        )
    );

DROP POLICY IF EXISTS "Recipients read conversation shares" ON public.conversation_shares;
CREATE POLICY "Recipients read conversation shares"
    ON public.conversation_shares FOR SELECT
    TO authenticated
    USING (
        shared_with_user_id = auth.uid()
        OR (shared_with_org_id IS NOT NULL AND app_rls.is_org_member(shared_with_org_id))
    );

-- Knowledge collections write policies (SELECT already defined in 20261021000003)
DROP POLICY IF EXISTS "Users create own knowledge collections" ON public.knowledge_collections;
CREATE POLICY "Users create own knowledge collections"
    ON public.knowledge_collections FOR INSERT
    TO authenticated
    WITH CHECK (
        auth.uid() = user_id
        AND (org_id IS NULL OR app_rls.is_org_member(org_id))
    );

DROP POLICY IF EXISTS "Users update own knowledge collections" ON public.knowledge_collections;
CREATE POLICY "Users update own knowledge collections"
    ON public.knowledge_collections FOR UPDATE
    TO authenticated
    USING (auth.uid() = user_id)
    WITH CHECK (
        auth.uid() = user_id
        AND (org_id IS NULL OR app_rls.is_org_member(org_id))
    );

DROP POLICY IF EXISTS "Users delete own knowledge collections" ON public.knowledge_collections;
CREATE POLICY "Users delete own knowledge collections"
    ON public.knowledge_collections FOR DELETE
    TO authenticated
    USING (auth.uid() = user_id);

-- Knowledge documents: scoped to collection owner or workspace-shared org member
DROP POLICY IF EXISTS "Users view accessible knowledge documents" ON public.knowledge_documents;
CREATE POLICY "Users view accessible knowledge documents"
    ON public.knowledge_documents FOR SELECT
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.knowledge_collections kc
            WHERE kc.id = knowledge_documents.collection_id
              AND (
                  kc.user_id = auth.uid()
                  OR (kc.org_id IS NOT NULL AND kc.is_workspace_shared = true AND app_rls.is_org_member(kc.org_id))
              )
        )
    );

DROP POLICY IF EXISTS "Users manage authorized knowledge documents" ON public.knowledge_documents;
CREATE POLICY "Users manage authorized knowledge documents"
    ON public.knowledge_documents FOR ALL
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.knowledge_collections kc
            WHERE kc.id = knowledge_documents.collection_id
              AND (
                  kc.user_id = auth.uid()
                  OR (kc.org_id IS NOT NULL AND kc.is_workspace_shared = true AND app_rls.is_org_member(kc.org_id))
              )
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.knowledge_collections kc
            WHERE kc.id = knowledge_documents.collection_id
              AND (
                  kc.user_id = auth.uid()
                  OR (kc.org_id IS NOT NULL AND kc.is_workspace_shared = true AND app_rls.is_org_member(kc.org_id))
              )
        )
    );

-- Knowledge chunks: inherited from parent document & collection
DROP POLICY IF EXISTS "Users access authorized knowledge chunks" ON public.knowledge_chunks;
CREATE POLICY "Users access authorized knowledge chunks"
    ON public.knowledge_chunks FOR ALL
    TO authenticated
    USING (
        EXISTS (
            SELECT 1
            FROM public.knowledge_documents kd
            JOIN public.knowledge_collections kc ON kc.id = kd.collection_id
            WHERE kd.id = knowledge_chunks.document_id
              AND (
                  kc.user_id = auth.uid()
                  OR (kc.org_id IS NOT NULL AND kc.is_workspace_shared = true AND app_rls.is_org_member(kc.org_id))
              )
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1
            FROM public.knowledge_documents kd
            JOIN public.knowledge_collections kc ON kc.id = kd.collection_id
            WHERE kd.id = knowledge_chunks.document_id
              AND (
                  kc.user_id = auth.uid()
                  OR (kc.org_id IS NOT NULL AND kc.is_workspace_shared = true AND app_rls.is_org_member(kc.org_id))
              )
        )
    );

-- Workflows write policies & run/step-run isolation
DROP POLICY IF EXISTS "Users manage own or org workflows" ON public.workflows;
CREATE POLICY "Users manage own or org workflows"
    ON public.workflows FOR INSERT
    TO authenticated
    WITH CHECK (
        auth.uid() = user_id
        AND (org_id IS NULL OR app_rls.is_org_member(org_id))
    );

DROP POLICY IF EXISTS "Users update own workflows" ON public.workflows;
CREATE POLICY "Users update own workflows"
    ON public.workflows FOR UPDATE
    TO authenticated
    USING (
        auth.uid() = user_id
        OR (org_id IS NOT NULL AND app_rls.is_org_admin(org_id))
    )
    WITH CHECK (
        (auth.uid() = user_id OR (org_id IS NOT NULL AND app_rls.is_org_admin(org_id)))
        AND (org_id IS NULL OR app_rls.is_org_member(org_id))
    );

DROP POLICY IF EXISTS "Users delete own workflows" ON public.workflows;
CREATE POLICY "Users delete own workflows"
    ON public.workflows FOR DELETE
    TO authenticated
    USING (
        auth.uid() = user_id
        OR (org_id IS NOT NULL AND app_rls.is_org_admin(org_id))
    );

DROP POLICY IF EXISTS "Users manage own or org workflow runs" ON public.workflow_runs;
CREATE POLICY "Users manage own or org workflow runs"
    ON public.workflow_runs FOR ALL
    TO authenticated
    USING (
        auth.uid() = user_id
        OR (org_id IS NOT NULL AND app_rls.is_org_admin(org_id))
    )
    WITH CHECK (
        auth.uid() = user_id
        AND (org_id IS NULL OR app_rls.is_org_member(org_id))
    );

DROP POLICY IF EXISTS "Users manage own or org workflow step runs" ON public.workflow_step_runs;
CREATE POLICY "Users manage own or org workflow step runs"
    ON public.workflow_step_runs FOR ALL
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.workflow_runs wr
            WHERE wr.id = workflow_step_runs.run_id
              AND (
                  wr.user_id = auth.uid()
                  OR (wr.org_id IS NOT NULL AND app_rls.is_org_admin(wr.org_id))
              )
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.workflow_runs wr
            WHERE wr.id = workflow_step_runs.run_id
              AND (
                  wr.user_id = auth.uid()
                  OR (wr.org_id IS NOT NULL AND app_rls.is_org_admin(wr.org_id))
              )
        )
    );

-- API Key Usage: owners may view usage of their own keys; only service_role inserts
-- NOTE: api_keys.user_id was converted to TEXT in 20261115000001_api_keys_and_usage_platform.sql
DROP POLICY IF EXISTS "Users view own API key usage" ON public.api_key_usage;
CREATE POLICY "Users view own API key usage"
    ON public.api_key_usage FOR SELECT
    TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.api_keys k
            WHERE k.id = api_key_usage.key_id
              AND k.user_id = auth.uid()::text
        )
    );

DROP POLICY IF EXISTS "Service role records API key usage" ON public.api_key_usage;
CREATE POLICY "Service role records API key usage"
    ON public.api_key_usage FOR INSERT
    TO service_role
    WITH CHECK (true);

-- SSO Configurations: strictly service_role to prevent direct client_secret_encrypted exposure
DROP POLICY IF EXISTS "sso_configurations_service_only" ON public.sso_configurations;
CREATE POLICY "sso_configurations_service_only"
    ON public.sso_configurations FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

REVOKE ALL ON TABLE public.sso_configurations FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.sso_configurations TO service_role;

-- ------------------------------------------------------------------------------
-- 4. PERSISTENT ATOMIC QUOTA COUNTERS & RESERVATIONS
-- ------------------------------------------------------------------------------
ALTER TABLE public.quota_reservations
    DROP CONSTRAINT IF EXISTS quota_reservations_quota_type_check;
ALTER TABLE public.quota_reservations
    ADD CONSTRAINT quota_reservations_quota_type_check
    CHECK (quota_type IN ('message', 'research', 'creative'));
ALTER TABLE public.quota_reservations
    ADD COLUMN IF NOT EXISTS sub_type TEXT;

DROP POLICY IF EXISTS "Users view own quota reservations" ON public.quota_reservations;
CREATE POLICY "Users view own quota reservations"
    ON public.quota_reservations FOR SELECT
    TO authenticated
    USING (auth.uid() = user_id);

CREATE TABLE IF NOT EXISTS public.usage_quota_counters (
    user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    period_key TEXT NOT NULL,
    metric_key TEXT NOT NULL,
    used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    PRIMARY KEY (user_id, period_key, metric_key)
);

ALTER TABLE public.usage_quota_counters ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users view own quota counters" ON public.usage_quota_counters;
CREATE POLICY "Users view own quota counters"
    ON public.usage_quota_counters FOR SELECT
    TO authenticated
    USING (auth.uid() = user_id);

REVOKE INSERT, UPDATE, DELETE ON TABLE public.usage_quota_counters FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.usage_quota_counters TO service_role;

CREATE OR REPLACE FUNCTION public.reserve_user_quota(
    p_user_id UUID,
    p_quota_type TEXT,
    p_sub_type TEXT,
    p_plan_tier TEXT,
    p_reservation_id TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_day_key TEXT := to_char(timezone('utc'::text, now()), 'YYYY-MM-DD');
    v_month_key TEXT := to_char(timezone('utc'::text, now()), 'YYYY-MM');
    v_metric TEXT := CASE WHEN p_sub_type IS NOT NULL AND p_sub_type <> ''
                          THEN p_quota_type || ':' || p_sub_type
                          ELSE p_quota_type END;
    v_daily_limit INTEGER := 10;
    v_monthly_limit INTEGER := 100;
    v_current_daily INTEGER := 0;
    v_current_monthly INTEGER := 0;
BEGIN
    IF p_quota_type NOT IN ('message', 'research', 'creative') THEN
        RAISE EXCEPTION 'Invalid quota type: %', p_quota_type;
    END IF;

    -- Resolve plan limits aligned with PLAN_CONFIGS
    IF p_plan_tier = 'enterprise' THEN
        v_daily_limit := 1000;
        v_monthly_limit := 25000;
    ELSIF p_plan_tier = 'family' THEN
        v_daily_limit := 300;
        v_monthly_limit := 6000;
    ELSIF p_plan_tier = 'pro' THEN
        v_daily_limit := 100;
        v_monthly_limit := 2000;
    END IF;

    -- Lock user's daily and monthly counter rows atomically to prevent concurrent over-spend
    INSERT INTO public.usage_quota_counters (user_id, period_key, metric_key, used_count)
    VALUES (p_user_id, 'day:' || v_day_key, v_metric, 0)
    ON CONFLICT (user_id, period_key, metric_key) DO NOTHING;

    INSERT INTO public.usage_quota_counters (user_id, period_key, metric_key, used_count)
    VALUES (p_user_id, 'month:' || v_month_key, v_metric, 0)
    ON CONFLICT (user_id, period_key, metric_key) DO NOTHING;

    SELECT used_count INTO v_current_daily
    FROM public.usage_quota_counters
    WHERE user_id = p_user_id AND period_key = 'day:' || v_day_key AND metric_key = v_metric
    FOR UPDATE;

    SELECT used_count INTO v_current_monthly
    FROM public.usage_quota_counters
    WHERE user_id = p_user_id AND period_key = 'month:' || v_month_key AND metric_key = v_metric
    FOR UPDATE;

    IF p_quota_type = 'research' THEN
        v_daily_limit := CASE WHEN p_plan_tier = 'enterprise' THEN 1000 WHEN p_plan_tier = 'family' THEN 200 WHEN p_plan_tier = 'pro' THEN 100 ELSE 3 END;
        v_monthly_limit := v_daily_limit;
    ELSIF p_quota_type = 'creative' THEN
        v_daily_limit := CASE WHEN p_plan_tier = 'enterprise' THEN 2000 WHEN p_plan_tier = 'family' THEN 400 WHEN p_plan_tier = 'pro' THEN 200 ELSE 10 END;
        v_monthly_limit := v_daily_limit;
    END IF;

    IF v_current_daily >= v_daily_limit OR v_current_monthly >= v_monthly_limit THEN
        RETURN false;
    END IF;

    UPDATE public.usage_quota_counters
    SET used_count = used_count + 1, updated_at = timezone('utc'::text, now())
    WHERE user_id = p_user_id AND period_key IN ('day:' || v_day_key, 'month:' || v_month_key) AND metric_key = v_metric;

    INSERT INTO public.quota_reservations (id, user_id, quota_type, sub_type, status, expires_at)
    VALUES (
        p_reservation_id,
        p_user_id,
        p_quota_type,
        p_sub_type,
        'reserved',
        timezone('utc'::text, now()) + interval '2 minutes'
    );

    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_user_quota(UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_user_quota(UUID, TEXT, TEXT, TEXT, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.reconcile_user_quota(p_reservation_id TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    UPDATE public.quota_reservations
    SET status = 'reconciled'
    WHERE id = p_reservation_id AND status = 'reserved';
    RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.reconcile_user_quota(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_user_quota(TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.release_user_quota(p_reservation_id TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_res RECORD;
    v_day_key TEXT;
    v_month_key TEXT;
    v_metric TEXT;
BEGIN
    SELECT id, user_id, quota_type, sub_type, created_at, status
    INTO v_res
    FROM public.quota_reservations
    WHERE id = p_reservation_id
    FOR UPDATE;

    IF NOT FOUND OR v_res.status <> 'reserved' THEN
        RETURN false;
    END IF;

    v_day_key := to_char(timezone('utc'::text, v_res.created_at), 'YYYY-MM-DD');
    v_month_key := to_char(timezone('utc'::text, v_res.created_at), 'YYYY-MM');
    v_metric := CASE WHEN v_res.sub_type IS NOT NULL AND v_res.sub_type <> ''
                     THEN v_res.quota_type || ':' || v_res.sub_type
                     ELSE v_res.quota_type END;

    UPDATE public.quota_reservations
    SET status = 'released'
    WHERE id = p_reservation_id;

    UPDATE public.usage_quota_counters
    SET used_count = GREATEST(0, used_count - 1), updated_at = timezone('utc'::text, now())
    WHERE user_id = v_res.user_id
      AND period_key IN ('day:' || v_day_key, 'month:' || v_month_key)
      AND metric_key = v_metric;

    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.release_user_quota(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_user_quota(TEXT) TO service_role;

-- ------------------------------------------------------------------------------
-- 5. PROFILE UPDATE WITH-CHECK, API KEYS LEGACY POLICY CLEANUP & SUBSCRIPTION UNIQUENESS
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Users can update own profile" ON public.profiles;
CREATE POLICY "Users can update own profile"
    ON public.profiles FOR UPDATE
    TO authenticated
    USING (auth.uid() = id)
    WITH CHECK (auth.uid() = id);

-- Idempotent forward-only cleanup in case legacy UUID policy survived an earlier upgrade
DROP POLICY IF EXISTS "Users manage own API keys" ON public.api_keys;

CREATE UNIQUE INDEX IF NOT EXISTS idx_subscriptions_user_unique
    ON public.subscriptions(user_id);

-- Ensure canonical plan catalog rows exist so subscription webhooks never fail FK constraints on fresh installs
INSERT INTO public.plans (
    id,
    display_name,
    price_cents_monthly,
    daily_message_limit,
    monthly_message_limit,
    monthly_research_limit,
    max_file_size_mb,
    max_storage_mb,
    retention_days,
    is_active
)
VALUES
    ('free', 'Free Starter', 0, 10, 100, 3, 5, 50, 30, true),
    ('pro', 'Pro Individual', 2400, 100, 2000, 100, 25, 1024, 365, true),
    ('family', 'Family Workspace', 3900, 300, 6000, 200, 50, 4096, 365, true),
    ('enterprise', 'Enterprise Team', 9900, 1000, 25000, 1000, 100, 10240, 730, true)
ON CONFLICT (id) DO NOTHING;

-- ------------------------------------------------------------------------------
-- 6. DURABLE CROSS-INSTANCE WEBHOOK CLAIM, LEASE & ACID COMPLETION
-- ------------------------------------------------------------------------------
ALTER TABLE public.webhook_events
    ADD COLUMN IF NOT EXISTS processing_status TEXT NOT NULL DEFAULT 'completed'
        CHECK (processing_status IN ('processing', 'completed', 'failed')),
    ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    ADD COLUMN IF NOT EXISTS attempt_count INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS last_error TEXT,
    ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;

ALTER TABLE public.subscriptions
    ADD COLUMN IF NOT EXISTS last_webhook_event_id TEXT;

CREATE OR REPLACE FUNCTION public.claim_webhook_event(
    p_provider TEXT,
    p_event_id TEXT,
    p_event_type TEXT,
    p_payload JSONB,
    p_lease_seconds INTEGER DEFAULT 60
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_existing RECORD;
    v_inserted_id UUID;
    v_now TIMESTAMPTZ := timezone('utc'::text, now());
    v_lease TIMESTAMPTZ := v_now + (GREATEST(5, COALESCE(p_lease_seconds, 60)) * interval '1 second');
BEGIN
    IF p_event_id IS NULL OR length(btrim(p_event_id)) = 0 THEN
        RAISE EXCEPTION 'Webhook event_id is required';
    END IF;

    INSERT INTO public.webhook_events (
        provider,
        event_id,
        event_type,
        payload,
        processing_status,
        lease_expires_at,
        attempt_count
    )
    VALUES (
        COALESCE(NULLIF(btrim(p_provider), ''), 'razorpay'),
        btrim(p_event_id),
        COALESCE(NULLIF(btrim(p_event_type), ''), 'unknown'),
        COALESCE(p_payload, '{}'::jsonb),
        'processing',
        v_lease,
        1
    )
    ON CONFLICT (event_id) DO NOTHING
    RETURNING id INTO v_inserted_id;

    IF v_inserted_id IS NOT NULL THEN
        RETURN 'claimed';
    END IF;

    SELECT id, processing_status, lease_expires_at
    INTO v_existing
    FROM public.webhook_events
    WHERE event_id = btrim(p_event_id)
    FOR UPDATE;

    IF v_existing.processing_status = 'completed' THEN
        RETURN 'already_completed';
    END IF;

    IF v_existing.processing_status = 'processing' AND v_existing.lease_expires_at > v_now THEN
        RETURN 'in_flight';
    END IF;

    -- Previous attempt failed OR crashed past lease expiry: reclaim atomically
    UPDATE public.webhook_events
    SET processing_status = 'processing',
        lease_expires_at = v_lease,
        attempt_count = attempt_count + 1,
        last_error = NULL,
        processed_at = v_now
    WHERE id = v_existing.id;

    RETURN 'reclaimed';
END;
$$;

REVOKE ALL ON FUNCTION public.claim_webhook_event(TEXT, TEXT, TEXT, JSONB, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_webhook_event(TEXT, TEXT, TEXT, JSONB, INTEGER) TO service_role;

CREATE OR REPLACE FUNCTION public.process_razorpay_webhook_tx(
    p_event_id TEXT,
    p_event_type TEXT,
    p_user_id UUID,
    p_plan_id TEXT,
    p_sub_status TEXT,
    p_external_sub_id TEXT
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_ev RECORD;
    v_now TIMESTAMPTZ := timezone('utc'::text, now());
BEGIN
    SELECT id, processing_status
    INTO v_ev
    FROM public.webhook_events
    WHERE event_id = btrim(p_event_id)
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Webhook event claim not found: %', p_event_id;
    END IF;

    IF v_ev.processing_status = 'completed' THEN
        RETURN 'already_completed';
    END IF;

    IF p_user_id IS NOT NULL THEN
        IF p_sub_status = 'active' AND p_plan_id IN ('pro', 'family', 'enterprise') THEN
            INSERT INTO public.subscriptions (
                user_id,
                plan_id,
                status,
                provider,
                external_subscription_id,
                current_period_start,
                current_period_end,
                cancel_at_period_end,
                last_webhook_event_id,
                updated_at
            )
            VALUES (
                p_user_id,
                p_plan_id,
                'active',
                'razorpay',
                p_external_sub_id,
                v_now,
                v_now + interval '30 days',
                false,
                btrim(p_event_id),
                v_now
            )
            ON CONFLICT (user_id) DO UPDATE SET
                plan_id = EXCLUDED.plan_id,
                status = 'active',
                provider = 'razorpay',
                external_subscription_id = COALESCE(EXCLUDED.external_subscription_id, public.subscriptions.external_subscription_id),
                current_period_start = v_now,
                current_period_end = v_now + interval '30 days',
                cancel_at_period_end = false,
                last_webhook_event_id = btrim(p_event_id),
                updated_at = v_now;
        ELSIF p_sub_status IN ('canceled', 'past_due') THEN
            UPDATE public.subscriptions
            SET status = p_sub_status,
                cancel_at_period_end = CASE WHEN p_sub_status = 'canceled' THEN true ELSE cancel_at_period_end END,
                last_webhook_event_id = btrim(p_event_id),
                updated_at = v_now
            WHERE user_id = p_user_id;
        END IF;
    END IF;

    UPDATE public.webhook_events
    SET processing_status = 'completed',
        completed_at = v_now,
        last_error = NULL
    WHERE id = v_ev.id;

    RETURN 'completed';
END;
$$;

REVOKE ALL ON FUNCTION public.process_razorpay_webhook_tx(TEXT, TEXT, UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_razorpay_webhook_tx(TEXT, TEXT, UUID, TEXT, TEXT, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.fail_webhook_event(
    p_event_id TEXT,
    p_error TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    UPDATE public.webhook_events
    SET processing_status = 'failed',
        lease_expires_at = timezone('utc'::text, now()),
        last_error = left(COALESCE(p_error, 'Processing error'), 500)
    WHERE event_id = btrim(p_event_id)
      AND processing_status <> 'completed';
    RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.fail_webhook_event(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fail_webhook_event(TEXT, TEXT) TO service_role;
