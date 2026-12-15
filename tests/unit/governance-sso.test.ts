import { describe, it, expect, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { AuditLogger } from "@/lib/audit/logger";
import { SsoService } from "@/lib/enterprise/sso";
import { GET as ssoGet, POST as ssoPost } from "@/app/api/enterprise/sso/route";

describe("Enterprise Governance, Audit Logs & SSO Protocol", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("should record immutable audit events and support search and CSV export", () => {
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

  it("should validate SSO configuration parameters and reject malformed URIs", () => {
    expect(() => {
      SsoService.saveConfig({
        orgId: "ws-bad-uri",
        protocol: "saml",
        idpIssuer: "invalid-uri-scheme",
        ssoLoginUrl: "https://idp.example.com/sso",
      });
    }).toThrow(/Invalid IdP Issuer URI/);
  });

  it("should validate inbound SAML/OIDC assertions against issuer, audience, and time claims", () => {
    const config = SsoService.saveConfig({
      orgId: "ws-sso-verified",
      protocol: "saml",
      idpIssuer: "https://idp.okta.com/app/123",
      ssoLoginUrl: "https://idp.okta.com/app/123/sso",
    });

    const now = Math.floor(Date.now() / 1000);

    // 1. Valid Assertion
    const validResult = SsoService.validateInboundAssertion("ws-sso-verified", {
      issuer: "https://idp.okta.com/app/123",
      audience: config.spEntityId,
      email: "engineer@enterprise.com",
      name: "Lead Engineer",
      notBefore: now - 30,
      notOnOrAfter: now + 300,
    });

    expect(validResult.valid).toBe(true);
    expect(validResult.claims?.email).toBe("engineer@enterprise.com");

    // 2. Issuer Mismatch should fail
    const badIssuerResult = SsoService.validateInboundAssertion("ws-sso-verified", {
      issuer: "https://malicious-idp.com",
      audience: config.spEntityId,
      email: "engineer@enterprise.com",
    });
    expect(badIssuerResult.valid).toBe(false);
    expect(badIssuerResult.error).toContain("SSO Issuer mismatch");

    // 3. Expired Assertion should fail
    const expiredResult = SsoService.validateInboundAssertion("ws-sso-verified", {
      issuer: "https://idp.okta.com/app/123",
      audience: config.spEntityId,
      email: "engineer@enterprise.com",
      notOnOrAfter: now - 120, // Expired beyond 60s skew tolerance
    });
    expect(expiredResult.valid).toBe(false);
    expect(expiredResult.error).toContain("expired");
  });

  it("never exposes SSO clientSecret in API GET/POST responses or server getConfig()", async () => {
    const orgId = `ws_sso_secret_isolation_${Date.now()}`;
    const secretValue = "oidc_super_secret_value_987654";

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
    expect(JSON.stringify(postPayload)).not.toContain(secretValue);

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

    const publicConfig = SsoService.getConfig(orgId);
    expect(publicConfig).toBeDefined();
    expect("clientSecret" in (publicConfig as object)).toBe(false);
    expect(JSON.stringify(publicConfig)).not.toContain(secretValue);

    const auditCsv = AuditLogger.exportCsv(orgId);
    expect(auditCsv).not.toContain(secretValue);

    for (const call of [...logSpy.mock.calls, ...errSpy.mock.calls]) {
      expect(JSON.stringify(call)).not.toContain(secretValue);
    }
  });

  it("rejects unauthorized, non-admin, and cross-organization SSO config and credential access", async () => {
    const orgA = `ws_sso_org_a_${Date.now()}`;
    const orgB = `ws_sso_org_b_${Date.now()}`;
    const orgBSecret = "org_b_only_oidc_secret";

    SsoService.saveConfig({
      orgId: orgB,
      protocol: "oidc",
      idpIssuer: "https://orgb-idp.example.com",
      ssoLoginUrl: "https://orgb-idp.example.com/authorize",
      clientId: "orgb_client",
      clientSecret: orgBSecret,
    });

    // Unauthenticated access denied
    const unauthGet = await ssoGet(
      new NextRequest("http://localhost:3000/api/enterprise/sso", {
        headers: { "x-test-unauthorized": "true" },
      })
    );
    expect(unauthGet.status).toBe(401);

    // Ordinary member denied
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

    // Cross-org admin trying to pass orgB via query/body cannot read or overwrite orgB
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
    const crossGetJson = await crossGet.json();
    expect(crossGetJson.config).toBeNull();
    expect(JSON.stringify(crossGetJson)).not.toContain(orgBSecret);

    const crossPost = await ssoPost(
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
    expect(crossPost.status).toBe(200);
    // Org B's config must remain untouched
    expect(SsoService.getConfig(orgB)?.idpIssuer).toBe("https://orgb-idp.example.com");
    expect(
      SsoService.getServerCredentials(orgB, { caller: "server", authenticatedOrgId: orgB }).clientSecret
    ).toBe(orgBSecret);

    // Server credential retrieval enforces tenant isolation
    expect(() =>
      SsoService.getServerCredentials(orgB, { caller: "server", authenticatedOrgId: orgA })
    ).toThrow(/Unauthorized/);
    expect(() =>
      SsoService.getServerCredentials(orgB, { caller: "server", authenticatedOrgId: "" })
    ).toThrow(/Unauthorized/);
  });

  it("preserves existing encrypted SSO secret when updated without a replacement secret", async () => {
    const orgId = `ws_sso_preserve_${Date.now()}`;
    const originalSecret = "initial_encrypted_secret_xyz";

    const firstSave = SsoService.saveConfig({
      orgId,
      protocol: "oidc",
      idpIssuer: "https://idp.preserve.example.com",
      ssoLoginUrl: "https://idp.preserve.example.com/auth",
      clientId: "client_v1",
      clientSecret: originalSecret,
    });
    expect(firstSave.clientSecretConfigured).toBe(true);

    // Update config without providing clientSecret (omitted & empty string)
    const updateOmitted = SsoService.saveConfig({
      orgId,
      protocol: "oidc",
      idpIssuer: "https://idp.preserve.example.com",
      ssoLoginUrl: "https://idp.preserve.example.com/auth/v2",
      clientId: "client_v2",
    });
    expect(updateOmitted.clientSecretConfigured).toBe(true);

    const updateEmpty = await ssoPost(
      new NextRequest("http://localhost:3000/api/enterprise/sso", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-test-user-id": "usr_admin_preserve",
          "x-test-role": "admin",
          "x-test-org-id": orgId,
        },
        body: JSON.stringify({
          protocol: "oidc",
          idpIssuer: "https://idp.preserve.example.com",
          ssoLoginUrl: "https://idp.preserve.example.com/auth/v3",
          clientId: "client_v3",
          clientSecret: "   ",
        }),
      })
    );
    expect(updateEmpty.status).toBe(200);
    const updateEmptyJson = await updateEmpty.json();
    expect(updateEmptyJson.config.clientSecretConfigured).toBe(true);
    expect("clientSecret" in updateEmptyJson.config).toBe(false);

    // Server-side retrieval still yields the original decrypted secret
    const creds = SsoService.getServerCredentials(orgId, {
      caller: "server",
      authenticatedOrgId: orgId,
    });
    expect(creds.clientId).toBe("client_v3");
    expect(creds.clientSecret).toBe(originalSecret);
  });

  it("produces safe explicit errors for missing or malformed SSO credentials without leaking data", async () => {
    const orgId = `ws_sso_missing_${Date.now()}`;

    expect(() =>
      SsoService.getServerCredentials(orgId, { caller: "server", authenticatedOrgId: orgId })
    ).toThrow(/not configured/i);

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
    const missingJson = await missingOidcRes.json();
    expect(missingJson.error).toContain("clientId and clientSecret");
    expect(SsoService.getConfig(orgId)?.isActive).toBe(false);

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
    const malformedText = await malformedRes.text();
    expect(malformedText).not.toContain("bad_secret_object_marker");
  });
});
