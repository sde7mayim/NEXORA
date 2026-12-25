-- NEXORA shared admin configuration store.
-- Stores model and plan overrides independently so concurrent updates to
-- different models/plans do not overwrite one another's complete JSON document.

CREATE TABLE IF NOT EXISTS public.nexora_admin_config (
    config_type TEXT NOT NULL
        CHECK (config_type IN ('model', 'plan')),
    config_key TEXT NOT NULL
        CHECK (char_length(btrim(config_key)) BETWEEN 1 AND 160),
    config JSONB NOT NULL
        CHECK (jsonb_typeof(config) = 'object'),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_by TEXT,
    CONSTRAINT nexora_admin_config_pkey PRIMARY KEY (config_type, config_key)
);

CREATE INDEX IF NOT EXISTS idx_nexora_admin_config_updated_at
    ON public.nexora_admin_config (updated_at DESC);

ALTER TABLE public.nexora_admin_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.nexora_admin_config FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS nexora_admin_config_service_role_only
    ON public.nexora_admin_config;

CREATE POLICY nexora_admin_config_service_role_only
    ON public.nexora_admin_config
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

REVOKE ALL ON TABLE public.nexora_admin_config FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.nexora_admin_config TO service_role;
