import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { GET as adminConfigGet, PATCH as adminConfigPatch } from "@/app/api/admin/config/route";
import { GET as modelsPublicGet } from "@/app/api/models/route";
import { GET as v1ModelsGet } from "@/app/api/v1/models/route";
import { POST as workflowsPost } from "@/app/api/workflows/route";
import { POST as workspacesPost } from "@/app/api/workspaces/route";
import { POST as chatPost } from "@/app/api/chat/route";
import { POST as videosPost } from "@/app/api/v1/videos/generations/route";
import { AdminConfigStore } from "@/lib/admin/config-store";
import { ModelRegistry } from "@/lib/ai/model-registry";
import { ModelRouter } from "@/lib/ai/router";
import { EntitlementEngine } from "@/lib/entitlements/engine";
import { FileProcessingService } from "@/lib/files/file-validator";
import { ApiKeyService } from "@/lib/developer/api-keys";
import { ImageCreativeService } from "@/lib/ai/creative/image-service";

function buildMinimalPng(): Buffer {
  const header = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x04, 0x00,
    0x00, 0x00, 0x04, 0x00,
    0x08, 0x06, 0x00, 0x00, 0x00,
  ]);
  return Buffer.concat([header, Buffer.alloc(1024, 0x22)]);
}

function buildMinimalMp4(): Buffer {
  const ftyp = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
  const moov = Buffer.from("moov");
  const mdat = Buffer.from("mdat");
  return Buffer.concat([ftyp, moov, mdat, Buffer.alloc(1500, 0x55)]);
}

