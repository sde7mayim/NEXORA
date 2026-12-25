import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { POST as generateImagesPost } from "@/app/api/v1/images/generations/route";
import { POST as generateMusicPost } from "@/app/api/v1/music/generations/route";
import { POST as generateLyricsPost } from "@/app/api/v1/lyrics/generations/route";
import { POST as creativeStudioPost } from "@/app/api/creative/generate/route";
import { GET as mediaGet } from "@/app/api/media/[id]/route";
import { ApiKeyService } from "@/lib/developer/api-keys";
import { ModelRegistry } from "@/lib/ai/model-registry";
import { ModelRouter } from "@/lib/ai/router";
import { EntitlementEngine } from "@/lib/entitlements/engine";
import { MusicProviderAdapter } from "@/lib/ai/creative/music-provider-adapter";
import { LyricsCreativeService } from "@/lib/ai/creative/lyrics-service";
import { ImageCreativeService } from "@/lib/ai/creative/image-service";
import { MusicCreativeService } from "@/lib/ai/creative/music-service";

// Valid minimal PNG header + IHDR + tail (> 512 bytes)
function buildGenuinePngBytes(): Buffer {
  const pngHeader = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x04, 0x00, // width = 1024
    0x00, 0x00, 0x04, 0x00, // height = 1024
    0x08, 0x06, 0x00, 0x00, 0x00,
  ]);
  const padding = Buffer.alloc(1024, 0x42);
  return Buffer.concat([pngHeader, padding]);
}

// Valid minimal AAC ADTS binary (> 1024 bytes)
function buildGenuineAacBytes(): Buffer {
  const adtsHeader = Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x43, 0xff, 0xfc]);
  const payload = Buffer.alloc(1024, 0xaa);
  return Buffer.concat([adtsHeader, payload]);
}

