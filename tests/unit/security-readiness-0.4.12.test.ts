import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import crypto from "crypto";
import fs from "fs";
import path from "path";

import {
  GET as conversationsGet,
  POST as conversationsPost,
  DELETE as conversationsDelete,
} from "@/app/api/conversations/route";
import { POST as notifyEmailPost } from "@/app/api/auth/notify-email/route";
import { GET as oauthCheckGet } from "@/app/api/auth/oauth-check/route";
import { GET as auditGet } from "@/app/api/enterprise/audit/route";
import { GET as ssoGet, POST as ssoPost } from "@/app/api/enterprise/sso/route";
import { POST as knowledgeDocsPost } from "@/app/api/knowledge/documents/route";
import { KnowledgeService } from "@/lib/knowledge/knowledge-service";
import { POST as workflowRunPost } from "@/app/api/workflows/[id]/run/route";
import { POST as workflowApprovePost } from "@/app/api/workflows/[id]/approve/route";
import { WorkflowEngine } from "@/lib/workflows/workflow-engine";
import { WorkspaceService } from "@/lib/workspaces/workspace-service";
import { MediaStorageService } from "@/lib/ai/creative/media-storage";
import { GET as mediaGet } from "@/app/api/media/[id]/route";
import { WebResearchService } from "@/lib/research/search-adapter";
import { ZeroGpuGradioClient } from "@/lib/ai/creative/hf-gradio-client";
import { BillingService } from "@/lib/billing/razorpay";
import { POST as billingWebhookPost } from "@/app/api/billing/webhook/route";
import { EntitlementEngine } from "@/lib/entitlements/engine";
import { POST as v1ChatPost } from "@/app/api/v1/chat/completions/route";
import { DELETE as v1KeyDelete } from "@/app/api/v1/keys/[id]/route";
import { GET as memoryGet, DELETE as memoryDelete } from "@/app/api/memory/route";
import { ApiKeyService } from "@/lib/developer/api-keys";
import { MemoryService } from "@/lib/memory/memory-service";
import * as supabaseAdminMod from "@/lib/supabase/admin";

