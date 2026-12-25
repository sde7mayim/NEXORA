-- ==============================================================================
-- NEXORA 0.4.17 — DURABLE ENTERPRISE SSO PERSISTENCE & ENCRYPTED CREDENTIALS
-- Forward-only migration:
--   1. Reuses public.sso_configurations for organization-scoped non-secret metadata
--   2. Separates encrypted OIDC client credentials into public.sso_client_credentials
--   3. Enforces RLS + service_role-only isolation (no PUBLIC/anon/authenticated access)
--   4. Adds atomic parent-locked RPCs for safe upsert, verification, and key rotation
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. HARDEN EXISTING public.sso_configurations TABLE (PUBLIC METADATA ONLY)
-- ------------------------------------------------------------------------------
ALTER TABLE public.sso_configurations
    ADD COLUMN IF NOT EXISTS sp_entity_id TEXT NOT NULL DEFAULT 'https://app.nexora.ai/saml/sp',
    ADD COLUMN IF NOT EXISTS acs_url TEXT NOT NULL DEFAULT 'https://app.nexora.ai/api/auth/sso/callback',
    ADD COLUMN IF NOT EXISTS client_secret_configured BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS updated_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL;

-- Ensure legacy inline secret column is cleared and never populated going forward.
UPDATE public.sso_configurations
SET client_secret_encrypted = NULL
WHERE client_secret_encrypted IS NOT NULL;

ALTER TABLE public.sso_configurations
    DROP CONSTRAINT IF EXISTS sso_configurations_no_legacy_secret_chk;
ALTER TABLE public.sso_configurations
    ADD CONSTRAINT sso_configurations_no_legacy_secret_chk
    CHECK (client_secret_encrypted IS NULL);

ALTER TABLE public.sso_configurations
    DROP CONSTRAINT IF EXISTS sso_configurations_urls_nonempty_chk;
ALTER TABLE public.sso_configurations
    ADD CONSTRAINT sso_configurations_urls_nonempty_chk
    CHECK (
        char_length(btrim(idp_issuer)) > 0
        AND char_length(btrim(sso_login_url)) > 0
        AND char_length(btrim(sp_entity_id)) > 0
        AND char_length(btrim(acs_url)) > 0
    );

ALTER TABLE public.sso_configurations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sso_configurations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "sso_configurations_service_only" ON public.sso_configurations;
CREATE POLICY "sso_configurations_service_only"
    ON public.sso_configurations FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

REVOKE ALL ON TABLE public.sso_configurations FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.sso_configurations TO service_role;