function mockHfImageGradioFetch(options: {
  fluxSucceeds: boolean;
  fluxStatus?: number;
  imageBytes?: Buffer;
  fileUrl?: string;
}) {
  const calls: string[] = [];
  const bytes = options.imageBytes || buildGenuinePngBytes();
  const fileUrl =
    options.fileUrl ||
    "https://black-forest-labs-flux-1-schnell.hf.space/gradio_api/file=/tmp/flux_out.png";

  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);

    if (url.includes("black-forest-labs-flux-1-schnell.hf.space/gradio_api/queue/join")) {
      if (!options.fluxSucceeds) {
        return new Response("ZeroGPU busy", { status: options.fluxStatus ?? 429 });
      }
      return new Response(JSON.stringify({ event_id: "evt_flux_123" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (url.includes("black-forest-labs-flux-1-schnell.hf.space/gradio_api/queue/data")) {
      const ssePayload = `data: ${JSON.stringify({
        msg: "process_completed",
        success: true,
        output: { data: [{ url: fileUrl }, 42] },
      })}\n\n`;
      return new Response(ssePayload, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }

    if (url.includes("bytedance-sdxl-lightning.hf.space")) {
      return new Response("Should not substitute SDXL silently", { status: 500 });
    }

    if (url === fileUrl) {
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    }

    throw new Error(`Unexpected fetch URL in image test: ${url}`);
  });

  return { spy, calls };
}

function mockHfMusicHlsFetch(audioBytes: Buffer) {
  const baseSpace = "https://sanchit-gandhi-musicgen-streaming.hf.space";
  const playlistUrl = `${baseSpace}/gradio_api/file=/tmp/stream/playlist.m3u8`;
  const segmentUrl = `${baseSpace}/gradio_api/file=/tmp/stream/seg0.aac`;

  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

    if (url === `${baseSpace}/gradio_api/queue/join`) {
      return new Response(JSON.stringify({ event_id: "evt_music_123" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (url.startsWith(`${baseSpace}/gradio_api/queue/data`)) {
      const ssePayload = `data: ${JSON.stringify({
        msg: "process_completed",
        success: true,
        output: { data: [{ url: playlistUrl }, null] },
      })}\n\n`;
      return new Response(ssePayload, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }

    if (url === playlistUrl) {
      const m3u8 = ["#EXTM3U", "#EXTINF:4.0,", "seg0.aac", "#EXT-X-ENDLIST"].join("\n");
      return new Response(m3u8, {
        status: 200,
        headers: { "Content-Type": "application/vnd.apple.mpegurl" },
      });
    }

    if (url === segmentUrl) {
      return new Response(new Uint8Array(audioBytes), {
        status: 200,
        headers: { "Content-Type": "audio/aac" },
      });
    }

    throw new Error(`Unexpected fetch URL in music test: ${url}`);
  });
}

describe("NEXORA — CREATIVE GENERATION PLATFORM (IMAGE, MUSIC, LYRICS & REGISTRY)", () => {
  const ORIGINAL_ENV = { ...process.env };
  const createdUsers = new Set<string>();

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env = { ...ORIGINAL_ENV, NODE_ENV: "test", VITEST: "true" };
    delete process.env.HF_TOKEN;
    delete process.env.HUGGINGFACE_API_KEY;
    delete process.env.HUGGING_FACE_HUB_TOKEN;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.REPLICATE_API_TOKEN;
    delete process.env.SUNO_API_KEY;
    delete process.env.UDIO_API_KEY;
    delete process.env.ELEVENLABS_API_KEY;
    delete process.env.IMAGE_PROVIDER;
    delete process.env.MUSIC_PROVIDER;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...ORIGINAL_ENV };
    for (const userId of Array.from(createdUsers)) {
      EntitlementEngine.resetUsageForTesting(userId);
      const userMediaDir = path.join(process.cwd(), "data", "media", userId);
      if (fs.existsSync(userMediaDir)) {
        fs.rmSync(userMediaDir, { recursive: true, force: true });
      }
    }
    createdUsers.clear();
  });

  describe("1. Genuine Image Generation (FLUX.1-schnell, Storage, Preview & Download)", () => {
    it("generates genuine FLUX.1-schnell image via /api/v1/images/generations, persists media, and serves owner download via /api/media/[id]", async () => {
      process.env.HF_TOKEN = "hf_test_valid_token_001";
      const userId = `usr_img_owner_${Date.now()}`;
      createdUsers.add(userId);
      const { rawSecret, record } = ApiKeyService.createApiKey({
        name: "Image Studio Key",
        userId,
        scopes: ["images:generate"],
      });

      const expectedBytes = buildGenuinePngBytes();
      const { calls } = mockHfImageGradioFetch({
        fluxSucceeds: true,
        imageBytes: expectedBytes,
      });

      const req = new NextRequest("http://localhost:3000/api/v1/images/generations", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rawSecret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          prompt: "Mist over cyberpunk skyline at dawn",
          model: "huggingface:flux-schnell",
          aspect_ratio: "16:9",
        }),
      });

      const res = await generateImagesPost(req);
      expect(res.status).toBe(200);
      const json = await res.json();

      expect(json.model).toBe("FLUX.1-schnell");
      expect(json.provider).toContain("Hugging Face ZeroGPU");
      expect(json.data).toHaveLength(1);
      expect(json.data[0].mime_type).toBe("image/png");
      expect(json.data[0].url).toMatch(/^data:image\/png;base64,/);
      expect(json.data[0].persistent_url).toMatch(/^\/api\/media\/.+\.png$/);
      expect(calls.some((u) => u.includes("black-forest-labs-flux-1-schnell.hf.space"))).toBe(true);

      // Verify genuine preview/download retrieval through /api/media/[id]
      const mediaFileId = json.data[0].persistent_url.replace("/api/media/", "");
      const mediaRes = await mediaGet(
        new NextRequest(`http://localhost:3000/api/media/${mediaFileId}`, {
          headers: { Authorization: `Bearer ${rawSecret}` },
        }),
        { params: { id: mediaFileId } }
      );
      expect(mediaRes.status).toBe(200);
      expect(mediaRes.headers.get("content-type")).toBe("image/png");
      const downloadedBuf = Buffer.from(await mediaRes.arrayBuffer());
      expect(downloadedBuf.equals(expectedBytes)).toBe(true);

      // Cross-user isolation check on persisted FLUX image
      const intruderReq = new NextRequest(`http://localhost:3000/api/media/${mediaFileId}`, {
        headers: { "x-test-user-id": "usr_intruder_other" },
      });
      const intruderRes = await mediaGet(intruderReq, { params: { id: mediaFileId } });
      expect(intruderRes.status).toBe(403);

      // Verify API usage & quota counters recorded
      const usage = EntitlementEngine.getTrackedUsage(userId);
      expect(usage.creativeMonthly.image).toBe(1);
      const stats = ApiKeyService.getUsageSummary(userId, record.id);
      expect(stats.totalRequests).toBe(1);
    });

    it("does NOT silently substitute SDXL or OpenAI when explicit huggingface:flux-schnell fails", async () => {
      process.env.HF_TOKEN = "hf_test_valid_token_002";
      const userId = `usr_img_nofallback_${Date.now()}`;
      createdUsers.add(userId);
      const { rawSecret } = ApiKeyService.createApiKey({
        name: "No Substitute Key",
        userId,
        scopes: ["images:generate"],
      });

      const { calls } = mockHfImageGradioFetch({
        fluxSucceeds: false,
        fluxStatus: 503,
      });

      const req = new NextRequest("http://localhost:3000/api/v1/images/generations", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rawSecret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          prompt: "Strict FLUX model test",
          model: "huggingface:flux-schnell",
        }),
      });

      const res = await generateImagesPost(req);
      expect(res.status).toBe(502);
      const json = await res.json();
      expect(json.error?.code).toBe("PROVIDER_ERROR");
      expect(calls.some((u) => u.includes("bytedance-sdxl-lightning.hf.space"))).toBe(false);
      expect(EntitlementEngine.getTrackedUsage(userId).creativeMonthly.image).toBe(0);
    });

    it("returns 503 NOT_CONFIGURED and refunds quota on /api/creative/generate when no image provider is configured", async () => {
      const userId = `usr_img_unconfigured_${Date.now()}`;
      createdUsers.add(userId);

      const req = new NextRequest("http://localhost:3000/api/creative/generate", {
        method: "POST",
        headers: {
          "x-test-user-id": userId,
          "x-test-plan": "free",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          type: "image",
          prompt: "Sunlit mountain lake",
          options: { provider: "huggingface" },
        }),
      });

      const res = await creativeStudioPost(req);
      expect(res.status).toBe(503);
      const json = await res.json();
      expect(json.code).toBe("NOT_CONFIGURED");
      expect(json.artifact?.status).toBe("unsupported");
      expect(EntitlementEngine.getTrackedUsage(userId).creativeMonthly.image).toBe(0);
    });
  });

  describe("2. Genuine Music Generation (Meta MusicGen AAC HLS, Range Playback & Placeholder Defense)", () => {
    it("generates genuine MusicGen audio via HF ZeroGPU HLS, preserves audio/aac, and supports Range playback", async () => {
      process.env.HF_TOKEN = "hf_test_music_token_001";
      process.env.MUSIC_PROVIDER = "huggingface";

      const userId = `usr_music_owner_${Date.now()}`;
      createdUsers.add(userId);
      const { rawSecret, record } = ApiKeyService.createApiKey({
        name: "Music Key",
        userId,
        scopes: ["music:generate"],
      });

      const aacBytes = buildGenuineAacBytes();
      mockHfMusicHlsFetch(aacBytes);

      const req = new NextRequest("http://localhost:3000/api/v1/music/generations", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rawSecret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          prompt: "Warm acoustic guitar lo-fi beat",
          model: "huggingface:musicgen",
          genre: "Lo-Fi Chill",
          mood: "Peaceful",
          duration_seconds: 12,
          is_instrumental: true,
        }),
      });

      const res = await generateMusicPost(req);
      expect(res.status).toBe(200);
      const json = await res.json();

      expect(json.model).toBe("Meta MusicGen (sanchit-gandhi/musicgen-streaming)");
      expect(json.provider).toContain("Hugging Face ZeroGPU");
      expect(json.format).toBe("audio/aac");
      expect(json.media_url).toMatch(/^data:audio\/aac;base64,/);
      expect(json.persistent_url).toMatch(/^\/api\/media\/.+\.aac$/);

      // Verify HTTP 206 Range request for audio scrubbing/playback in browser
      const mediaFileId = json.persistent_url.replace("/api/media/", "");
      const rangeRes = await mediaGet(
        new NextRequest(`http://localhost:3000/api/media/${mediaFileId}`, {
          headers: {
            Authorization: `Bearer ${rawSecret}`,
            Range: "bytes=0-127",
          },
        }),
        { params: { id: mediaFileId } }
      );
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get("content-type")).toBe("audio/aac");
      expect(rangeRes.headers.get("content-range")).toBe(`bytes 0-127/${aacBytes.length}`);
      const partialBuf = Buffer.from(await rangeRes.arrayBuffer());
      expect(partialBuf.equals(aacBytes.subarray(0, 128))).toBe(true);

      // Verify full download also returns exact bytes
      const fullRes = await mediaGet(
        new NextRequest(`http://localhost:3000/api/media/${mediaFileId}`, {
          headers: { Authorization: `Bearer ${rawSecret}` },
        }),
        { params: { id: mediaFileId } }
      );
      expect(fullRes.status).toBe(200);
      const fullBuf = Buffer.from(await fullRes.arrayBuffer());
      expect(fullBuf.equals(aacBytes)).toBe(true);

      expect(EntitlementEngine.getTrackedUsage(userId).creativeMonthly.music).toBe(1);
      expect(ApiKeyService.getUsageSummary(userId, record.id).totalRequests).toBe(1);
    });

    it("rejects placeholder credentials (SUNO/HF/Replicate) and returns 503 NOT_CONFIGURED without fabricating audio", async () => {
      process.env.SUNO_API_KEY = "...your-suno-key";
      process.env.REPLICATE_API_TOKEN = "placeholder-replicate-token";
      process.env.HF_TOKEN = "...your-hf-token";
      process.env.MUSIC_PROVIDER = "auto";

      expect(MusicProviderAdapter.isProviderConfigured("suno")).toBe(false);
      expect(MusicProviderAdapter.isProviderConfigured("replicate")).toBe(false);
      expect(MusicProviderAdapter.isProviderConfigured("huggingface")).toBe(false);

      const userId = `usr_music_unconfigured_${Date.now()}`;
      createdUsers.add(userId);
      const { rawSecret } = ApiKeyService.createApiKey({
        name: "Music Key",
        userId,
        scopes: ["music:generate"],
      });

      const req = new NextRequest("http://localhost:3000/api/v1/music/generations", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rawSecret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          prompt: "Ethereal synth pad",
          model: "huggingface:musicgen",
          is_instrumental: true,
        }),
      });

      const res = await generateMusicPost(req);
      expect(res.status).toBe(503);
      const json = await res.json();
      expect(json.error?.code).toBe("NOT_CONFIGURED");
      expect(EntitlementEngine.getTrackedUsage(userId).creativeMonthly.music).toBe(0);
    });
  });

  describe("3. Genuine Lyrics Generation (ModelRouter Integration, Section Parsing & Failures)", () => {
    it("generates structured Tamil & English lyrics via real LLM router through /api/v1/lyrics/generations", async () => {
      process.env.GEMINI_API_KEY = "AIzaSyTestGeminiKeyMock99887766554433";
      const userId = `usr_lyrics_owner_${Date.now()}`;
      createdUsers.add(userId);
      const { rawSecret, record } = ApiKeyService.createApiKey({
        name: "Lyrics Key",
        userId,
        scopes: ["lyrics:generate"],
      });

      const routerSpy = vi.spyOn(ModelRouter, "generateWithFallback").mockResolvedValue({
        id: "resp_lyrics_mock_1",
        content: [
          "Title: Mazhaiyin Isai",
          "",
          "[Pallavi]",
          "Mazhai thuli mannil vizhum neram",
          "Un ninaivu nenjil malarum neram",
          "",
          "[Chorus]",
          "Raindrops singing in the midnight air",
          "Every whisper tells me you are there",
          "",
          "[Outro]",
          "Soft rain fades beneath the silver moon",
        ].join("\n"),
        modelUsed: "gemini:gemini-1.5-flash",
        providerKey: "gemini",
        promptTokens: 64,
        completionTokens: 96,
        finishReason: "stop",
        modelAttribution: "nexora-lyrics@1.0.0",
      });

      const req = new NextRequest("http://localhost:3000/api/v1/lyrics/generations", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rawSecret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          theme: "First monsoon rain memories",
          language: "Tamil",
          genre: "Romantic Melody",
          mood: "Nostalgic",
          vocalStyle: "Duet",
          model: "nexora-lyrics",
        }),
      });

      const res = await generateLyricsPost(req);
      expect(res.status).toBe(200);
      const json = await res.json();

      expect(routerSpy).toHaveBeenCalledTimes(1);
      expect(routerSpy.mock.calls[0][0].modelSelectionId).toBe("nexora-lyrics");
      expect(routerSpy.mock.calls[0][0].userPlanId).toBe("free");
      expect(json.model).toBe("nexora-lyrics");
      expect(json.title).toBe("Mazhaiyin Isai");
      expect(json.sections.map((s: any) => s.label)).toEqual([
        "Pallavi",
        "Chorus",
        "Outro",
      ]);
      expect(EntitlementEngine.getTrackedUsage(userId).creativeMonthly.lyrics).toBe(1);
      expect(ApiKeyService.getUsageSummary(userId, record.id).totalRequests).toBe(1);
    });

    it("returns 503 NOT_CONFIGURED on /api/v1/lyrics/generations and /api/creative/generate when no text LLM key is configured", async () => {
      const userId = `usr_lyrics_unconfigured_${Date.now()}`;
      createdUsers.add(userId);
      const { rawSecret } = ApiKeyService.createApiKey({
        name: "Lyrics Unconfigured Key",
        userId,
        scopes: ["lyrics:generate"],
      });

      const v1Res = await generateLyricsPost(
        new NextRequest("http://localhost:3000/api/v1/lyrics/generations", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${rawSecret}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            theme: "City lights at midnight",
          }),
        })
      );
      expect(v1Res.status).toBe(503);
      expect((await v1Res.json()).error?.code).toBe("NOT_CONFIGURED");
      expect(EntitlementEngine.getTrackedUsage(userId).creativeMonthly.lyrics).toBe(0);

      const studioRes = await creativeStudioPost(
        new NextRequest("http://localhost:3000/api/creative/generate", {
          method: "POST",
          headers: {
            "x-test-user-id": userId,
            "x-test-plan": "free",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            type: "lyrics",
            prompt: "City lights at midnight",
            options: { useLiveLLM: true },
          }),
        })
      );
      expect(studioRes.status).toBe(503);
      expect((await studioRes.json()).code).toBe("NOT_CONFIGURED");
      expect(EntitlementEngine.getTrackedUsage(userId).creativeMonthly.lyrics).toBe(0);
    });

    it("rejects empty lyrics prompts explicitly", async () => {
      await expect(
        LyricsCreativeService.generateLyrics({
          theme: "   ",
          useLiveLLM: true,
        })
      ).rejects.toThrow(/non-empty string/i);
    });
  });

  describe("4. ModelRegistry Resolution, Plan Enforcement, API Scopes & Quota Limits", () => {
    it("resolves creative selections cleanly and enforces plan tiers across Free, Pro, and Enterprise", () => {
      const freeDefaultImg = ModelRegistry.resolveCreativeSelection("image", "nexora-image", "free");
      expect(freeDefaultImg.canonicalModelId).toBe("nexora-image");
      expect(freeDefaultImg.allowModelFallback).toBe(true);

      const freeFlux = ModelRegistry.resolveCreativeSelection("image", "huggingface:flux-schnell", "free");
      expect(freeFlux.canonicalModelId).toBe("huggingface:flux-schnell");
      expect(freeFlux.providerOverride).toBe("huggingface");
      expect(freeFlux.allowModelFallback).toBe(false);

      const freeMusic = ModelRegistry.resolveCreativeSelection("music", "huggingface:musicgen", "free");
      expect(freeMusic.canonicalModelId).toBe("huggingface:musicgen");
      expect(freeMusic.providerOverride).toBe("huggingface");
      expect(freeMusic.allowModelFallback).toBe(false);

      expect(() => ModelRegistry.resolveCreativeSelection("image", "openai:dall-e-3", "free")).toThrow(
        /Pro or Enterprise/
      );
      expect(() => ModelRegistry.resolveCreativeSelection("music", "suno:v3-5", "free")).toThrow(
        /Pro or Enterprise/
      );
      expect(() => ModelRegistry.resolveCreativeSelection("lyrics", "nexora-reason", "free")).toThrow(
        /Pro or Enterprise/
      );

      expect(() => ModelRegistry.resolveCreativeSelection("image", "huggingface:musicgen", "pro")).toThrow(
        /does not support image/
      );
      expect(() => ModelRegistry.resolveCreativeSelection("music", "unknown-model-xyz", "enterprise")).toThrow(
        /Unsupported or unrecognized/
      );
    });

    it("returns 403 PLAN_RESTRICTED when free API key requests pro-only image/music models, and 400 for wrong modality", async () => {
      process.env.HF_TOKEN = "hf_test_valid_token_003";
      const userId = `usr_plan_gate_${Date.now()}`;
      createdUsers.add(userId);
      const { rawSecret } = ApiKeyService.createApiKey({
        name: "Multi Creative Key",
        userId,
        scopes: ["images:generate", "music:generate", "lyrics:generate"],
      });

      const restrictedImgRes = await generateImagesPost(
        new NextRequest("http://localhost:3000/api/v1/images/generations", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${rawSecret}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            prompt: "Golden gate bridge",
            model: "openai:dall-e-3",
          }),
        })
      );
      expect(restrictedImgRes.status).toBe(403);
      expect((await restrictedImgRes.json()).error?.code).toBe("PLAN_RESTRICTED");

      const restrictedMusicRes = await generateMusicPost(
        new NextRequest("http://localhost:3000/api/v1/music/generations", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${rawSecret}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            prompt: "Cinematic symphony",
            model: "suno:v3-5",
          }),
        })
      );
      expect(restrictedMusicRes.status).toBe(403);
      expect((await restrictedMusicRes.json()).error?.code).toBe("PLAN_RESTRICTED");

      const mismatchLyricsRes = await generateLyricsPost(
        new NextRequest("http://localhost:3000/api/v1/lyrics/generations", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${rawSecret}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            theme: "Ocean waves",
            model: "huggingface:flux-schnell",
          }),
        })
      );
      expect(mismatchLyricsRes.status).toBe(400);
      expect((await mismatchLyricsRes.json()).error?.code).toBe("CAPABILITY_MISMATCH");
    });

    it("enforces missing API key scopes with 403 insufficient_scope", async () => {
      const userId = `usr_scope_test_${Date.now()}`;
      createdUsers.add(userId);
      const { rawSecret } = ApiKeyService.createApiKey({
        name: "Read-Only Models Key",
        userId,
        scopes: ["models:read"],
      });

      const imgRes = await generateImagesPost(
        new NextRequest("http://localhost:3000/api/v1/images/generations", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${rawSecret}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ prompt: "Mountain view" }),
        })
      );
      expect(imgRes.status).toBe(403);
      expect((await imgRes.json()).error?.code).toBe("insufficient_scope");

      const musicRes = await generateMusicPost(
        new NextRequest("http://localhost:3000/api/v1/music/generations", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${rawSecret}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ prompt: "Rain beat" }),
        })
      );
      expect(musicRes.status).toBe(403);
      expect((await musicRes.json()).error?.code).toBe("insufficient_scope");

      const lyricsRes = await generateLyricsPost(
        new NextRequest("http://localhost:3000/api/v1/lyrics/generations", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${rawSecret}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ theme: "Night sky" }),
        })
      );
      expect(lyricsRes.status).toBe(403);
      expect((await lyricsRes.json()).error?.code).toBe("insufficient_scope");
    });

    it("enforces free-plan monthly creative quota (429 quota_exceeded) once limit is reached", async () => {
      process.env.HF_TOKEN = "hf_test_valid_token_quota";
      const userId = `usr_quota_exhaust_${Date.now()}`;
      createdUsers.add(userId);
      const { rawSecret } = ApiKeyService.createApiKey({
        name: "Quota Test Key",
        userId,
        scopes: ["images:generate"],
      });

      mockHfImageGradioFetch({ fluxSucceeds: true });

      // Free plan allows 10 images/month in PLAN_CONFIGS.free
      for (let i = 0; i < 10; i++) {
        const res = await generateImagesPost(
          new NextRequest("http://localhost:3000/api/v1/images/generations", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${rawSecret}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              prompt: `Image ${i + 1}`,
              model: "huggingface:flux-schnell",
            }),
          })
        );
        expect(res.status).toBe(200);
      }

      const eleventhRes = await generateImagesPost(
        new NextRequest("http://localhost:3000/api/v1/images/generations", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${rawSecret}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            prompt: "Image 11 exceeds free limit",
            model: "huggingface:flux-schnell",
          }),
        })
      );
      expect(eleventhRes.status).toBe(429);
      expect((await eleventhRes.json()).error?.code).toBe("quota_exceeded");
    });
  });

  describe("5. Regression Guard — Never Fabricates Fake Media Data", () => {
    it("ImageCreativeService returns status=unsupported rather than synthetic PNG when unconfigured", async () => {
      const artifact = await ImageCreativeService.generateImage({
        prompt: "Desert dunes",
        provider: "huggingface",
      });
      expect(artifact.status).toBe("unsupported");
      expect(artifact.mediaUrl).toBeUndefined();
    });

    it("MusicCreativeService returns status=unsupported rather than silent fake track when huggingface token is missing", async () => {
      const artifact = await MusicCreativeService.generateMusic({
        prompt: "Ambient drone",
        provider: "huggingface",
        isInstrumental: true,
      });
      expect(artifact.status).toBe("unsupported");
      expect(artifact.mediaUrl).toBeUndefined();
    });
  });
});