describe("NEXORA — UNIFIED PLATFORM, INDEPENDENT MODEL ADMIN, PLANS & CREATIVE ACCURACY", () => {
  const ORIGINAL_ENV = { ...process.env };
  const createdUsers = new Set<string>();

  beforeEach(() => {
    vi.restoreAllMocks();
    AdminConfigStore.resetForTesting();
    process.env = { ...ORIGINAL_ENV, NODE_ENV: "test", VITEST: "true" };
    delete process.env.HF_TOKEN;
    delete process.env.HUGGINGFACE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.REPLICATE_API_TOKEN;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    AdminConfigStore.resetForTesting();
    process.env = { ...ORIGINAL_ENV };
    for (const userId of Array.from(createdUsers)) {
      EntitlementEngine.resetUsageForTesting(userId);
      const userDir = path.join(process.cwd(), "data", "media", userId);
      if (fs.existsSync(userDir)) {
        fs.rmSync(userDir, { recursive: true, force: true });
      }
    }
    createdUsers.clear();
  });

  describe("1. Independent Model Registry & Administration Security", () => {
    it("blocks unauthenticated and non-admin callers on /api/admin/config", async () => {
      const unauthRes = await adminConfigGet(
        new NextRequest("http://localhost:3000/api/admin/config", {
          headers: { "x-test-unauthorized": "true" },
        })
      );
      expect(unauthRes.status).toBe(401);

      const memberRes = await adminConfigGet(
        new NextRequest("http://localhost:3000/api/admin/config", {
          headers: { "x-test-user-id": "usr_member_1", "x-test-role": "member" },
        })
      );
      expect(memberRes.status).toBe(403);

      const memberPatch = await adminConfigPatch(
        new NextRequest("http://localhost:3000/api/admin/config", {
          method: "PATCH",
          headers: {
            "x-test-user-id": "usr_member_1",
            "x-test-role": "member",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            action: "update_model",
            modelId: "openai:gpt-4o-mini",
            patch: { status: "disabled" },
          }),
        })
      );
      expect(memberPatch.status).toBe(403);
    });

    it("enables, disables, and configures one model independently without affecting unrelated models", async () => {
      process.env.OPENAI_API_KEY = "sk-test-valid-mock-key-0001";
      process.env.GEMINI_API_KEY = "AIzaSyTestValidMockKey0001";

      const res = await adminConfigPatch(
        new NextRequest("http://localhost:3000/api/admin/config", {
          method: "PATCH",
          headers: {
            "x-test-user-id": "usr_org_admin",
            "x-test-role": "admin",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            action: "update_model",
            modelId: "openai:gpt-4o-mini",
            patch: {
              status: "disabled",
              reliability: { timeoutMs: 12000, maxRetries: 2, backoffMs: 300 },
              usageLimits: { requestsPerMinute: 25 },
            },
          }),
        })
      );
      expect(res.status).toBe(200);
      const updatedJson = await res.json();
      expect(updatedJson.model.status).toBe("disabled");
      expect(updatedJson.model.availableForRouting).toBe(false);
      expect(updatedJson.model.reliability.timeoutMs).toBe(12000);

      // Unrelated model stays active and routable
      const gemini = ModelRegistry.getExternalModel("gemini:gemini-1.5-flash");
      expect(gemini).toBeDefined();
      expect(gemini?.status).toBe("active");

      // Disabled model cannot be routed directly
      expect(() => ModelRouter.resolveRoutes("openai:gpt-4o-mini", "pro")).toThrow(/MODEL_DISABLED/);

      // Disabled model is excluded from /api/models listing
      const publicModelsRes = await modelsPublicGet(
        new NextRequest("http://localhost:3000/api/models", {
          headers: { "x-test-user-id": "usr_pro_1", "x-test-plan": "pro" },
        })
      );
      const publicModels = await publicModelsRes.json();
      expect(publicModels.externalModels.some((m: any) => m.id === "openai:gpt-4o-mini")).toBe(false);
      expect(publicModels.externalModels.some((m: any) => m.id === "gemini:gemini-1.5-flash")).toBe(true);
    });

    it("never exposes provider secrets in /api/admin/config or /api/v1/models", async () => {
      process.env.GEMINI_API_KEY = "AIzaSySecretValueNeverLeak999";
      process.env.HF_TOKEN = "hf_SecretTokenNeverLeak888";

      const adminRes = await adminConfigGet(
        new NextRequest("http://localhost:3000/api/admin/config", {
          headers: { "x-test-user-id": "usr_admin", "x-test-role": "owner" },
        })
      );
      expect(adminRes.status).toBe(200);
      const adminText = await adminRes.text();
      expect(adminText).not.toContain("AIzaSySecretValueNeverLeak999");
      expect(adminText).not.toContain("hf_SecretTokenNeverLeak888");

      const { rawSecret } = ApiKeyService.createApiKey({
        name: "Inspector",
        userId: "usr_inspector",
        scopes: ["models:read"],
      });
      const v1Res = await v1ModelsGet(
        new NextRequest("http://localhost:3000/api/v1/models", {
          headers: { Authorization: `Bearer ${rawSecret}` },
        })
      );
      const v1Text = await v1Res.text();
      expect(v1Text).not.toContain("AIzaSySecretValueNeverLeak999");
      expect(v1Text).not.toContain("hf_SecretTokenNeverLeak888");
    });
  });

  describe("2. Configurable Plans & Server-Side Enforcement", () => {
    it("retains chat history, file uploads, and web research across Basic, Pro, and Enterprise", () => {
      for (const tier of ["free", "pro", "enterprise"] as const) {
        const cfg = EntitlementEngine.getPlanConfig(tier);
        expect(cfg.chatHistoryEnabled).toBe(true);
        expect(cfg.fileUploadsEnabled).toBe(true);
        expect(cfg.webResearchEnabled).toBe(true);
      }

      // Admin updates remain unable to strip core capabilities
      EntitlementEngine.updatePlanConfig("free", {
        maxFileSizeMB: 12,
        monthlyVideoGenerations: 4,
      });
      const updatedFree = EntitlementEngine.getPlanConfig("free");
      expect(updatedFree.maxFileSizeMB).toBe(12);
      expect(updatedFree.monthlyVideoGenerations).toBe(4);
      expect(updatedFree.chatHistoryEnabled).toBe(true);
      expect(updatedFree.fileUploadsEnabled).toBe(true);
      expect(updatedFree.webResearchEnabled).toBe(true);
    });

    it("enforces admin-configured file limit, agent step limit, and team workspace gating on backend routes", async () => {
      const adminPatch = await adminConfigPatch(
        new NextRequest("http://localhost:3000/api/admin/config", {
          method: "PATCH",
          headers: {
            "x-test-user-id": "usr_owner_cfg",
            "x-test-role": "owner",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            action: "update_plan",
            planTier: "free",
            patch: {
              maxFileSizeMB: 2,
              maxWorkflowSteps: 2,
              supportsTeams: false,
            },
          }),
        })
      );
      expect(adminPatch.status).toBe(200);

      // File limit uses updated plan config (3 MB rejected vs 2 MB cap)
      const sizeCheck = FileProcessingService.validateFileSize(3 * 1024 * 1024, "free");
      expect(sizeCheck.valid).toBe(false);

      // Workflow step limit rejects 3-step workflow on Basic when limit is 2
      const wfRes = await workflowsPost(
        new NextRequest("http://localhost:3000/api/workflows", {
          method: "POST",
          headers: {
            "x-test-user-id": "usr_basic_user",
            "x-test-plan": "free",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            name: "Three Step Agent",
            steps: [
              { id: "1", name: "Input", type: "user_input", nextStepId: "2" },
              { id: "2", name: "Run", type: "model_call", nextStepId: "3" },
              { id: "3", name: "Done", type: "final_output" },
            ],
          }),
        })
      );
      expect(wfRes.status).toBe(403);

      // Team workspace creation blocked on Basic (`supportsTeams: false`)
      const wsBlocked = await workspacesPost(
        new NextRequest("http://localhost:3000/api/workspaces", {
          method: "POST",
          headers: {
            "x-test-user-id": "usr_basic_user",
            "x-test-plan": "free",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ name: "Basic Team", slug: "basic-team" }),
        })
      );
      expect(wsBlocked.status).toBe(403);

      // Enterprise team creation succeeds
      const wsAllowed = await workspacesPost(
        new NextRequest("http://localhost:3000/api/workspaces", {
          method: "POST",
          headers: {
            "x-test-user-id": "usr_ent_user",
            "x-test-plan": "enterprise",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ name: "Enterprise Org", slug: "ent-org-1" }),
        })
      );
      expect(wsAllowed.status).toBe(201);
    });
  });

  describe("3. Creative Studio Accuracy (Prompt Fidelity, Fresh Seeds/Jobs, Conversational Edits, Video)", () => {
    it("forwards user image prompt verbatim without rewriting and assigns distinct jobs and seeds", async () => {
      process.env.HF_TOKEN = "hf_test_valid_verbatim_01";
      const sentPayloads: any[] = [];
      const png = buildMinimalPng();
      const fileUrl =
        "https://black-forest-labs-flux-1-schnell.hf.space/gradio_api/file=/tmp/verbatim.png";

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/gradio_api/queue/join")) {
          expect(init?.cache).toBe("no-store");
          sentPayloads.push(JSON.parse(String(init?.body)));
          return new Response(JSON.stringify({ event_id: `evt_${sentPayloads.length}` }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/gradio_api/queue/data")) {
          const sse = `data: ${JSON.stringify({
            msg: "process_completed",
            output: { data: [{ url: fileUrl }, 100 + sentPayloads.length] },
          })}\n\n`;
          return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
        }
        if (url === fileUrl) {
          return new Response(new Uint8Array(png), { status: 200, headers: { "Content-Type": "image/png" } });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      });

      const exactPrompt = "Christmas thumbnail with a single red mug on dark oak table";
      const art1 = await ImageCreativeService.generateImage({
        prompt: exactPrompt,
        provider: "huggingface",
      });
      const art2 = await ImageCreativeService.generateImage({
        prompt: exactPrompt,
        provider: "huggingface",
      });

      expect(art1.status).toBe("ready");
      expect(sentPayloads).toHaveLength(2);
      // Prompt was NOT rewritten to canned Christmas template or Hasselblad marketing fluff
      expect(sentPayloads[0].data[0]).toBe(exactPrompt);
      expect(sentPayloads[1].data[0]).toBe(exactPrompt);
      // Each request created a fresh jobId & session_hash & unique seed
      expect(art1.imageMetadata?.jobId).toBeDefined();
      expect(art2.imageMetadata?.jobId).toBeDefined();
      expect(art1.imageMetadata?.jobId).not.toBe(art2.imageMetadata?.jobId);
      expect(sentPayloads[0].session_hash).not.toBe(sentPayloads[1].session_hash);
      expect(sentPayloads[0].data[1]).not.toBe(sentPayloads[1].data[1]);
    });

    it("supports conversational multi-turn image editing preserving original image and version history", async () => {
      process.env.GEMINI_API_KEY = "AIzaSyTestConvEditKey0001";
      const userId = `usr_conv_edit_${Date.now()}`;
      createdUsers.add(userId);

      const originalPng = `data:image/png;base64,${buildMinimalPng().toString("base64")}`;
      const editedPngB64 = buildMinimalPng().toString("base64");

      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ inlineData: { mimeType: "image/png", data: editedPngB64 } }],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

      // Turn 2: conversational edit referencing previous generated artifact in chat history
      const chatRes = await chatPost(
        new NextRequest("http://localhost:3000/api/chat", {
          method: "POST",
          headers: {
            "x-test-user-id": userId,
            "x-test-plan": "pro",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            modelSelectionId: "nexora-core",
            messages: [
              { role: "user", content: "Create an image of a ceramic mug" },
              {
                role: "assistant",
                content: "",
                creativeArtifacts: [
                  {
                    id: "art_root_1",
                    type: "image",
                    mediaUrl: originalPng,
                    status: "ready",
                  },
                ],
              },
              { role: "user", content: "Change the background of this image to a warm cafe" },
            ],
          }),
        })
      );
      expect(chatRes.status).toBe(200);
      const sseText = await chatRes.text();
      const artifactLine = sseText
        .split("\n")
        .find((l) => l.includes('"type":"creativeArtifacts"'));
      expect(artifactLine).toBeDefined();
      const parsed = JSON.parse(artifactLine!.replace(/^data:\s*/, ""));
      const edited = parsed.creativeArtifacts[0];

      expect(edited.type).toBe("edited-image");
      expect(edited.status).toBe("ready");
      expect(edited.mediaUrl).toMatch(/^data:image\/png;base64,/);
      expect(edited.mediaUrl).not.toContain("data:image/svg+xml");
      expect(edited.imageMetadata.originalImagePreviewUrl).toBe(originalPng);
      expect(edited.imageMetadata.parentArtifactId).toBe("art_root_1");
      expect(edited.imageMetadata.version).toBe(1);
      expect(edited.imageMetadata.editHistory).toHaveLength(1);
    });

    it("routes /api/v1/videos/generations through ModelRegistry, executes ZeroGPU video, and enforces/refunds quota", async () => {
      const userId = `usr_vid_owner_${Date.now()}`;
      createdUsers.add(userId);
      const { rawSecret } = ApiKeyService.createApiKey({
        name: "Video Key",
        userId,
        scopes: ["videos:generate"],
      });

      // 1. Unconfigured provider returns 503 NOT_CONFIGURED and refunds quota
      const unconfRes = await videosPost(
        new NextRequest("http://localhost:3000/api/v1/videos/generations", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${rawSecret}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            prompt: "Ocean waves crashing on basalt cliffs at sunrise",
            model: "huggingface:modelscope-t2v",
          }),
        })
      );
      expect(unconfRes.status).toBe(503);
      expect((await unconfRes.json()).error?.code).toBe("NOT_CONFIGURED");
      expect(EntitlementEngine.getTrackedUsage(userId).creativeMonthly.video).toBe(0);

      // 2. Configured HF_TOKEN generates real MP4 video artifact with verbatim prompt & job_id
      process.env.HF_TOKEN = "hf_test_video_token_001";
      const mp4Bytes = buildMinimalMp4();
      const videoFileUrl =
        "https://mediasynthesismuseum-modelscope-text-to-video.hf.space/gradio_api/file=/tmp/clip.mp4";
      let capturedVideoPrompt = "";

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/gradio_api/queue/join")) {
          const payload = JSON.parse(String(init?.body));
          capturedVideoPrompt = payload.data[0];
          return new Response(JSON.stringify({ event_id: "evt_vid_1" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/gradio_api/queue/data")) {
          const sse = `data: ${JSON.stringify({
            msg: "process_completed",
            output: { data: [{ url: videoFileUrl }] },
          })}\n\n`;
          return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
        }
        if (url === videoFileUrl) {
          return new Response(new Uint8Array(mp4Bytes), { status: 200, headers: { "Content-Type": "video/mp4" } });
        }
        throw new Error(`Unexpected video fetch URL: ${url}`);
      });

      const exactVideoPrompt = "Slow drone tracking shot over pine forest mist at dawn";
      const okRes = await videosPost(
        new NextRequest("http://localhost:3000/api/v1/videos/generations", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${rawSecret}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            prompt: exactVideoPrompt,
            model: "huggingface:modelscope-t2v",
            aspect_ratio: "16:9",
            duration_seconds: 5,
          }),
        })
      );
      expect(okRes.status).toBe(200);
      const vidJson = await okRes.json();
      expect(capturedVideoPrompt).toBe(exactVideoPrompt);
      expect(vidJson.job_id).toBeDefined();
      expect(vidJson.persistent_url).toMatch(/^\/api\/media\/.+\.mp4$/);
      expect(EntitlementEngine.getTrackedUsage(userId).creativeMonthly.video).toBe(1);
    });
  });
});
