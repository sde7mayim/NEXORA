import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { AuditLogger } from "@/lib/audit/logger";
import { SsoService } from "@/lib/enterprise/sso";
import {
  decryptSsoSecret,
  encryptSsoSecret,
  loadSsoKeyringFromEnv,
  parseValidated32ByteKey,
  reencryptSsoSecret,
} from "@/lib/enterprise/sso-crypto";
import { GET as ssoGet, POST as ssoPost } from "@/app/api/enterprise/sso/route";
import * as supabaseAdminMod from "@/lib/supabase/admin";

const TEST_KEY_V1_HEX = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const TEST_KEY_V2_B64 = Buffer.from(
  "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
  "hex"
).toString("base64");

function createInMemorySupabaseSsoMock(seedOrgIds: string[]) {
  const validOrgs = new Set(seedOrgIds);
  const ssoConfigs = new Map<string, any>();
  const ssoCredentials = new Map<string, any>();

  const client = {
    rpc: vi.fn(async (fnName: string, args: Record<string, any>) => {
      if (fnName === "upsert_sso_configuration_atomic") {
        if (!validOrgs.has(args.p_org_id)) {
          return { data: null, error: { message: "Organisation not found for SSO configuration" } };
        }
        const hasAllCred =
          args.p_encryption_version !== null &&
          args.p_key_version !== null &&
          args.p_nonce_b64 !== null &&
          args.p_auth_tag_b64 !== null &&
          args.p_ciphertext_b64 !== null;

        if (hasAllCred) {
          ssoCredentials.set(args.p_org_id, {
            org_id: args.p_org_id,
            credential_purpose: "oidc_client_secret",
            encryption_version: args.p_encryption_version,
            key_version: args.p_key_version,
            nonce_b64: args.p_nonce_b64,
            auth_tag_b64: args.p_auth_tag_b64,
            ciphertext_b64: args.p_ciphertext_b64,
          });
        }

        const configRow = {
          org_id: args.p_org_id,
          protocol: args.p_protocol,
          idp_issuer: args.p_idp_issuer,
          sso_login_url: args.p_sso_login_url,
          sp_entity_id: args.p_sp_entity_id,
          acs_url: args.p_acs_url,
          certificate_pem: args.p_certificate_pem,
          client_id: args.p_client_id,
          client_secret_configured: hasAllCred || ssoCredentials.has(args.p_org_id),
          is_active: false,
          verified_at: null,
          updated_at: new Date().toISOString(),
        };
        ssoConfigs.set(args.p_org_id, configRow);
        return { data: configRow, error: null };
      }

      if (fnName === "verify_sso_configuration_atomic") {
        const cfg = ssoConfigs.get(args.p_org_id);
        if (!cfg) {
          return { data: null, error: { message: "SSO Configuration not found." } };
        }
        const hasCred = ssoCredentials.has(args.p_org_id);
        if (
          cfg.protocol === "oidc" &&
          (!cfg.client_id || !cfg.client_secret_configured || !hasCred)
        ) {
          return {
            data: null,
            error: {
              message: "OIDC SSO verification requires clientId and clientSecret to be configured.",
            },
          };
        }
        const verified = {
          ...cfg,
          is_active: true,
          verified_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        ssoConfigs.set(args.p_org_id, verified);
        return { data: verified, error: null };
      }

      if (fnName === "rotate_sso_credential_key_atomic") {
        const existing = ssoCredentials.get(args.p_org_id);
        if (!existing) {
          return { data: false, error: { message: "SSO client credentials not found" } };
        }
        if (existing.key_version !== args.p_expected_key_version) {
          return {
            data: false,
            error: { message: "SSO credential key_version mismatch during rotation." },
          };
        }
        ssoCredentials.set(args.p_org_id, {
          ...existing,
          encryption_version: args.p_encryption_version,
          key_version: args.p_new_key_version,
          nonce_b64: args.p_nonce_b64,
          auth_tag_b64: args.p_auth_tag_b64,
          ciphertext_b64: args.p_ciphertext_b64,
        });
        return { data: true, error: null };
      }

      return { data: null, error: { message: `Unknown RPC: ${fnName}` } };
    }),
    from: vi.fn((table: string) => ({
      select: vi.fn(() => {
        const allRows = () =>
          Array.from((table === "sso_configurations" ? ssoConfigs : ssoCredentials).values());
        return {
          eq: vi.fn((_col: string, val: string) => ({
            maybeSingle: vi.fn(async () => ({
              data:
                table === "sso_configurations"
                  ? ssoConfigs.get(val) ?? null
                  : ssoCredentials.get(val) ?? null,
              error: null,
            })),
          })),
          then: (resolve: (val: { data: any[]; error: null }) => void) =>
            resolve({ data: allRows(), error: null }),
        };
      }),
    })),
  };

  return { client, ssoConfigs, ssoCredentials };
}

describe("NEXORA 0.4.17 — Enterprise Governance, AES-256-GCM Encryption & Durable SSO", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      NEXT_PUBLIC_SUPABASE_URL: "https://mock-staging.supabase.co",
      SUPABASE_SECRET_KEY: "sb_secret_mock_unit_key_0123456789abcdef",
      SSO_ENCRYPTION_KEY: TEST_KEY_V1_HEX,
      SSO_ENCRYPTION_KEY_VERSION: "v1",
    };
    delete process.env.SSO_ENCRYPTION_PREVIOUS_KEYS;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it("records immutable audit events and supports search and CSV export", () => {
    const record = AuditLogger.log({
      orgId: "ws-test-org",
      actorId: "usr_auditor",
      actorEmail: "auditor@enterprise.com",
      action: "policy.updated",
      targetType: "spending_cap",
      targetId: "cap_1",
      details: { newCap: 75000 },
    });

    expect(record.id).toBeDefined();
    expect(record.timestamp).toBeDefined();

    const searchResults = AuditLogger.search({
      orgId: "ws-test-org",
      action: "policy.updated",
    });
    expect(searchResults.length).toBeGreaterThan(0);
    expect(searchResults[0].actorEmail).toBe("auditor@enterprise.com");

    const csv = AuditLogger.exportCsv("ws-test-org");
    expect(csv).toContain("Timestamp,Action,Actor");
    expect(csv).toContain("auditor@enterprise.com");
  });

  describe("1. AES-256-GCM Key Validation, Fail-Closed Guarantees, AAD & Rotation", () => {
    it("fails closed when SSO_ENCRYPTION_KEY is missing or invalid without falling back to SUPABASE_SECRET_KEY", () => {
      delete process.env.SSO_ENCRYPTION_KEY;
      process.env.SUPABASE_SECRET_KEY = "sb_secret_unrelated_credential_should_never_be_used";

      expect(() => loadSsoKeyringFromEnv()).toThrow(/SSO_ENCRYPTION_KEY/);
      expect(() => parseValidated32ByteKey("short_passphrase")).toThrow(/32 bytes/);
      expect(() => parseValidated32ByteKey("placeholder_key")).toThrow(/invalid or contains placeholder/);
      expect(() => parseValidated32ByteKey(` ${TEST_KEY_V1_HEX} `)).toThrow(/invalid or contains placeholder/);
    });

    it("accepts documented 64-hex and 44-base64 32-byte keys, generates fresh 12-byte nonces, and enforces AAD binding", () => {
      const orgA = crypto.randomUUID();
      const orgB = crypto.randomUUID();

      const enc1 = encryptSsoSecret({ orgId: orgA, plaintextSecret: "oidc_secret_alpha" });
      const enc2 = encryptSsoSecret({ orgId: orgA, plaintextSecret: "oidc_secret_alpha" });

      expect(enc1.nonceB64).not.toBe(enc2.nonceB64);
      expect(enc1.ciphertextB64).not.toBe(enc2.ciphertextB64);
      expect(Buffer.from(enc1.nonceB64, "base64").length).toBe(12);
      expect(Buffer.from(enc1.authTagB64, "base64").length).toBe(16);
      expect(decryptSsoSecret(enc1)).toBe("oidc_secret_alpha");

      // Cross-tenant ciphertext copy fails AAD verification cleanly with generic error
      expect(() => decryptSsoSecret({ ...enc1, orgId: orgB })).toThrow("SSO credential decryption failed.");

      // Tag tampering fails generically without exposing secret
      const tamperedTag = Buffer.from(enc1.authTagB64, "base64");
      tamperedTag[0] ^= 0xff;
      expect(() =>
        decryptSsoSecret({ ...enc1, authTagB64: tamperedTag.toString("base64") })
      ).toThrow("SSO credential decryption failed.");

      // Active key in 44-char base64 format also works
      const b64Key = parseValidated32ByteKey(TEST_KEY_V2_B64);
      expect(b64Key.length).toBe(32);
    });

    it("rotates credentials explicitly across key versions with round-trip verification and atomic concurrency guard", async () => {
      const orgId = crypto.randomUUID();
      const { client, ssoCredentials } = createInMemorySupabaseSsoMock([orgId]);
      vi.spyOn(supabaseAdminMod, "createAdminClient").mockReturnValue(client as any);

      // Save under v1
      await SsoService.saveConfig({
        orgId,
        protocol: "oidc",
        idpIssuer: "https://idp.rotate.example.com",
        ssoLoginUrl: "https://idp.rotate.example.com/auth",
        clientId: "rotate_client",
        clientSecret: "rotate_me_secret_001",
      });
      expect(ssoCredentials.get(orgId).key_version).toBe("v1");
      const v1Nonce = ssoCredentials.get(orgId).nonce_b64;

      // Switch to active v2 with v1 staged in SSO_ENCRYPTION_PREVIOUS_KEYS
      process.env.SSO_ENCRYPTION_KEY = TEST_KEY_V2_B64;
      process.env.SSO_ENCRYPTION_KEY_VERSION = "v2";
      process.env.SSO_ENCRYPTION_PREVIOUS_KEYS = JSON.stringify({ v1: TEST_KEY_V1_HEX });

      // Reading still works without silently mutating DB
      const preRotateCreds = await SsoService.getServerCredentials(orgId, {
        caller: "server",
        authenticatedOrgId: orgId,
      });
      expect(preRotateCreds.clientSecret).toBe("rotate_me_secret_001");
      expect(ssoCredentials.get(orgId).key_version).toBe("v1");

      // Dry-run validates round-trip without mutating DB
      const dryRun = await SsoService.rotateCredentialKey(orgId, { dryRun: true });
      expect(dryRun).toEqual({
        orgId,
        status: "rotated",
        previousKeyVersion: "v1",
        newKeyVersion: "v2",
      });
      expect(ssoCredentials.get(orgId).key_version).toBe("v1");

      // Batch commit rotation
      const batch = await SsoService.rotateAllCredentialKeys({ dryRun: false });
      expect(batch).toEqual({
        targetKeyVersion: "v2",
        dryRun: false,
        rotatedCount: 1,
        skippedCount: 0,
        failedOrgs: [],
      });
      expect(ssoCredentials.get(orgId).key_version).toBe("v2");
      expect(ssoCredentials.get(orgId).nonce_b64).not.toBe(v1Nonce);

      // Remove v1 after rotation -> v2 decrypts independently
      delete process.env.SSO_ENCRYPTION_PREVIOUS_KEYS;
      const postRotateCreds = await SsoService.getServerCredentials(orgId, {
        caller: "server",
        authenticatedOrgId: orgId,
      });
      expect(postRotateCreds.clientSecret).toBe("rotate_me_secret_001");

      // Re-running reencrypt helper when already current returns skipped
      const noOp = reencryptSsoSecret({
        orgId,
        credentialPurpose: "oidc_client_secret",
        encryptionVersion: 1,
        keyVersion: "v2",
        nonceB64: ssoCredentials.get(orgId).nonce_b64,
        authTagB64: ssoCredentials.get(orgId).auth_tag_b64,
        ciphertextB64: ssoCredentials.get(orgId).ciphertext_b64,
      });
      expect(noOp.rotated).toBe(false);
    });
  });

  describe("2. Durable SsoService Operations, Fail-Closed DB & API Boundary Enforcement", () => {
    it("fails closed when Supabase admin config is absent (no in-memory fallback and no ws-default)", async () => {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.SUPABASE_SECRET_KEY;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;

      const orgId = crypto.randomUUID();
      await expect(SsoService.getConfig(orgId)).rejects.toThrow(/NEXT_PUBLIC_SUPABASE_URL is not configured/);
      await expect(SsoService.getConfig("ws-default")).rejects.toThrow(/Invalid organization identifier/);
    });

    it("rejects malformed URIs and validates inbound SAML/OIDC assertions asynchronously", async () => {
      const orgId = crypto.randomUUID();
      const { client } = createInMemorySupabaseSsoMock([orgId]);
      vi.spyOn(supabaseAdminMod, "createAdminClient").mockReturnValue(client as any);

      await expect(
        SsoService.saveConfig({
          orgId,
          protocol: "saml",
          idpIssuer: "invalid-uri-scheme",
          ssoLoginUrl: "https://idp.example.com/sso",
        })
      ).rejects.toThrow(/Invalid IdP Issuer URI/);

      const config = await SsoService.saveConfig({
        orgId,
        protocol: "saml",
        idpIssuer: "https://idp.okta.com/app/123",
        ssoLoginUrl: "https://idp.okta.com/app/123/sso",
      });

      const now = Math.floor(Date.now() / 1000);
      const validResult = await SsoService.validateInboundAssertion(orgId, {
        issuer: "https://idp.okta.com/app/123",
        audience: config.spEntityId,
        email: "engineer@enterprise.com",
        name: "Lead Engineer",
        notBefore: now - 30,
        notOnOrAfter: now + 300,
      });
      expect(validResult.valid).toBe(true);
      expect(validResult.claims?.email).toBe("engineer@enterprise.com");

      const badIssuer = await SsoService.validateInboundAssertion(orgId, {
        issuer: "https://malicious-idp.com",
        audience: config.spEntityId,
        email: "engineer@enterprise.com",
      });
      expect(badIssuer.valid).toBe(false);
      expect(badIssuer.error).toContain("SSO Issuer mismatch");

      const expired = await SsoService.validateInboundAssertion(orgId, {
        issuer: "https://idp.okta.com/app/123",
        audience: config.spEntityId,
        email: "engineer@enterprise.com",
        notOnOrAfter: now - 120,
      });
      expect(expired.valid).toBe(false);
      expect(expired.error).toContain("expired");
    });

    it("never exposes secrets, ciphertext, nonces, tags, or key versions in GET/POST responses or logs", async () => {
      const orgId = crypto.randomUUID();
      const secretValue = "oidc_super_secret_value_987654";
      const { client, ssoCredentials } = createInMemorySupabaseSsoMock([orgId]);
      vi.spyOn(supabaseAdminMod, "createAdminClient").mockReturnValue(client as any);

      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const postRes = await ssoPost(
        new NextRequest("http://localhost:3000/api/enterprise/sso", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-test-user-id": "usr_admin_iso",
            "x-test-role": "admin",
            "x-test-org-id": orgId,
          },
          body: JSON.stringify({
            protocol: "oidc",
            idpIssuer: "https://idp.example.com",
            ssoLoginUrl: "https://idp.example.com/oauth2/authorize",
            clientId: "oidc_client_abc",
            clientSecret: secretValue,
            verifyNow: true,
          }),
        })
      );

      expect(postRes.status).toBe(200);
      const postPayload = await postRes.json();
      expect(postPayload.config.clientSecretConfigured).toBe(true);
      expect(postPayload.config.isActive).toBe(true);
      expect("clientSecret" in postPayload.config).toBe(false);
      expect("ciphertextB64" in postPayload.config).toBe(false);
      expect("nonceB64" in postPayload.config).toBe(false);
      expect(JSON.stringify(postPayload)).not.toContain(secretValue);
      expect(JSON.stringify(postPayload)).not.toContain(ssoCredentials.get(orgId).ciphertext_b64);

      const getRes = await ssoGet(
        new NextRequest(`http://localhost:3000/api/enterprise/sso?orgId=${orgId}`, {
          headers: {
            "x-test-user-id": "usr_admin_iso",
            "x-test-role": "admin",
            "x-test-org-id": orgId,
          },
        })
      );
      expect(getRes.status).toBe(200);
      const getPayload = await getRes.json();
      expect(getPayload.config.clientSecretConfigured).toBe(true);
      expect("clientSecret" in getPayload.config).toBe(false);
      expect(JSON.stringify(getPayload)).not.toContain(secretValue);

      expect(AuditLogger.exportCsv(orgId)).not.toContain(secretValue);
      for (const call of [...logSpy.mock.calls, ...errSpy.mock.calls]) {
        expect(JSON.stringify(call)).not.toContain(secretValue);
      }
    });

    it("rejects unauthorized, non-admin, and cross-organization access and preserves secrets on empty updates", async () => {
      const orgA = crypto.randomUUID();
      const orgB = crypto.randomUUID();
      const orgBSecret = "org_b_only_oidc_secret";
      const { client } = createInMemorySupabaseSsoMock([orgA, orgB]);
      vi.spyOn(supabaseAdminMod, "createAdminClient").mockReturnValue(client as any);

      await SsoService.saveConfig({
        orgId: orgB,
        protocol: "oidc",
        idpIssuer: "https://orgb-idp.example.com",
        ssoLoginUrl: "https://orgb-idp.example.com/authorize",
        clientId: "orgb_client",
        clientSecret: orgBSecret,
      });

      const unauthGet = await ssoGet(
        new NextRequest("http://localhost:3000/api/enterprise/sso", {
          headers: { "x-test-unauthorized": "true" },
        })
      );
      expect(unauthGet.status).toBe(401);

      const memberGet = await ssoGet(
        new NextRequest("http://localhost:3000/api/enterprise/sso", {
          headers: {
            "x-test-user-id": "usr_member",
            "x-test-role": "member",
            "x-test-org-id": orgB,
          },
        })
      );
      expect(memberGet.status).toBe(403);

      const crossGet = await ssoGet(
        new NextRequest(`http://localhost:3000/api/enterprise/sso?orgId=${orgB}`, {
          headers: {
            "x-test-user-id": "usr_admin_a",
            "x-test-role": "admin",
            "x-test-org-id": orgA,
          },
        })
      );
      expect(crossGet.status).toBe(200);
      expect((await crossGet.json()).config).toBeNull();

      await ssoPost(
        new NextRequest("http://localhost:3000/api/enterprise/sso", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-test-user-id": "usr_admin_a",
            "x-test-role": "admin",
            "x-test-org-id": orgA,
          },
          body: JSON.stringify({
            orgId: orgB,
            protocol: "oidc",
            idpIssuer: "https://evil-attacker.example.com",
            ssoLoginUrl: "https://evil-attacker.example.com/login",
            clientId: "evil_client",
            clientSecret: "evil_secret",
          }),
        })
      );

      expect((await SsoService.getConfig(orgB))?.idpIssuer).toBe("https://orgb-idp.example.com");
      await expect(
        SsoService.getServerCredentials(orgB, { caller: "server", authenticatedOrgId: orgA })
      ).rejects.toThrow(/Unauthorized/);

      // Update Org B metadata with whitespace/empty secret -> existing secret is preserved
      const preservedRes = await ssoPost(
        new NextRequest("http://localhost:3000/api/enterprise/sso", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-test-user-id": "usr_admin_b",
            "x-test-role": "admin",
            "x-test-org-id": orgB,
          },
          body: JSON.stringify({
            protocol: "oidc",
            idpIssuer: "https://orgb-idp.example.com",
            ssoLoginUrl: "https://orgb-idp.example.com/authorize/v2",
            clientId: "orgb_client_v2",
            clientSecret: "   ",
          }),
        })
      );
      expect(preservedRes.status).toBe(200);
      expect((await preservedRes.json()).config.clientSecretConfigured).toBe(true);
      const creds = await SsoService.getServerCredentials(orgB, {
        caller: "server",
        authenticatedOrgId: orgB,
      });
      expect(creds.clientId).toBe("orgb_client_v2");
      expect(creds.clientSecret).toBe(orgBSecret);
    });

    it("produces safe explicit errors when OIDC secret or credential format is missing/malformed", async () => {
      const orgId = crypto.randomUUID();
      const { client } = createInMemorySupabaseSsoMock([orgId]);
      vi.spyOn(supabaseAdminMod, "createAdminClient").mockReturnValue(client as any);

      await expect(
        SsoService.getServerCredentials(orgId, { caller: "server", authenticatedOrgId: orgId })
      ).rejects.toThrow(/not configured/i);

      const missingOidcRes = await ssoPost(
        new NextRequest("http://localhost:3000/api/enterprise/sso", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-test-user-id": "usr_admin_missing",
            "x-test-role": "admin",
            "x-test-org-id": orgId,
          },
          body: JSON.stringify({
            protocol: "oidc",
            idpIssuer: "https://idp.missing.example.com",
            ssoLoginUrl: "https://idp.missing.example.com/auth",
            clientId: "client_no_secret",
            verifyNow: true,
          }),
        })
      );
      expect(missingOidcRes.status).toBe(400);
      expect((await missingOidcRes.json()).error).toContain("clientId and clientSecret");
      expect((await SsoService.getConfig(orgId))?.isActive).toBe(false);

      const malformedRes = await ssoPost(
        new NextRequest("http://localhost:3000/api/enterprise/sso", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-test-user-id": "usr_admin_missing",
            "x-test-role": "admin",
            "x-test-org-id": orgId,
          },
          body: JSON.stringify({
            protocol: "oidc",
            idpIssuer: "https://idp.missing.example.com",
            ssoLoginUrl: "https://idp.missing.example.com/auth",
            clientId: "client_no_secret",
            clientSecret: { nested: "bad_secret_object_marker" },
          }),
        })
      );
      expect(malformedRes.status).toBe(400);
      expect(await malformedRes.text()).not.toContain("bad_secret_object_marker");
    });
  });

  describe("3. Forward-Only SQL Migration Static Verification (20261215000001)", () => {
    it("enforces separate credential table, RLS, non-empty/decoded base64 checks, and service_role RPC grants", () => {
      const migrationPath = path.resolve(
        __dirname,
        "../../supabase/migrations/20261215000001_durable_sso_persistence_and_credentials.sql"
      );
      expect(fs.existsSync(migrationPath)).toBe(true);
      const sql = fs.readFileSync(migrationPath, "utf8");

      expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.sso_client_credentials");
      expect(sql).toContain("CHECK (octet_length(decode(nonce_b64, 'base64')) = 12)");
      expect(sql).toContain("CHECK (octet_length(decode(auth_tag_b64, 'base64')) = 16)");
      expect(sql).toContain("ALTER TABLE public.sso_configurations FORCE ROW LEVEL SECURITY;");
      expect(sql).toContain("ALTER TABLE public.sso_client_credentials ENABLE ROW LEVEL SECURITY;");
      expect(sql).toContain("ALTER TABLE public.sso_client_credentials FORCE ROW LEVEL SECURITY;");
      expect(sql).toContain("REVOKE ALL ON TABLE public.sso_client_credentials FROM PUBLIC, anon, authenticated;");
      expect(sql).toContain("GRANT ALL ON TABLE public.sso_client_credentials TO service_role;");
      expect(sql).toContain("CREATE OR REPLACE FUNCTION public.upsert_sso_configuration_atomic(");
      expect(sql).toContain("CREATE OR REPLACE FUNCTION public.verify_sso_configuration_atomic(");
      expect(sql).toContain("CREATE OR REPLACE FUNCTION public.rotate_sso_credential_key_atomic(");
      expect(sql.match(/SECURITY DEFINER/g)?.length).toBe(3);
      expect(sql.match(/SET search_path = ''/g)?.length).toBe(3);
    });
  });
});
