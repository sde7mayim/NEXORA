-- ==============================================================================
-- NEXORA DATABASE MIGRATION: 20261121000001_organization_rls_hardening.sql
-- 
-- Production-Safe Row Level Security (RLS) Hardening for Enterprise Organizations:
-- - public.organisations
-- - public.organisation_members
-- - public.organisation_invitations
-- - public.organisation_policies
-- - public.webhook_events
--
-- Security & Architecture:
-- 1. Private Schema Isolation (app_rls):
--    All SECURITY DEFINER helper functions are isolated within a dedicated,
--    non-public schema `app_rls`. Because PostgREST exposes only the `public`
--    schema, internal helper functions are completely inaccessible to direct
--    RPC execution (/rest/v1/rpc/*).
-- 2. Anti-Probing Interface:
--    Helper functions accept ONLY org_uuid UUID and strictly derive the caller
--    identity via auth.uid(). Arbitrary caller-supplied user probing is impossible.
-- 3. Secure search_path Hardening:
--    Explicit SET search_path = '' with fully schema-qualified object references
--    (public.*, auth.*) to prevent search_path hijacking attacks.
-- 4. Transaction-Safe Concurrency & Last-Owner Invariant:
--    A BEFORE UPDATE OR DELETE trigger locks the parent organisation row
--    (SELECT ... FOR UPDATE) to serialize all concurrent owner demotion/removal
--    operations, guaranteeing that race conditions cannot leave an organization
--    with zero owners. Organization cascade deletion is cleanly preserved.
-- 5. Deadlock-Free Owner Bootstrap:
--    app_rls.is_org_creator(org_uuid) allows the organization creator to insert
--    their initial 'owner' record without failing SELECT RLS on organisations.
-- 6. Protected Secrets & Webhooks:
--    Invitation tokens readable only by organization admins.
--    Webhook events restricted exclusively to service_role.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. PRIVATE INTERNAL SCHEMA FOR RLS HELPERS
-- ------------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS app_rls;
REVOKE ALL ON SCHEMA app_rls FROM PUBLIC, anon;
GRANT USAGE ON SCHEMA app_rls TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 2. INDEXES FOR HIGH-PERFORMANCE RLS EVALUATION
-- ------------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_organisation_members_lookup 
    ON public.organisation_members(org_id, user_id, role);

CREATE INDEX IF NOT EXISTS idx_organisation_members_user_id 
    ON public.organisation_members(user_id);

CREATE INDEX IF NOT EXISTS idx_organisations_created_by 
    ON public.organisations(created_by);

CREATE INDEX IF NOT EXISTS idx_organisation_invitations_org_id 
    ON public.organisation_invitations(org_id);

-- ------------------------------------------------------------------------------
-- 3. RECURSION-PROOF & ANTI-PROBING SECURITY DEFINER HELPER FUNCTIONS (app_rls)
-- ------------------------------------------------------------------------------

-- Drop legacy public functions if they exist from prior revisions
DROP FUNCTION IF EXISTS public.is_org_member(UUID, UUID);
DROP FUNCTION IF EXISTS public.is_org_admin(UUID, UUID);
DROP FUNCTION IF EXISTS public.is_org_owner(UUID, UUID);
DROP FUNCTION IF EXISTS public.is_org_creator(UUID, UUID);
DROP FUNCTION IF EXISTS public.has_multiple_owners(UUID);
DROP FUNCTION IF EXISTS public.is_org_membership_immutable(UUID, UUID, UUID);
DROP FUNCTION IF EXISTS public.is_org_member(UUID);
DROP FUNCTION IF EXISTS public.is_org_admin(UUID);
DROP FUNCTION IF EXISTS public.is_org_owner(UUID);
DROP FUNCTION IF EXISTS public.is_org_creator(UUID);

-- Helper: Checks whether the authenticated caller is an active member of the specified organization
CREATE OR REPLACE FUNCTION app_rls.is_org_member(org_uuid UUID)
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
STABLE
AS $$
  SELECT CASE 
    WHEN auth.uid() IS NULL THEN false
    ELSE EXISTS (
      SELECT 1 FROM public.organisation_members
      WHERE org_id = org_uuid AND user_id = auth.uid()
    )
  END;
$$;

-- Helper: Checks whether the authenticated caller is an admin or owner of the specified organization
CREATE OR REPLACE FUNCTION app_rls.is_org_admin(org_uuid UUID)
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
STABLE
AS $$
  SELECT CASE 
    WHEN auth.uid() IS NULL THEN false
    ELSE EXISTS (
      SELECT 1 FROM public.organisation_members
      WHERE org_id = org_uuid
        AND user_id = auth.uid()
        AND role IN ('owner', 'admin')
    )
  END;
$$;

-- Helper: Checks whether the authenticated caller is the owner of the specified organization
CREATE OR REPLACE FUNCTION app_rls.is_org_owner(org_uuid UUID)
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
STABLE
AS $$
  SELECT CASE 
    WHEN auth.uid() IS NULL THEN false
    ELSE EXISTS (
      SELECT 1 FROM public.organisation_members
      WHERE org_id = org_uuid
        AND user_id = auth.uid()
        AND role = 'owner'
    )
  END;
$$;

-- Helper: Checks whether the authenticated caller is the creator of the specified organization
-- Uses SECURITY DEFINER to bypass RLS during initial member bootstrap
CREATE OR REPLACE FUNCTION app_rls.is_org_creator(org_uuid UUID)
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
STABLE
AS $$
  SELECT CASE 
    WHEN auth.uid() IS NULL THEN false
    ELSE EXISTS (
      SELECT 1 FROM public.organisations
      WHERE id = org_uuid AND created_by = auth.uid()
    )
  END;
$$;

-- Helper: Checks whether an organization has more than one owner
CREATE OR REPLACE FUNCTION app_rls.has_multiple_owners(org_uuid UUID)
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
STABLE
AS $$
  SELECT (
    SELECT COUNT(*) FROM public.organisation_members
    WHERE org_id = org_uuid AND role = 'owner'
  ) > 1;
$$;

-- Helper: Enforces immutability of org_id and user_id during membership updates (prevents row reassignment)
CREATE OR REPLACE FUNCTION app_rls.is_org_membership_immutable(member_id UUID, target_org_id UUID, target_user_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
STABLE
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.organisation_members
    WHERE id = member_id AND org_id = target_org_id AND user_id = target_user_id
  );
$$;

-- Function Execution Privileges: Revoke from PUBLIC/anon, grant strictly to authenticated and service_role
REVOKE ALL ON FUNCTION app_rls.is_org_member(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION app_rls.is_org_member(UUID) TO authenticated, service_role;

REVOKE ALL ON FUNCTION app_rls.is_org_admin(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION app_rls.is_org_admin(UUID) TO authenticated, service_role;

REVOKE ALL ON FUNCTION app_rls.is_org_owner(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION app_rls.is_org_owner(UUID) TO authenticated, service_role;

REVOKE ALL ON FUNCTION app_rls.is_org_creator(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION app_rls.is_org_creator(UUID) TO authenticated, service_role;

REVOKE ALL ON FUNCTION app_rls.has_multiple_owners(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION app_rls.has_multiple_owners(UUID) TO authenticated, service_role;

REVOKE ALL ON FUNCTION app_rls.is_org_membership_immutable(UUID, UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION app_rls.is_org_membership_immutable(UUID, UUID, UUID) TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 4. CONCURRENCY-SAFE LAST-OWNER RETENTION TRIGGER
-- ------------------------------------------------------------------------------

-- Trigger function: Serializes owner changes by locking parent organisation row
CREATE OR REPLACE FUNCTION app_rls.enforce_last_owner_retention()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_owner_count INTEGER;
  v_org_id UUID;
BEGIN
  -- Trigger check fires only when an owner is being demoted or removed
  IF (TG_OP = 'UPDATE' AND OLD.role = 'owner' AND NEW.role <> 'owner') OR
     (TG_OP = 'DELETE' AND OLD.role = 'owner') THEN

    v_org_id := OLD.org_id;

    -- Lock the parent organisation row FOR UPDATE to serialize concurrent owner mutations.
    -- If the parent organisation row is already being deleted (CASCADE), the row lock lookup
    -- will return empty, allowing cascade organization deletion to complete cleanly.
    PERFORM 1 FROM public.organisations
    WHERE id = v_org_id
    FOR UPDATE;

    IF NOT FOUND THEN
      IF TG_OP = 'DELETE' THEN
        RETURN OLD;
      ELSE
        RETURN NEW;
      END IF;
    END IF;

    -- Count remaining active owners in this organisation
    SELECT COUNT(*) INTO v_owner_count
    FROM public.organisation_members
    WHERE org_id = v_org_id
      AND role = 'owner'
      AND id <> OLD.id;

    IF v_owner_count < 1 THEN
      RAISE EXCEPTION 'Cannot remove or demote the sole remaining owner of organisation %.', v_org_id
        USING ERRCODE = 'restrict_violation',
              HINT = 'Promote another member to owner before removing or demoting this owner.';
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  ELSE
    RETURN NEW;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION app_rls.enforce_last_owner_retention() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION app_rls.enforce_last_owner_retention() TO authenticated, service_role;

DROP TRIGGER IF EXISTS trg_enforce_last_owner_retention ON public.organisation_members;
CREATE TRIGGER trg_enforce_last_owner_retention
BEFORE UPDATE OR DELETE ON public.organisation_members
FOR EACH ROW
EXECUTE FUNCTION app_rls.enforce_last_owner_retention();

-- ------------------------------------------------------------------------------
-- 5. ENABLE ROW LEVEL SECURITY ACROSS ALL ORGANIZATION & EVENT TABLES
-- ------------------------------------------------------------------------------
ALTER TABLE public.organisations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organisation_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organisation_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organisation_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_events ENABLE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------------------
-- 6. POLICIES: public.organisations
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Members can view their own organisation" ON public.organisations;
DROP POLICY IF EXISTS "Members and creators can view their own organisation" ON public.organisations;
CREATE POLICY "Members and creators can view their own organisation"
ON public.organisations
FOR SELECT
TO authenticated
USING (
  app_rls.is_org_member(id) OR created_by = auth.uid()
);

DROP POLICY IF EXISTS "Authenticated users can create an organisation" ON public.organisations;
CREATE POLICY "Authenticated users can create an organisation"
ON public.organisations
FOR INSERT
TO authenticated
WITH CHECK (
  auth.uid() = created_by
);

DROP POLICY IF EXISTS "Admins and owners can update organisation settings" ON public.organisations;
CREATE POLICY "Admins and owners can update organisation settings"
ON public.organisations
FOR UPDATE
TO authenticated
USING (
  app_rls.is_org_admin(id)
)
WITH CHECK (
  app_rls.is_org_admin(id)
);

DROP POLICY IF EXISTS "Only owner can delete organisation" ON public.organisations;
CREATE POLICY "Only owner can delete organisation"
ON public.organisations
FOR DELETE
TO authenticated
USING (
  app_rls.is_org_owner(id)
);

-- ------------------------------------------------------------------------------
-- 7. POLICIES: public.organisation_members
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Members can view memberships in their organisation" ON public.organisation_members;
CREATE POLICY "Members can view memberships in their organisation"
ON public.organisation_members
FOR SELECT
TO authenticated
USING (
  app_rls.is_org_member(org_id)
);

DROP POLICY IF EXISTS "Admins can add members and creators can add self as owner" ON public.organisation_members;
CREATE POLICY "Admins can add members and creators can add self as owner"
ON public.organisation_members
FOR INSERT
TO authenticated
WITH CHECK (
  -- Existing Admin or Owner adding another member
  (app_rls.is_org_admin(org_id) AND (role = 'member' OR app_rls.is_org_owner(org_id)))
  OR
  -- Creator adding themselves as owner upon org creation (deadlock-free bootstrap)
  (user_id = auth.uid() AND role = 'owner' AND app_rls.is_org_creator(org_id))
);

DROP POLICY IF EXISTS "Admins and owners can update member roles" ON public.organisation_members;
CREATE POLICY "Admins and owners can update member roles"
ON public.organisation_members
FOR UPDATE
TO authenticated
USING (
  -- Caller must be admin or owner in the target organisation
  app_rls.is_org_admin(org_id)
  -- User cannot modify their own membership record (prevents self-privilege escalation)
  AND user_id != auth.uid()
  -- If target row is currently an owner, caller must be owner AND multiple owners must exist
  AND (role != 'owner' OR (app_rls.is_org_owner(org_id) AND app_rls.has_multiple_owners(org_id)))
)
WITH CHECK (
  -- Target organisation must still be one where caller is admin
  app_rls.is_org_admin(org_id)
  -- User cannot modify their own membership record
  AND user_id != auth.uid()
  -- Only owners can promote or assign someone to owner
  AND (role != 'owner' OR app_rls.is_org_owner(org_id))
  -- Immutable identity binding: org_id and user_id cannot be altered via UPDATE
  AND app_rls.is_org_membership_immutable(id, org_id, user_id)
);

DROP POLICY IF EXISTS "Admins can remove members or users can leave" ON public.organisation_members;
CREATE POLICY "Admins can remove members or users can leave"
ON public.organisation_members
FOR DELETE
TO authenticated
USING (
  -- Self removal: regular member or admin leaving (sole owner cannot leave without transfer)
  (user_id = auth.uid() AND role != 'owner')
  OR
  -- Admin removing a regular member (admins cannot remove owners or other admins)
  (app_rls.is_org_admin(org_id) AND role = 'member' AND user_id != auth.uid())
  OR
  -- Owner removing a member or another owner (cannot remove if sole owner)
  (app_rls.is_org_owner(org_id) AND user_id != auth.uid() AND (role != 'owner' OR app_rls.has_multiple_owners(org_id)))
);

-- ------------------------------------------------------------------------------
-- 8. POLICIES: public.organisation_invitations
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Admins and owners can view invitations" ON public.organisation_invitations;
CREATE POLICY "Admins and owners can view invitations"
ON public.organisation_invitations
FOR SELECT
TO authenticated
USING (
  app_rls.is_org_admin(org_id)
);

DROP POLICY IF EXISTS "Admins and owners can create invitations" ON public.organisation_invitations;
CREATE POLICY "Admins and owners can create invitations"
ON public.organisation_invitations
FOR INSERT
TO authenticated
WITH CHECK (
  app_rls.is_org_admin(org_id)
  AND (role = 'member' OR app_rls.is_org_owner(org_id))
);

DROP POLICY IF EXISTS "Admins and owners can delete/revoke invitations" ON public.organisation_invitations;
CREATE POLICY "Admins and owners can delete/revoke invitations"
ON public.organisation_invitations
FOR DELETE
TO authenticated
USING (
  app_rls.is_org_admin(org_id)
);

-- ------------------------------------------------------------------------------
-- 9. POLICIES: public.organisation_policies
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Admins and owners can view organisation policies" ON public.organisation_policies;
CREATE POLICY "Admins and owners can view organisation policies"
ON public.organisation_policies
FOR SELECT
TO authenticated
USING (
  app_rls.is_org_admin(org_id)
);

DROP POLICY IF EXISTS "Admins and owners can insert organisation policies" ON public.organisation_policies;
CREATE POLICY "Admins and owners can insert organisation policies"
ON public.organisation_policies
FOR INSERT
TO authenticated
WITH CHECK (
  app_rls.is_org_admin(org_id)
);

DROP POLICY IF EXISTS "Admins and owners can update organisation policies" ON public.organisation_policies;
CREATE POLICY "Admins and owners can update organisation policies"
ON public.organisation_policies
FOR UPDATE
TO authenticated
USING (
  app_rls.is_org_admin(org_id)
)
WITH CHECK (
  app_rls.is_org_admin(org_id)
);

DROP POLICY IF EXISTS "Only owners can delete organisation policies" ON public.organisation_policies;
CREATE POLICY "Only owners can delete organisation policies"
ON public.organisation_policies
FOR DELETE
TO authenticated
USING (
  app_rls.is_org_owner(org_id)
);

-- ------------------------------------------------------------------------------
-- 10. POLICIES: public.webhook_events
-- ------------------------------------------------------------------------------
-- Service role has full access; anonymous and ordinary authenticated users have ZERO access
DROP POLICY IF EXISTS "Service role full access to webhook_events" ON public.webhook_events;
CREATE POLICY "Service role full access to webhook_events"
ON public.webhook_events
FOR ALL
TO service_role
USING (true)
WITH CHECK (true);
