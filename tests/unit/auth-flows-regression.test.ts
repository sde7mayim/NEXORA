import { describe, it, expect, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { ApiKeyService } from "@/lib/developer/api-keys";
import { POST as chatPost } from "@/app/api/chat/route";
import { POST as filesPost } from "@/app/api/files/route";
import { GET as memoryGet, POST as memoryPost } from "@/app/api/memory/route";
import { POST as v1ChatPost } from "@/app/api/v1/chat/completions/route";
import { POST as v1ImagePost } from "@/app/api/v1/images/generations/route";
import { MemoryService } from "@/lib/memory/memory-service";

describe("NEXORA 0.4.1 — AUTHENTICATION FLOWS REGRESSION VERIFICATION", () => {
  beforeEach(async () => {
    ApiKeyService.resetForTesting();
  });

  describe("1. Verified User Cookie Session Flows", () => {
    it("executes authenticated chat route with verified user context", async () => {
      const req = new NextRequest("http://localhost:3000/api/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-test-user-id": "usr_verified_session_1",
          "x-test-plan": "pro",
        },
        body: JSON.stringify({
          conversationId: "conv_test_session_1",
          modelSelectionId: "nexora-core",
          messages: [{ role: "user", content: "Hello from verified session user" }],
        }),
      });

      const response = await chatPost(req);
      expect(response.status).toBe(200);
    });

    it("executes document upload for verified user and isolates document to that user", async () => {
      const formData = new FormData();
      const textBlob = new Blob(["Confidential business report content for verified user."], {
        type: "text/plain",
      });
      formData.append("file", textBlob, "business_report.txt");
      formData.append("conversationId", "conv_upload_verified");

      const req = new NextRequest("http://localhost:3000/api/files", {
        method: "POST",
        headers: {
          "x-test-user-id": "usr_verified_uploader",
          "x-test-plan": "pro",
        },
        body: formData,
      });

      const response = await filesPost(req);
      expect(response.status).toBe(200);
      const json = await response.json();
      expect(json.fileId).toBeDefined();
      expect(json.fileName).toBe("business_report.txt");
    });

    it("reads and creates memory strictly scoped to the verified session user", async () => {
      const targetUser = "usr_memory_legit";
      await MemoryService.clearAllMemories(targetUser);

      // Create memory
      const postReq = new NextRequest("http://localhost:3000/api/memory", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-test-user-id": targetUser,
        },
        body: JSON.stringify({
          action: "manual_create",
          category: "preferences",
          key: "theme",
          structuredValue: { theme: "dark" },
          summary: "Prefers dark mode interface",
        }),
      });

      const postRes = await memoryPost(postReq);
      expect(postRes.status).toBe(200);

      // Read memory
      const getReq = new NextRequest("http://localhost:3000/api/memory", {
        method: "GET",
        headers: {
          "x-test-user-id": targetUser,
        },
      });

      const getRes = await memoryGet(getReq);
      expect(getRes.status).toBe(200);
      const getJson = await getRes.json();
      expect(getJson.memories.length).toBeGreaterThanOrEqual(1);
      expect(getJson.memories[0].summary).toBe("Prefers dark mode interface");

      // Verify another user cannot see this memory
      const intruderReq = new NextRequest("http://localhost:3000/api/memory", {
        method: "GET",
        headers: {
          "x-test-user-id": "usr_intruder_random",
        },
      });

      const intruderRes = await memoryGet(intruderReq);
      const intruderJson = await intruderRes.json();
      expect(intruderJson.memories.length).toBe(0);
    });
  });

  describe("2. Nexora API Key Authentication & Granular Scopes", () => {
    it("authorizes v1 models endpoint when API key is valid", async () => {
      const { rawSecret } = ApiKeyService.createApiKey({
        name: "Models Read Key",
        userId: "usr_dev_1",
        scopes: ["models:read"],
      });

      const { GET: v1ModelsGet } = await import("@/app/api/v1/models/route");
      const req = new NextRequest("http://localhost:3000/api/v1/models", {
        method: "GET",
        headers: {
          Authorization: `Bearer ${rawSecret}`,
        },
      });

      const res = await v1ModelsGet(req);
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.data).toBeDefined();
    });

    it("rejects v1 chat completion when API key lacks chat:write scope", async () => {
      // Key only has images:generate scope
      const { rawSecret } = ApiKeyService.createApiKey({
        name: "Image Only Key",
        userId: "usr_dev_2",
        scopes: ["images:generate"],
      });

      const req = new NextRequest("http://localhost:3000/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rawSecret}`,
        },
        body: JSON.stringify({
          model: "nexora-core",
          messages: [{ role: "user", content: "Test completion" }],
        }),
      });

      const res = await v1ChatPost(req);
      expect(res.status).toBe(403);
      const json = await res.json();
      expect(json.error.message).toContain("chat:write");
    });

    it("rejects request when API key is revoked", async () => {
      const { rawSecret, record } = ApiKeyService.createApiKey({
        name: "Revoked Key",
        userId: "usr_dev_3",
        scopes: ["chat:write"],
      });

      // Revoke key
      ApiKeyService.revokeKey(record.id, "usr_dev_3");

      const req = new NextRequest("http://localhost:3000/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rawSecret}`,
        },
        body: JSON.stringify({
          model: "nexora-core",
          messages: [{ role: "user", content: "Hello" }],
        }),
      });

      const res = await v1ChatPost(req);
      expect(res.status).toBe(401);
      const json = await res.json();
      expect(json.error.message).toContain("revoked");
    });

    it("rejects request when API key is expired", async () => {
      const { rawSecret, record } = ApiKeyService.createApiKey({
        name: "Expired Key",
        userId: "usr_dev_4",
        scopes: ["chat:write"],
      });

      // Mark record as expired in memory
      record.expiresAt = new Date(Date.now() - 60000).toISOString();

      const req = new NextRequest("http://localhost:3000/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rawSecret}`,
        },
        body: JSON.stringify({
          model: "nexora-core",
          messages: [{ role: "user", content: "Hello" }],
        }),
      });

      const res = await v1ChatPost(req);
      expect(res.status).toBe(401);
      const json = await res.json();
      expect(json.error.message).toContain("expired");
    });
  });
});