-- ------------------------------------------------------------------------------
-- 2. DEDICATED ENCRYPTED CREDENTIAL STORAGE (SEPARATED FROM CONFIG METADATA)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.sso_client_credentials (
    org_id UUID PRIMARY KEY REFERENCES public.organisations(id) ON DELETE CASCADE,
    credential_purpose TEXT NOT NULL DEFAULT 'oidc_client_secret'
        CHECK (credential_purpose IN ('oidc_client_secret')),
    encryption_version INTEGER NOT NULL DEFAULT 1
        CHECK (encryption_version = 1),
    key_version TEXT NOT NULL
        CHECK (key_version ~ '^[A-Za-z0-9._-]{1,64}$'),
    nonce_b64 TEXT NOT NULL
        CHECK (octet_length(decode(nonce_b64, 'base64')) = 12),
    auth_tag_b64 TEXT NOT NULL
        CHECK (octet_length(decode(auth_tag_b64, 'base64')) = 16),
    ciphertext_b64 TEXT NOT NULL
        CHECK (octet_length(decode(ciphertext_b64, 'base64')) >= 1),
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
    CONSTRAINT sso_client_credentials_config_fk
        FOREIGN KEY (org_id) REFERENCES public.sso_configurations(org_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_sso_client_credentials_key_version
    ON public.sso_client_credentials(key_version);

ALTER TABLE public.sso_client_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sso_client_credentials FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "sso_client_credentials_service_only" ON public.sso_client_credentials;
CREATE POLICY "sso_client_credentials_service_only"
    ON public.sso_client_credentials FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

REVOKE ALL ON TABLE public.sso_client_credentials FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.sso_client_credentials TO service_role;

-- ------------------------------------------------------------------------------
-- 3. ATOMIC CONCURRENCY-SAFE PERSISTENCE & KEY ROTATION RPCs (service_role ONLY)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.upsert_sso_configuration_atomic(
    p_org_id UUID,
    p_protocol TEXT,
    p_idp_issuer TEXT,
    p_sso_login_url TEXT,
    p_sp_entity_id TEXT,
    p_acs_url TEXT,
    p_certificate_pem TEXT DEFAULT NULL,
    p_client_id TEXT DEFAULT NULL,
    p_encryption_version INTEGER DEFAULT NULL,
    p_key_version TEXT DEFAULT NULL,
    p_nonce_b64 TEXT DEFAULT NULL,
    p_auth_tag_b64 TEXT DEFAULT NULL,
    p_ciphertext_b64 TEXT DEFAULT NULL,
    p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_now TIMESTAMPTZ := timezone('utc'::text, now());
    v_has_all_secret_fields BOOLEAN;
    v_has_any_secret_field BOOLEAN;
    v_secret_configured BOOLEAN;
    v_row RECORD;
BEGIN
    IF p_org_id IS NULL THEN
        RAISE EXCEPTION 'Organisation ID is required for SSO configuration' USING ERRCODE = '22023';
    END IF;

    -- Lock parent organisation row to serialize concurrent SSO updates and verify tenant existence.
    PERFORM 1 FROM public.organisations o WHERE o.id = p_org_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Organisation not found for SSO configuration' USING ERRCODE = '23503';
    END IF;

    v_has_all_secret_fields := (
        p_encryption_version IS NOT NULL
        AND p_key_version IS NOT NULL
        AND p_nonce_b64 IS NOT NULL
        AND p_auth_tag_b64 IS NOT NULL
        AND p_ciphertext_b64 IS NOT NULL
    );

    v_has_any_secret_field := (
        p_encryption_version IS NOT NULL
        OR p_key_version IS NOT NULL
        OR p_nonce_b64 IS NOT NULL
        OR p_auth_tag_b64 IS NOT NULL
        OR p_ciphertext_b64 IS NOT NULL
    );

    IF v_has_any_secret_field AND NOT v_has_all_secret_fields THEN
        RAISE EXCEPTION 'Incomplete SSO encrypted credential payload' USING ERRCODE = '22023';
    END IF;

    -- Upsert public configuration first so sso_client_credentials foreign key is satisfied.
    INSERT INTO public.sso_configurations (
        org_id,
        protocol,
        idp_issuer,
        sso_login_url,
        sp_entity_id,
        acs_url,
        certificate_pem,
        client_id,
        client_secret_encrypted,
        is_active,
        verified_at,
        created_at,
        updated_at,
        updated_by
    )
    VALUES (
        p_org_id,
        p_protocol,
        btrim(p_idp_issuer),
        btrim(p_sso_login_url),
        btrim(p_sp_entity_id),
        btrim(p_acs_url),
        NULLIF(btrim(COALESCE(p_certificate_pem, '')), ''),
        NULLIF(btrim(COALESCE(p_client_id, '')), ''),
        NULL,
        false,
        NULL,
        v_now,
        v_now,
        p_actor_id
    )
    ON CONFLICT (org_id) DO UPDATE
    SET protocol = EXCLUDED.protocol,
        idp_issuer = EXCLUDED.idp_issuer,
        sso_login_url = EXCLUDED.sso_login_url,
        sp_entity_id = EXCLUDED.sp_entity_id,
        acs_url = EXCLUDED.acs_url,
        certificate_pem = EXCLUDED.certificate_pem,
        client_id = EXCLUDED.client_id,
        client_secret_encrypted = NULL,
        is_active = false,
        verified_at = NULL,
        updated_at = v_now,
        updated_by = p_actor_id;

    IF v_has_all_secret_fields THEN
        INSERT INTO public.sso_client_credentials (
            org_id,
            credential_purpose,
            encryption_version,
            key_version,
            nonce_b64,
            auth_tag_b64,
            ciphertext_b64,
            created_at,
            updated_at,
            updated_by
        )
        VALUES (
            p_org_id,
            'oidc_client_secret',
            p_encryption_version,
            btrim(p_key_version),
            p_nonce_b64,
            p_auth_tag_b64,
            p_ciphertext_b64,
            v_now,
            v_now,
            p_actor_id
        )
        ON CONFLICT (org_id) DO UPDATE
        SET credential_purpose = EXCLUDED.credential_purpose,
            encryption_version = EXCLUDED.encryption_version,
            key_version = EXCLUDED.key_version,
            nonce_b64 = EXCLUDED.nonce_b64,
            auth_tag_b64 = EXCLUDED.auth_tag_b64,
            ciphertext_b64 = EXCLUDED.ciphertext_b64,
            updated_at = v_now,
            updated_by = p_actor_id;

        v_secret_configured := true;
    ELSE
        SELECT EXISTS (
            SELECT 1 FROM public.sso_client_credentials c WHERE c.org_id = p_org_id
        )
        INTO v_secret_configured;
    END IF;

    UPDATE public.sso_configurations s
    SET client_secret_configured = v_secret_configured
    WHERE s.org_id = p_org_id
    RETURNING
        s.org_id,
        s.protocol,
        s.idp_issuer,
        s.sso_login_url,
        s.sp_entity_id,
        s.acs_url,
        s.certificate_pem,
        s.client_id,
        s.client_secret_configured,
        s.is_active,
        s.verified_at,
        s.updated_at
    INTO v_row;

    RETURN jsonb_build_object(
        'org_id', v_row.org_id,
        'protocol', v_row.protocol,
        'idp_issuer', v_row.idp_issuer,
        'sso_login_url', v_row.sso_login_url,
        'sp_entity_id', v_row.sp_entity_id,
        'acs_url', v_row.acs_url,
        'certificate_pem', v_row.certificate_pem,
        'client_id', v_row.client_id,
        'client_secret_configured', v_row.client_secret_configured,
        'is_active', v_row.is_active,
        'verified_at', v_row.verified_at,
        'updated_at', v_row.updated_at
    );
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_sso_configuration_atomic(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_sso_configuration_atomic(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT, UUID) TO service_role;

CREATE OR REPLACE FUNCTION public.verify_sso_configuration_atomic(
    p_org_id UUID,
    p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_now TIMESTAMPTZ := timezone('utc'::text, now());
    v_cfg RECORD;
    v_has_cred BOOLEAN;
BEGIN
    PERFORM 1 FROM public.organisations o WHERE o.id = p_org_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'SSO Configuration not found.' USING ERRCODE = 'P0002';
    END IF;

    SELECT * INTO v_cfg
    FROM public.sso_configurations s
    WHERE s.org_id = p_org_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'SSO Configuration not found.' USING ERRCODE = 'P0002';
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM public.sso_client_credentials c WHERE c.org_id = p_org_id
    )
    INTO v_has_cred;

    IF v_cfg.protocol = 'oidc' AND (
        v_cfg.client_id IS NULL
        OR char_length(btrim(v_cfg.client_id)) = 0
        OR NOT v_cfg.client_secret_configured
        OR NOT v_has_cred
    ) THEN
        RAISE EXCEPTION 'OIDC SSO verification requires clientId and clientSecret to be configured.'
            USING ERRCODE = 'P0001';
    END IF;

    UPDATE public.sso_configurations s
    SET is_active = true,
        verified_at = v_now,
        updated_at = v_now,
        updated_by = COALESCE(p_actor_id, s.updated_by)
    WHERE s.org_id = p_org_id
    RETURNING
        s.org_id,
        s.protocol,
        s.idp_issuer,
        s.sso_login_url,
        s.sp_entity_id,
        s.acs_url,
        s.certificate_pem,
        s.client_id,
        s.client_secret_configured,
        s.is_active,
        s.verified_at,
        s.updated_at
    INTO v_cfg;

    RETURN jsonb_build_object(
        'org_id', v_cfg.org_id,
        'protocol', v_cfg.protocol,
        'idp_issuer', v_cfg.idp_issuer,
        'sso_login_url', v_cfg.sso_login_url,
        'sp_entity_id', v_cfg.sp_entity_id,
        'acs_url', v_cfg.acs_url,
        'certificate_pem', v_cfg.certificate_pem,
        'client_id', v_cfg.client_id,
        'client_secret_configured', v_cfg.client_secret_configured,
        'is_active', v_cfg.is_active,
        'verified_at', v_cfg.verified_at,
        'updated_at', v_cfg.updated_at
    );
END;
$$;

REVOKE ALL ON FUNCTION public.verify_sso_configuration_atomic(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.verify_sso_configuration_atomic(UUID, UUID) TO service_role;

CREATE OR REPLACE FUNCTION public.rotate_sso_credential_key_atomic(
    p_org_id UUID,
    p_expected_key_version TEXT,
    p_new_key_version TEXT,
    p_encryption_version INTEGER,
    p_nonce_b64 TEXT,
    p_auth_tag_b64 TEXT,
    p_ciphertext_b64 TEXT,
    p_actor_id UUID DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_now TIMESTAMPTZ := timezone('utc'::text, now());
    v_existing RECORD;
BEGIN
    PERFORM 1 FROM public.organisations o WHERE o.id = p_org_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Organisation not found for SSO key rotation.' USING ERRCODE = 'P0002';
    END IF;

    SELECT c.org_id, c.key_version
    INTO v_existing
    FROM public.sso_client_credentials c
    WHERE c.org_id = p_org_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'SSO client credentials not found for key rotation.' USING ERRCODE = 'P0002';
    END IF;

    IF v_existing.key_version <> p_expected_key_version THEN
        RAISE EXCEPTION 'SSO credential key_version mismatch during rotation.' USING ERRCODE = '40001';
    END IF;

    UPDATE public.sso_client_credentials c
    SET encryption_version = p_encryption_version,
        key_version = btrim(p_new_key_version),
        nonce_b64 = p_nonce_b64,
        auth_tag_b64 = p_auth_tag_b64,
        ciphertext_b64 = p_ciphertext_b64,
        updated_at = v_now,
        updated_by = COALESCE(p_actor_id, c.updated_by)
    WHERE c.org_id = p_org_id;

    UPDATE public.sso_configurations s
    SET updated_at = v_now,
        updated_by = COALESCE(p_actor_id, s.updated_by)
    WHERE s.org_id = p_org_id;

    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.rotate_sso_credential_key_atomic(UUID, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rotate_sso_credential_key_atomic(UUID, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, UUID) TO service_role;
