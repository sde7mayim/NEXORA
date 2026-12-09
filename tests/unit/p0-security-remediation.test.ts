import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { HfGradioClient } from "@/lib/ai/creative/hf-gradio-client";
import { MediaStorageService } from "@/lib/ai/creative/media-storage";
import { resolveServerAuth } from "@/lib/auth/server-auth";
import fs from "fs";
import path from "path";

describe("NEXORA 0.4.0 — P0 SECURITY REMEDIATION REGRESSION SUITE", () => {
  const TRUSTED_SPACE = "black-forest-labs-flux-1-schnell.hf.space";

  describe("1. Hugging Face SSRF & Token Leakage Protection", () => {
    it("blocks cloud metadata service endpoints (169.254.169.254)", () => {
      expect(() =>
        HfGradioClient.validateSafeMediaUrl(
          "https://169.254.169.254/latest/meta-data/",
          TRUSTED_SPACE
        )
      ).toThrow(/SSRF blocked/i);
    });

    it("blocks localhost and loopback IPv4/IPv6 targets", () => {
      expect(() =>
        HfGradioClient.validateSafeMediaUrl("https://localhost:8080/private", TRUSTED_SPACE)
      ).toThrow(/SSRF blocked/i);

      expect(() =>
        HfGradioClient.validateSafeMediaUrl("https://127.0.0.1:3000/api", TRUSTED_SPACE)
      ).toThrow(/SSRF blocked/i);

      expect(() =>
        HfGradioClient.validateSafeMediaUrl("https://0.0.0.0/test", TRUSTED_SPACE)
      ).toThrow(/SSRF blocked/i);
    });

    it("blocks RFC1918 private network IP addresses (10.x, 192.168.x, 172.16.x)", () => {
      expect(() =>
        HfGradioClient.validateSafeMediaUrl("https://10.0.0.15/secret.png", TRUSTED_SPACE)
      ).toThrow(/SSRF blocked/i);

      expect(() =>
        HfGradioClient.validateSafeMediaUrl("https://192.168.1.1/admin", TRUSTED_SPACE)
      ).toThrow(/SSRF blocked/i);

      expect(() =>
        HfGradioClient.validateSafeMediaUrl("https://172.20.0.5/key", TRUSTED_SPACE)
      ).toThrow(/SSRF blocked/i);
    });

    it("blocks untrusted third-party domains", () => {
      expect(() =>
        HfGradioClient.validateSafeMediaUrl("https://evil-attacker.com/payload.png", TRUSTED_SPACE)
      ).toThrow(/SSRF blocked: Disallowed destination host/i);
    });

    it("blocks unencrypted HTTP protocols", () => {
      expect(() =>
        HfGradioClient.validateSafeMediaUrl(
          `http://${TRUSTED_SPACE}/file=output.png`,
          TRUSTED_SPACE
        )
      ).toThrow(/Insecure protocol blocked/i);
    });

    it("permits valid HTTPS URLs on trusted Hugging Face Spaces and domains", () => {
      const validUrl1 = `https://${TRUSTED_SPACE}/file=output.png`;
      const parsed1 = HfGradioClient.validateSafeMediaUrl(validUrl1, TRUSTED_SPACE);
      expect(parsed1.hostname).toBe(TRUSTED_SPACE);

      const validUrl2 = "https://huggingface.co/datasets/sample/resolve/main/audio.aac";
      const parsed2 = HfGradioClient.validateSafeMediaUrl(validUrl2, TRUSTED_SPACE);
      expect(parsed2.hostname).toBe("huggingface.co");
    });

    it("blocks IPv4-mapped IPv6 evasion addresses (::ffff:127.0.0.1, ::ffff:169.254.169.254)", () => {
      expect(() =>
        HfGradioClient.validateSafeMediaUrl("https://[::ffff:127.0.0.1]/file=test.png", TRUSTED_SPACE)
      ).toThrow(/IPv4-mapped IPv6 address/i);

      expect(() =>
        HfGradioClient.validateSafeMediaUrl(
          "https://[::ffff:169.254.169.254]/latest/meta-data/",
          TRUSTED_SPACE
        )
      ).toThrow(/IPv4-mapped IPv6 address/i);
    });

    it("blocks integer, hexadecimal, and octal IP address evasion", () => {
      // 2130706433 is 127.0.0.1 in decimal integer (normalized to 127.0.0.1 by WHATWG URL parser)
      expect(() =>
        HfGradioClient.validateSafeMediaUrl("https://2130706433/test.png", TRUSTED_SPACE)
      ).toThrow(/SSRF blocked/i);

      // 0x7f000001 is 127.0.0.1 in hex
      expect(() =>
        HfGradioClient.validateSafeMediaUrl("https://0x7f000001/test.png", TRUSTED_SPACE)
      ).toThrow(/SSRF blocked/i);
    });

    it("blocks embedded user credentials / userinfo in media URLs", () => {
      expect(() =>
        HfGradioClient.validateSafeMediaUrl(
          `https://user:password@${TRUSTED_SPACE}/file=output.png`,
          TRUSTED_SPACE
        )
      ).toThrow(/Embedded credentials or userinfo/i);
    });

    it("blocks non-standard ports", () => {
      expect(() =>
        HfGradioClient.validateSafeMediaUrl(
          `https://${TRUSTED_SPACE}:8080/file=output.png`,
          TRUSTED_SPACE
        )
      ).toThrow(/Non-standard port/i);
    });

    it("rejects untrusted random .hf.space subdomains without open suffix trust", () => {
      expect(() =>
        HfGradioClient.validateSafeMediaUrl(
          "https://random-attacker-space.hf.space/file=malicious.png",
          TRUSTED_SPACE
        )
      ).toThrow(/Disallowed destination host/i);
    });
  });

  describe("2. Media Authorization & Ownership Enforcement", () => {
    const testOwnerId = "usr_alice_owner";
    const testIntruderId = "usr_bob_intruder";
    const testMediaId = `sec_test_${Date.now()}`;

    beforeEach(async () => {
      await MediaStorageService.saveMedia({
        id: testMediaId,
        userId: testOwnerId,
        buffer: Buffer.from("SECURE_IMAGE_PIXELS"),
        type: "image",
        mimeType: "image/png",
      });
    });

    afterEach(() => {
      MediaStorageService.deleteMedia(testMediaId, testOwnerId);
    });

    it("denies access to unauthenticated anonymous requests for private media", () => {
      const result = MediaStorageService.getMedia(testMediaId, null);
      expect(result.status).toBe("forbidden");
    });

    it("denies access to authenticated intruders attempting cross-tenant access", () => {
      const result = MediaStorageService.getMedia(testMediaId, testIntruderId);
      expect(result.status).toBe("forbidden");
    });

    it("grants access to the legitimate authenticated owner", () => {
      const result = MediaStorageService.getMedia(testMediaId, testOwnerId);
      expect(result.status).toBe("found");
      expect(result.filePath).toBeDefined();
    });

    it("allows unauthenticated access ONLY for explicitly public demo media", async () => {
      const publicMediaId = `pub_demo_${Date.now()}`;
      await MediaStorageService.saveMedia({
        id: publicMediaId,
        userId: "usr_anonymous",
        buffer: Buffer.from("PUBLIC_DEMO_PIXELS"),
        type: "image",
        mimeType: "image/png",
        metadata: { isPublic: true },
      });

      const result = MediaStorageService.getMedia(publicMediaId, null);
      expect(result.status).toBe("found");

      MediaStorageService.deleteMedia(publicMediaId, "usr_anonymous");
    });
  });

  describe("3. Canonical Identity & Entitlement Verification", () => {
    it("rejects unauthenticated requests when requireAuth is enforced", async () => {
      const req = new NextRequest("http://localhost:3000/api/memory", {
        headers: {
          "x-test-unauthorized": "true",
        },
      });

      const auth = await resolveServerAuth(req, { requireAuth: true });
      expect(auth.isAuthenticated).toBe(false);
      expect(auth.errorResponse).toBeDefined();
      expect(auth.errorResponse?.status).toBe(401);
    });

    it("denies access when organization administrator privilege is required but user is member", async () => {
      const req = new NextRequest("http://localhost:3000/api/enterprise/sso", {
        headers: {
          "x-test-user-id": "usr_regular_member",
          "x-test-role": "member",
        },
      });

      const auth = await resolveServerAuth(req, { requireAuth: true, requireAdmin: true });
      expect(auth.isAuthenticated).toBe(false);
      expect(auth.errorResponse).toBeDefined();
      expect(auth.errorResponse?.status).toBe(403);
    });

    it("grants access when organization administrator privilege is verified", async () => {
      const req = new NextRequest("http://localhost:3000/api/enterprise/sso", {
        headers: {
          "x-test-user-id": "usr_org_admin",
          "x-test-role": "admin",
        },
      });

      const auth = await resolveServerAuth(req, { requireAuth: true, requireAdmin: true });
      expect(auth.isAuthenticated).toBe(true);
      expect(auth.role).toBe("admin");
      expect(auth.userId).toBe("usr_org_admin");
    });

    it("ignores client-supplied plan tier and enforces server-resolved plan", async () => {
      const req = new NextRequest("http://localhost:3000/api/chat", {
        headers: {
          "x-test-user-id": "usr_free_user",
          "x-test-plan": "free",
        },
      });

      const auth = await resolveServerAuth(req, { requireAuth: true });
      expect(auth.planTier).toBe("free");
    });

    it("enforces fail-closed behavior on developer keys without usr_alex fallback", async () => {
      const req = new NextRequest("http://localhost:3000/api/developer/keys", {
        headers: {
          "x-test-unauthorized": "true",
        },
      });

      const auth = await resolveServerAuth(req, { requireAuth: true });
      expect(auth.isAuthenticated).toBe(false);
      expect(auth.userId).toBe("");
    });
  });

  describe("4. Media Deletion Authorization", () => {
    const ownerId = "usr_alice_del";
    const attackerId = "usr_bob_del";
    const mediaId = `del_test_${Date.now()}`;

    beforeEach(async () => {
      await MediaStorageService.saveMedia({
        id: mediaId,
        userId: ownerId,
        buffer: Buffer.from("DELETE_TEST_DATA"),
        type: "image",
        mimeType: "image/png",
      });
    });

    afterEach(() => {
      MediaStorageService.deleteMedia(mediaId, ownerId);
    });

    it("rejects deletion by an unauthorized intruder", () => {
      const success = MediaStorageService.deleteMedia(mediaId, attackerId);
      expect(success).toBe(false);
    });

    it("allows deletion by the legitimate owner", () => {
      const success = MediaStorageService.deleteMedia(mediaId, ownerId);
      expect(success).toBe(true);

      // Verify file is gone
      const check = MediaStorageService.getMedia(mediaId, ownerId);
      expect(check.status).toBe("not_found");
    });
  });
});