describe("NEXORA 0.4.12 — Production Security Readiness Regression Suite", () => {
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;

  beforeEach(() => {
    process.env = { ...originalEnv };
    EntitlementEngine.resetUsageForTesting();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe("1. Conversations Route Authentication & Ownership Isolation", () => {
    it("blocks unauthenticated DELETE with HTTP 401 and blocks cross-user DELETE/overwrite with HTTP 403", async () => {
      const convId = `conv_sec_${Date.now()}`;

      // Owner creates conversation
      const createReq = new NextRequest("http://localhost:3000/api/conversations", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-test-user-id": "usr_conv_owner" },
        body: JSON.stringify({ id: convId, title: "Owner Private Thread" }),
      });
      const createRes = await conversationsPost(createReq);
      expect(createRes.status).toBe(201);

      // Anonymous user cannot delete
      const anonDeleteReq = new NextRequest(`http://localhost:3000/api/conversations?id=${convId}`, {
        method: "DELETE",
        headers: { "x-test-unauthorized": "true" },
      });
      const anonDeleteRes = await conversationsDelete(anonDeleteReq);
      expect(anonDeleteRes.status).toBe(401);

      // Attacker cannot delete
      const attackerDeleteReq = new NextRequest(`http://localhost:3000/api/conversations?id=${convId}`, {
        method: "DELETE",
        headers: { "x-test-user-id": "usr_conv_attacker" },
      });
      const attackerDeleteRes = await conversationsDelete(attackerDeleteReq);
      expect(attackerDeleteRes.status).toBe(403);

      // Attacker cannot overwrite owner's conversation ID
      const attackerOverwriteReq = new NextRequest("http://localhost:3000/api/conversations", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-test-user-id": "usr_conv_attacker" },
        body: JSON.stringify({ id: convId, title: "Hijacked" }),
      });
      const attackerOverwriteRes = await conversationsPost(attackerOverwriteReq);
      expect(attackerOverwriteRes.status).toBe(403);

      // Owner still sees unmodified title and can delete
      const ownerGetRes = await conversationsGet(
        new NextRequest(`http://localhost:3000/api/conversations?id=${convId}`, {
          headers: { "x-test-user-id": "usr_conv_owner" },
        })
      );
      expect(ownerGetRes.status).toBe(200);
      const ownerGetJson = await ownerGetRes.json();
      expect(ownerGetJson.conversation.title).toBe("Owner Private Thread");

      const ownerDelRes = await conversationsDelete(
        new NextRequest(`http://localhost:3000/api/conversations?id=${convId}`, {
          method: "DELETE",
          headers: { "x-test-user-id": "usr_conv_owner" },
        })
      );
      expect(ownerDelRes.status).toBe(200);
    });
  });

  describe("2. Auth Notification & OAuth Check Hardening", () => {
    it("requires auth on account_updated and redacts OTP/token content from POST responses", async () => {
      const unauthUpdateReq = new NextRequest("http://localhost:3000/api/auth/notify-email", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-test-unauthorized": "true" },
        body: JSON.stringify({ action: "account_updated", email: "victim@example.com" }),
      });
      const unauthUpdateRes = await notifyEmailPost(unauthUpdateReq);
      expect(unauthUpdateRes.status).toBe(401);

      const otpReq = new NextRequest("http://localhost:3000/api/auth/notify-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "phone_otp", phone: "+919999999999", otpCode: "654321" }),
      });
      const otpRes = await notifyEmailPost(otpReq);
      expect(otpRes.status).toBe(200);
      const otpBody = await otpRes.text();
      expect(otpBody).not.toContain("654321");
      expect(otpBody).not.toContain("htmlContent");
    });

    it("rejects arbitrary OAuth provider parameters to prevent path injection", async () => {
      const req = new NextRequest("http://localhost:3000/api/auth/oauth-check?provider=evil/../../admin");
      const res = await oauthCheckGet(req);
      expect(res.status).toBe(400);
    });
  });

  describe("3. Enterprise Admin Org Boundary & Secret Redaction", () => {
    it("denies audit and SSO routes when verified orgId is empty", async () => {
      const auditReq = new NextRequest("http://localhost:3000/api/enterprise/audit", {
        headers: { "x-test-user-id": "usr_orgless_admin", "x-test-role": "admin", "x-test-org-id": "" },
      });
      const auditRes = await auditGet(auditReq);
      expect(auditRes.status).toBe(403);

      const ssoReq = new NextRequest("http://localhost:3000/api/enterprise/sso", {
        headers: { "x-test-user-id": "usr_orgless_admin", "x-test-role": "admin", "x-test-org-id": "" },
      });
      const ssoRes = await ssoGet(ssoReq);
      expect(ssoRes.status).toBe(403);
    });

    it("redacts SSO clientSecret in GET/POST responses for legitimate org admins", async () => {
      process.env.SSO_ENCRYPTION_KEY =
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
      process.env.SSO_ENCRYPTION_KEY_VERSION = "v1";
      process.env.NEXT_PUBLIC_SUPABASE_URL = "https://mock-staging.supabase.co";
      process.env.SUPABASE_SECRET_KEY = "sb_secret_mock_unit_key_0123456789abcdef";

      const orgId = crypto.randomUUID();
      const ssoConfigs = new Map<string, any>();
      const ssoCreds = new Map<string, any>();

      vi.spyOn(supabaseAdminMod, "createAdminClient").mockReturnValue({
        rpc: async (fnName: string, args: any) => {
          if (fnName === "upsert_sso_configuration_atomic") {
            const hasNewSecret = Boolean(args.p_ciphertext_b64);
            if (hasNewSecret) {
              ssoCreds.set(args.p_org_id, {
                org_id: args.p_org_id,
                credential_purpose: "oidc_client_secret",
                encryption_version: args.p_encryption_version,
                key_version: args.p_key_version,
                nonce_b64: args.p_nonce_b64,
                auth_tag_b64: args.p_auth_tag_b64,
                ciphertext_b64: args.p_ciphertext_b64,
              });
            }
            const row = {
              org_id: args.p_org_id,
              protocol: args.p_protocol,
              idp_issuer: args.p_idp_issuer,
              sso_login_url: args.p_sso_login_url,
              sp_entity_id: args.p_sp_entity_id,
              acs_url: args.p_acs_url,
              certificate_pem: args.p_certificate_pem,
              client_id: args.p_client_id,
              client_secret_configured: hasNewSecret || ssoCreds.has(args.p_org_id),
              is_active: false,
              verified_at: null,
              updated_at: new Date().toISOString(),
            };
            ssoConfigs.set(args.p_org_id, row);
            return { data: row, error: null };
          }
          return { data: null, error: null };
        },
        from: (table: string) => ({
          select: () => ({
            eq: (_col: string, val: string) => ({
              maybeSingle: async () => ({
                data: table === "sso_configurations" ? ssoConfigs.get(val) ?? null : null,
                error: null,
              }),
            }),
          }),
        }),
      } as any);

      const postRes = await ssoPost(
        new NextRequest("http://localhost:3000/api/enterprise/sso", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-test-user-id": "usr_real_admin",
            "x-test-role": "admin",
            "x-test-org-id": orgId,
          },
          body: JSON.stringify({
            protocol: "oidc",
            idpIssuer: "https://login.example.com",
            ssoLoginUrl: "https://login.example.com/oauth2/authorize",
            clientId: "client_123",
            clientSecret: "super_sensitive_oidc_secret",
          }),
        })
      );
      expect(postRes.status).toBe(200);
      const postJson = await postRes.json();
      expect(postJson.config.clientSecretConfigured).toBe(true);
      expect(postJson.config.clientSecret).toBeUndefined();
      expect(JSON.stringify(postJson)).not.toContain("super_sensitive_oidc_secret");

      const getRes = await ssoGet(
        new NextRequest("http://localhost:3000/api/enterprise/sso", {
          headers: {
            "x-test-user-id": "usr_real_admin",
            "x-test-role": "admin",
            "x-test-org-id": orgId,
          },
        })
      );
      expect(getRes.status).toBe(200);
      const getJson = await getRes.json();
      expect(getJson.config.clientSecretConfigured).toBe(true);
      expect(getJson.config.clientSecret).toBeUndefined();
      expect(JSON.stringify(getJson)).not.toContain("super_sensitive_oidc_secret");
    });
  });

  describe("4. Knowledge, Workflow, & Invitation Cross-Tenant Isolation", () => {
    it("blocks indexing documents into another user's private collection", async () => {
      const ownerCol = KnowledgeService.createCollection({
        name: "Owner Private KB",
        description: "Restricted",
        userId: "usr_kb_owner",
        orgId: "org_a",
        isWorkspaceShared: false,
      });

      const intruderRes = await knowledgeDocsPost(
        new NextRequest("http://localhost:3000/api/knowledge/documents", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-test-user-id": "usr_kb_intruder",
            "x-test-org-id": "org_a",
          },
          body: JSON.stringify({
            collectionId: ownerCol.id,
            title: "Poisoned Doc",
            rawText: "Malicious RAG injection",
          }),
        })
      );
      expect(intruderRes.status).toBe(400);
      const intruderJson = await intruderRes.json();
      expect(intruderJson.error).toContain("Unauthorized");
    });

    it("blocks Knowledge URL ingestion redirect SSRF toward cloud metadata IP", async () => {
      global.fetch = vi.fn().mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/iam/" },
        })
      );

      await expect(
        KnowledgeService.ingestUrlContent("https://public-docs-origin.org/guide.txt")
      ).rejects.toThrow(/SSRF/i);
    });

    it("blocks cross-tenant workflow execution and approval", async () => {
      const wf = WorkflowEngine.saveWorkflow({
        name: "Org Alpha Deployment",
        description: "Requires approval",
        userId: "usr_alpha_owner",
        orgId: "org_alpha",
        steps: [
          { id: "s1", name: "Input", type: "user_input", nextStepId: "s2" },
          { id: "s2", name: "Approve", type: "human_approval", approvalRoleRequired: "admin", nextStepId: "s3" },
          { id: "s3", name: "Done", type: "final_output" },
        ],
      });

      // Org Beta cannot execute Org Alpha workflow
      const betaRunRes = await workflowRunPost(
        new NextRequest(`http://localhost:3000/api/workflows/${wf.id}/run`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-test-user-id": "usr_beta_member",
            "x-test-org-id": "org_beta",
          },
          body: JSON.stringify({ input: {} }),
        }),
        { params: { id: wf.id } }
      );
      expect(betaRunRes.status).toBe(400);

      // Owner executes and pauses at approval
      const ownerRunRes = await workflowRunPost(
        new NextRequest(`http://localhost:3000/api/workflows/${wf.id}/run`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-test-user-id": "usr_alpha_owner",
            "x-test-org-id": "org_alpha",
          },
          body: JSON.stringify({ input: {} }),
        }),
        { params: { id: wf.id } }
      );
      expect(ownerRunRes.status).toBe(200);
      const { run } = await ownerRunRes.json();
      expect(run.status).toBe("paused_approval");

      // Cross-tenant Admin from Org Beta cannot approve Org Alpha run
      const crossApproveRes = await workflowApprovePost(
        new NextRequest(`http://localhost:3000/api/workflows/${run.runId}/approve`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-test-user-id": "usr_beta_admin",
            "x-test-role": "admin",
            "x-test-org-id": "org_beta",
          },
          body: JSON.stringify({ stepId: "s2" }),
        }),
        { params: { id: run.runId } }
      );
      expect(crossApproveRes.status).toBe(400);
      const crossApproveJson = await crossApproveRes.json();
      expect(crossApproveJson.error).toContain("Cross-tenant");
    });

    it("rejects workspace invitation acceptance when email does not match invited recipient", () => {
      const { workspace } = WorkspaceService.createWorkspace({
        name: "Acme Org",
        slug: `acme-org-${Date.now()}`,
        creatorUserId: "usr_acme_owner",
        creatorName: "Owner",
        creatorEmail: "owner@acme.test",
      });
      const { rawToken } = WorkspaceService.createInvitation(
        workspace.id,
        "owner",
        "alice@acme.test",
        "member"
      );

      expect(() =>
        WorkspaceService.acceptInvitation(rawToken, {
          id: "usr_eve",
          name: "Eve",
          email: "eve@attacker.test",
        })
      ).toThrow(/email mismatch/i);
    });
  });

  describe("5. Private Media Ownership & Magic-String Bypass Removal", () => {
    it("blocks deleteMedia with null/undefined userId and blocks spoofed 'admin'/'system' at media route", async () => {
      const mediaId = `med_private_${Date.now()}`;
      await MediaStorageService.saveMedia({
        id: mediaId,
        userId: "usr_media_owner",
        buffer: Buffer.from("PRIVATE_MEDIA"),
        type: "image",
        mimeType: "image/png",
      });

      // Null requester must NOT delete
      expect(MediaStorageService.deleteMedia(mediaId, null)).toBe(false);
      expect(MediaStorageService.deleteMedia(mediaId, "system")).toBe(false);
      expect(MediaStorageService.deleteMedia(mediaId, "admin")).toBe(false);

      // Route must reject requester claiming userId="admin" via { isAdmin: false }
      const adminSpoofRes = await mediaGet(
        new NextRequest(`http://localhost:3000/api/media/${mediaId}`, {
          headers: { "x-test-user-id": "admin" },
        }),
        { params: { id: mediaId } }
      );
      expect(adminSpoofRes.status).toBe(403);

      // Legitimate owner succeeds on cleanup
      expect(MediaStorageService.deleteMedia(mediaId, "usr_media_owner")).toBe(true);
    });
  });

  describe("6. Extended SSRF & Hugging Face Host Spoofing Protection", () => {
    it("blocks userinfo smuggling, IPv4-mapped IPv6, integer/hex IPs, and zero-address", () => {
      expect(WebResearchService.isUrlSafe("https://trusted.org@127.0.0.1/secret")).toBe(false);
      expect(WebResearchService.isUrlSafe("http://[::ffff:127.0.0.1]/")).toBe(false);
      expect(WebResearchService.isUrlSafe("http://[::ffff:7f00:1]/")).toBe(false);
      expect(WebResearchService.isUrlSafe("http://[::ffff:169.254.169.254]/latest")).toBe(false);
      expect(WebResearchService.isUrlSafe("http://2130706433/")).toBe(false);
      expect(WebResearchService.isUrlSafe("http://0x7f000001/")).toBe(false);
      expect(WebResearchService.isUrlSafe("http://0.0.0.0/")).toBe(false);
      expect(WebResearchService.isUrlSafe("https://en.wikipedia.org/wiki/Cryptography")).toBe(true);
    });

    it("rejects spoofed .hf.space substrings containing metadata IPs", () => {
      const spoofedSpace = ZeroGpuGradioClient.getSpaceHost("169.254.169.254/evil.hf.space");
      expect(() =>
        ZeroGpuGradioClient.validateSafeMediaUrl(
          `https://${spoofedSpace}/file=/tmp/a.png`,
          "black-forest-labs-flux-1-schnell.hf.space"
        )
      ).toThrow(/SSRF blocked/i);
    });
  });

  describe("7. Billing Fail-Closed Credentials & Webhook Hardening", () => {
    it("fails closed on createOrder when Razorpay credentials are missing", async () => {
      delete process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID;
      delete process.env.RAZORPAY_KEY_ID;
      delete process.env.RAZORPAY_KEY_SECRET;
      (BillingService as any).instance = null;

      await expect(
        BillingService.createOrder({
          planTier: "pro",
          userId: "usr_billing_1",
          userEmail: "billing@example.com",
        })
      ).rejects.toThrow(/not configured/i);
    });

    it("rejects webhooks lacking a deterministic event ID and enforces replay idempotency", async () => {
      process.env.RAZORPAY_WEBHOOK_SECRET = "whsec_unit_secret_0412";
      // Prevent offline Supabase insert attempts during unit test
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      delete process.env.SUPABASE_SECRET_KEY;

      const noIdBody = JSON.stringify({ event: "payment.captured" });
      const noIdSig = crypto
        .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
        .update(noIdBody)
        .digest("hex");

      const noIdRes = await billingWebhookPost(
        new NextRequest("http://localhost:3000/api/billing/webhook", {
          method: "POST",
          headers: { "x-razorpay-signature": noIdSig },
          body: noIdBody,
        })
      );
      expect(noIdRes.status).toBe(400);

      const validBody = JSON.stringify({ id: "evt_replay_guard_01", event: "subscription.charged" });
      const validSig = crypto
        .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
        .update(validBody)
        .digest("hex");

      const firstRes = await billingWebhookPost(
        new NextRequest("http://localhost:3000/api/billing/webhook", {
          method: "POST",
          headers: { "x-razorpay-signature": validSig },
          body: validBody,
        })
      );
      expect(firstRes.status).toBe(200);

      const replayRes = await billingWebhookPost(
        new NextRequest("http://localhost:3000/api/billing/webhook", {
          method: "POST",
          headers: { "x-razorpay-signature": validSig },
          body: validBody,
        })
      );
      expect(replayRes.status).toBe(200);
      const replayJson = await replayRes.json();
      expect(replayJson.message).toContain("already processed");
    });
  });

  describe("8. Atomic Quota Tracking & Concurrency Enforcement", () => {
    it("prevents concurrent quota exhaustion bypass on free tier and releases aborted reservations", async () => {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      const quotaUser = `usr_quota_${Date.now()}`;

      // Free dailyMessageLimit = 10 -> exhaust 9 units first
      for (let i = 0; i < 9; i++) {
        const resId = await EntitlementEngine.reserveQuota(quotaUser, "message", { planTier: "free" });
        await EntitlementEngine.reconcileReservation(resId);
      }

      // Fire 3 concurrent reservations for the final 10th slot -> only 1 may succeed
      const burst = await Promise.allSettled([
        EntitlementEngine.reserveQuota(quotaUser, "message", { planTier: "free" }),
        EntitlementEngine.reserveQuota(quotaUser, "message", { planTier: "free" }),
        EntitlementEngine.reserveQuota(quotaUser, "message", { planTier: "free" }),
      ]);

      const fulfilled = burst.filter((r) => r.status === "fulfilled") as PromiseFulfilledResult<string>[];
      const rejected = burst.filter((r) => r.status === "rejected");
      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(2);

      // Releasing the final reservation frees the 10th slot cleanly
      const released = await EntitlementEngine.releaseReservation(fulfilled[0].value);
      expect(released).toBe(true);
      expect(EntitlementEngine.getTrackedUsage(quotaUser).dailyMessages).toBe(9);
    });
  });

  describe("9. Forward-Only Security Hardening Migration Static Validation", () => {
    it("enables RLS on unprotected core tables, secures telemetry INSERT, and defines atomic reserve_user_quota", () => {
      const migrationPath = path.resolve(
        process.cwd(),
        "supabase/migrations/20261209000001_production_security_readiness_hardening.sql"
      );
      const sql = fs.readFileSync(migrationPath, "utf8");

      expect(sql).toContain("ALTER TABLE public.plans ENABLE ROW LEVEL SECURITY");
      expect(sql).toContain("ALTER TABLE public.quota_reservations ENABLE ROW LEVEL SECURITY");
      expect(sql).toContain("ALTER TABLE public.model_registry_audit_events ENABLE ROW LEVEL SECURITY");
      expect(sql).toContain("ALTER TABLE public.usage_quota_counters ENABLE ROW LEVEL SECURITY");
      expect(sql).toContain("ON public.ai_telemetry_events FOR INSERT\n    TO service_role");
      expect(sql).toContain("CREATE OR REPLACE FUNCTION public.reserve_user_quota");
      expect(sql).toContain("CREATE OR REPLACE FUNCTION public.reconcile_user_quota");
      expect(sql).toContain("CREATE OR REPLACE FUNCTION public.release_user_quota");
      expect(sql).toContain("SECURITY DEFINER\nSET search_path = ''");
      expect(sql).toContain(
        "REVOKE ALL ON FUNCTION public.reserve_user_quota(UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated"
      );
      expect(sql).toContain(
        "REVOKE ALL ON FUNCTION public.reconcile_user_quota(TEXT) FROM PUBLIC, anon, authenticated"
      );
      expect(sql).toContain(
        "REVOKE ALL ON FUNCTION public.release_user_quota(TEXT) FROM PUBLIC, anon, authenticated"
      );
      expect(sql).toContain("CREATE UNIQUE INDEX IF NOT EXISTS idx_subscriptions_user_unique");
      expect(sql).toContain("CREATE OR REPLACE FUNCTION public.claim_webhook_event");
      expect(sql).toContain("CREATE OR REPLACE FUNCTION public.process_razorpay_webhook_tx");
      expect(sql).toContain("CREATE OR REPLACE FUNCTION public.fail_webhook_event");
      expect(sql).toContain('DROP POLICY IF EXISTS "Users manage own API keys" ON public.api_keys');
    });
  });

  describe("10. NEXORA 0.4.13 Webhook Retryability, Production Quota Fail-Closed & Gradio Token Redirect Protection", () => {
    it("allows safe retry when webhook processing fails without double-applying succeeded events", async () => {
      process.env.RAZORPAY_WEBHOOK_SECRET = "whsec_retry_test_0413";
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      delete process.env.SUPABASE_SECRET_KEY;

      const eventId = `evt_retry_${Date.now()}`;
      const body = JSON.stringify({ id: eventId, event: "subscription.charged" });
      const sig = crypto
        .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
        .update(body)
        .digest("hex");

      const spy = vi
        .spyOn(BillingService, "processWebhookEvent")
        .mockRejectedValueOnce(new Error("Transient subscription write timeout"))
        .mockResolvedValueOnce({ updated: true, action: "activated:pro" });

      // 1. First delivery fails -> HTTP 500, claim rolled back
      const failRes = await billingWebhookPost(
        new NextRequest("http://localhost:3000/api/billing/webhook", {
          method: "POST",
          headers: { "x-razorpay-signature": sig },
          body,
        })
      );
      expect(failRes.status).toBe(500);

      // 2. Retry succeeds -> HTTP 200
      const retryRes = await billingWebhookPost(
        new NextRequest("http://localhost:3000/api/billing/webhook", {
          method: "POST",
          headers: { "x-razorpay-signature": sig },
          body,
        })
      );
      expect(retryRes.status).toBe(200);
      expect(spy).toHaveBeenCalledTimes(2);

      // 3. Subsequent duplicate after success is ignored idempotently -> processWebhookEvent not called again
      const dupRes = await billingWebhookPost(
        new NextRequest("http://localhost:3000/api/billing/webhook", {
          method: "POST",
          headers: { "x-razorpay-signature": sig },
          body,
        })
      );
      expect(dupRes.status).toBe(200);
      const dupJson = await dupRes.json();
      expect(dupJson.message).toContain("already processed");
      expect(spy).toHaveBeenCalledTimes(2);
    });

    it("deduplicates concurrent webhook deliveries for the same eventId", async () => {
      process.env.RAZORPAY_WEBHOOK_SECRET = "whsec_conc_test_0413";
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      delete process.env.SUPABASE_SECRET_KEY;

      const eventId = `evt_conc_${Date.now()}`;
      const body = JSON.stringify({ id: eventId, event: "payment.captured" });
      const sig = crypto
        .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
        .update(body)
        .digest("hex");

      const spy = vi.spyOn(BillingService, "processWebhookEvent").mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 25));
        return { updated: true, action: "activated:pro" };
      });

      const [r1, r2] = await Promise.all([
        billingWebhookPost(
          new NextRequest("http://localhost:3000/api/billing/webhook", {
            method: "POST",
            headers: { "x-razorpay-signature": sig },
            body,
          })
        ),
        billingWebhookPost(
          new NextRequest("http://localhost:3000/api/billing/webhook", {
            method: "POST",
            headers: { "x-razorpay-signature": sig },
            body,
          })
        ),
      ]);

      expect([r1.status, r2.status].sort((a, b) => a - b)).toEqual([200, 409]);
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it("fails closed in production when persistent quota database is unavailable", async () => {
      (process.env as any).NODE_ENV = "production";
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      delete process.env.SUPABASE_SECRET_KEY;

      await expect(
        EntitlementEngine.reserveQuota("usr_prod_quota", "message", { planTier: "free" })
      ).rejects.toThrow(/Persistent quota database is required in production/i);
    });

    it("prevents ZeroGpuGradioClient.runJob from following external redirects with HF_TOKEN", async () => {
      global.fetch = vi.fn().mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://evil-exfil.example.com/steal-token" },
        })
      );

      await expect(
        ZeroGpuGradioClient.runJob({
          spaceId: "black-forest-labs/FLUX.1-schnell",
          fnIndex: 0,
          data: ["test"],
          token: "hf_secret_should_never_leak",
        })
      ).rejects.toThrow(/SSRF blocked/i);

      expect(global.fetch).toHaveBeenCalledTimes(1);
    });
  });

  describe("11. NEXORA 0.4.14 Pre-Staging Cross-Instance Webhook, Quota API-Key, SSRF Range & Tenant Coverage", () => {
    it("enforces durable Supabase RPC webhook states (in_flight -> 409, reclaimed -> 200, already_completed -> 200, claim error -> 500)", async () => {
      process.env.RAZORPAY_WEBHOOK_SECRET = "whsec_durable_rpc_0414";
      process.env.NEXT_PUBLIC_SUPABASE_URL = "https://mock-staging.supabase.co";
      process.env.SUPABASE_SECRET_KEY = "sb_secret_mock_unit_key_0123456789abcdef";
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;

      const userUuid = "11111111-1111-4111-8111-111111111111";
      const rpcCalls: string[] = [];

      const mockRpc = vi.fn(async (fnName: string) => {
        rpcCalls.push(fnName);
        if (fnName === "claim_webhook_event") {
          const callIdx = rpcCalls.filter((c) => c === "claim_webhook_event").length;
          if (callIdx === 1) return { data: "in_flight", error: null };
          if (callIdx === 2) return { data: "reclaimed", error: null };
          if (callIdx === 3) return { data: "already_completed", error: null };
          return { data: null, error: { message: "Database connection unavailable" } };
        }
        if (fnName === "process_razorpay_webhook_tx") {
          return { data: "completed", error: null };
        }
        return { data: true, error: null };
      });

      vi.spyOn(supabaseAdminMod, "createAdminClient").mockReturnValue({ rpc: mockRpc } as any);

      const makeSignedReq = (eventId: string) => {
        const body = JSON.stringify({
          id: eventId,
          event: "subscription.charged",
          payload: {
            subscription: {
              entity: { id: "sub_test_1", status: "active", notes: { userId: userUuid, planTier: "pro" } },
            },
          },
        });
        const sig = crypto
          .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET!)
          .update(body)
          .digest("hex");
        return new NextRequest("http://localhost:3000/api/billing/webhook", {
          method: "POST",
          headers: { "x-razorpay-signature": sig },
          body,
        });
      };

      // 1. Concurrent worker already holds active lease -> 409 Conflict (no duplicate tx)
      const resInFlight = await billingWebhookPost(makeSignedReq("evt_rpc_in_flight"));
      expect(resInFlight.status).toBe(409);

      // 2. Expired crash lease reclaimed -> ACID tx completes & activates pro (200)
      const resReclaimed = await billingWebhookPost(makeSignedReq("evt_rpc_reclaim"));
      expect(resReclaimed.status).toBe(200);
      const reclaimedJson = await resReclaimed.json();
      expect(reclaimedJson.action).toBe("activated:pro");

      // 3. Replay after completion -> 200 already processed (does NOT call process_razorpay_webhook_tx)
      const resCompleted = await billingWebhookPost(makeSignedReq("evt_rpc_done"));
      expect(resCompleted.status).toBe(200);
      expect(rpcCalls.filter((c) => c === "process_razorpay_webhook_tx").length).toBe(1);

      // 4. DB failure during claim -> fail closed 500
      const resDbErr = await billingWebhookPost(makeSignedReq("evt_rpc_dberr"));
      expect(resDbErr.status).toBe(500);
    });

    it("enforces message quota on /api/v1/chat/completions (no API-key quota bypass)", async () => {
      ApiKeyService.resetForTesting();
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      const apiUser = `usr_api_quota_${Date.now()}`;
      const { rawSecret } = ApiKeyService.createApiKey({
        name: "Quota Test Key",
        userId: apiUser,
        scopes: ["chat:write"],
      });

      // Exhaust 10 free daily messages directly for this user
      for (let i = 0; i < 10; i++) {
        const rid = await EntitlementEngine.reserveQuota(apiUser, "message", { planTier: "free" });
        await EntitlementEngine.reconcileReservation(rid);
      }

      const req = new NextRequest("http://localhost:3000/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rawSecret}`,
          "x-test-user-id": apiUser,
          "x-test-plan": "free",
        },
        body: JSON.stringify({
          model: "nexora-core",
          messages: [{ role: "user", content: "Attempt quota bypass via API key" }],
        }),
      });

      const res = await v1ChatPost(req);
      expect(res.status).toBe(429);
      const json = await res.json();
      expect(json.error.code).toBe("quota_exceeded");
    });

    it("blocks multicast, reserved, benchmarking IPv4 and IPv6 multicast SSRF destinations and oversized HF media", async () => {
      expect(WebResearchService.isUrlSafe("http://224.0.0.1/")).toBe(false);
      expect(WebResearchService.isUrlSafe("http://240.0.0.1/")).toBe(false);
      expect(WebResearchService.isUrlSafe("http://255.255.255.255/")).toBe(false);
      expect(WebResearchService.isUrlSafe("http://100.64.0.1/")).toBe(false);
      expect(WebResearchService.isUrlSafe("http://198.18.0.1/")).toBe(false);
      expect(WebResearchService.isUrlSafe("http://[ff02::1]/")).toBe(false);

      // Oversized > 50MB Content-Length header rejected without buffering into RAM
      global.fetch = vi.fn().mockResolvedValueOnce(
        new Response(Buffer.from("small"), {
          status: 200,
          headers: { "content-length": String(60 * 1024 * 1024) },
        })
      );
      await expect(
        ZeroGpuGradioClient.downloadGradioMedia("black-forest-labs-flux-1-schnell.hf.space", {
          path: "huge.png",
        })
      ).rejects.toThrow(/exceeds/i);
    });

    it("denies cross-tenant API key revocation on /api/v1/keys/[id] and isolates /api/memory", async () => {
      ApiKeyService.resetForTesting();
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;

      const ownerKey = ApiKeyService.createApiKey({
        name: "Owner Sensitive Key",
        userId: "usr_v1_owner",
        scopes: ["keys:manage"],
      });
      const attackerKey = ApiKeyService.createApiKey({
        name: "Attacker Key",
        userId: "usr_v1_attacker",
        scopes: ["keys:manage"],
      });

      const crossDelRes = await v1KeyDelete(
        new NextRequest(`http://localhost:3000/api/v1/keys/${ownerKey.record.id}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${attackerKey.rawSecret}` },
        }),
        { params: { id: ownerKey.record.id } }
      );
      expect(crossDelRes.status).toBe(404);
      expect(ApiKeyService.authenticateKey(ownerKey.rawSecret).valid).toBe(true);

      // Memory cross-tenant isolation
      await MemoryService.clearAllMemories("usr_mem_owner");
      await MemoryService.mergeMemoryUpdate("usr_mem_owner", {
        category: "projects",
        key: "secret_proj",
        structuredValue: { secret: "alpha" },
        summary: "Confidential Owner Project Alpha",
        sourceType: "manual",
        confidence: "confirmed",
      });

      const intruderMemGet = await memoryGet(
        new NextRequest("http://localhost:3000/api/memory", {
          headers: { "x-test-user-id": "usr_mem_intruder" },
        })
      );
      expect(intruderMemGet.status).toBe(200);
      const intruderMemJson = await intruderMemGet.json();
      expect(intruderMemJson.memories).toEqual([]);

      // Intruder DELETE must not clear owner memory
      await memoryDelete(
        new NextRequest("http://localhost:3000/api/memory", {
          method: "DELETE",
          headers: { "x-test-user-id": "usr_mem_intruder" },
        })
      );
      expect((await MemoryService.getAllUserMemories("usr_mem_owner")).length).toBe(1);
    });
  });
});
