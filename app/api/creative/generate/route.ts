import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { ImageCreativeService } from "@/lib/ai/creative/image-service";
import { LyricsCreativeService } from "@/lib/ai/creative/lyrics-service";
import { MusicCreativeService } from "@/lib/ai/creative/music-service";
import { AudioCreativeService } from "@/lib/ai/creative/audio-service";
import { VideoCreativeService } from "@/lib/ai/creative/video-service";
import { EntitlementEngine } from "@/lib/entitlements/engine";
import { PlanTier } from "@/lib/entitlements/types";
import { resolveServerAuth } from "@/lib/auth/server-auth";
import { ensureFreshAdminConfig, isAdminConfigStorageError } from "@/lib/admin/model-admin";
import { ModelRegistry } from "@/lib/ai/model-registry";

const CreativeRequestSchema = z.object({
  type: z.enum(["image", "edited-image", "lyrics", "music", "voice", "transcription", "video"]),
  prompt: z.string().optional(),
  planTier: z.enum(["free", "pro", "family", "enterprise"]).default("free"),
  userId: z.string().default("usr_anonymous"),
  options: z.record(z.any()).optional(),
});

export async function POST(req: NextRequest) {
  try {
    // 0. Enforce server-side authentication
    const auth = await resolveServerAuth(req, { requireAuth: true });
    if (!auth.isAuthenticated || auth.errorResponse) {
      return auth.errorResponse || NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await ensureFreshAdminConfig();

    const json = await req.json();
    const parsed = CreativeRequestSchema.safeParse(json);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid request payload", details: parsed.error }, { status: 400 });
    }

    const { type, prompt = "", options = {} } = parsed.data;

    // Canonical identity and server-resolved entitlement (client payload values ignored)
    const userId = auth.userId;
    const planTier = auth.planTier;

    if (
      typeof options.model === "string" &&
      (type === "image" || type === "edited-image" || type === "music" || type === "lyrics" || type === "video")
    ) {
      const modality = type === "edited-image" ? "image" : type;
      try {
        ModelRegistry.resolveCreativeSelection(modality, options.model, planTier as PlanTier);
      } catch (modelErr: any) {
        return NextResponse.json(
          {
            success: false,
            code: modelErr?.code || "UNSUPPORTED_MODEL",
            error: modelErr?.message || "Selected creative model is unavailable.",
          },
          { status: modelErr?.status || 400 }
        );
      }
    }

    // 1. Quota Check based on Creative Type
    let quotaType: "image" | "image-edit" | "lyrics" | "music" | "audio" | "video" = "image";
    if (type === "edited-image") quotaType = "image-edit";
    else if (type === "lyrics") quotaType = "lyrics";
    else if (type === "music") quotaType = "music";
    else if (type === "voice" || type === "transcription") quotaType = "audio";
    else if (type === "video") quotaType = "video";

    const trackedUsage = EntitlementEngine.getTrackedUsage(userId);
    const currentCreativeCount = trackedUsage.creativeMonthly[quotaType] || 0;
    const quotaCheck = EntitlementEngine.checkCreativeQuota(
      planTier as PlanTier,
      quotaType,
      currentCreativeCount
    );
    if (!quotaCheck.allowed) {
      return NextResponse.json({ error: quotaCheck.reason }, { status: 429 });
    }

    // 2. Atomic Quota Reservation
    let reservationId: string;
    try {
      reservationId = await EntitlementEngine.reserveQuota(userId, "creative", {
        planTier: planTier as PlanTier,
        creativeType: quotaType,
      });
    } catch (quotaErr: any) {
      return NextResponse.json({ error: quotaErr.message || "Creative quota exceeded" }, { status: 429 });
    }

    let artifact = null;

    try {
      switch (type) {
        case "image":
          artifact = await ImageCreativeService.generateImage({
            prompt,
            aspectRatio: options.aspectRatio || "1:1",
            style: options.style || "cinematic",
            seed: options.seed,
            provider: options.provider,
            requestedModel: options.model,
            userId,
          });
          break;

        case "edited-image":
          if (!options.originalImageUrl) {
            await EntitlementEngine.releaseReservation(reservationId);
            return NextResponse.json({ error: "Original image URL or base64 is required for image editing" }, { status: 400 });
          }
          artifact = await ImageCreativeService.editImage({
            originalImageUrl: options.originalImageUrl,
            instruction: prompt || options.instruction || "Enhance image",
            operation: options.operation || "custom",
            targetBackground: options.targetBackground,
            aspectRatio: options.aspectRatio || "1:1",
            provider: options.provider,
            parentArtifactId: options.parentArtifactId,
            version: options.version,
            previousHistory: options.previousHistory,
            userId,
          });
          break;

        case "lyrics":
          artifact = await LyricsCreativeService.generateLyrics({
            theme: prompt || options.theme || "Love and hope",
            language: options.language || "English",
            genre: options.genre || "Romantic Melody",
            mood: options.mood || "Love",
            vocalStyle: options.vocalStyle || "Duet",
            songLength: options.songLength || "standard",
            useLiveLLM: process.env.NODE_ENV !== "test" || Boolean(options.useLiveLLM),
            modelSelectionId: options.model || "nexora-lyrics",
            userPlanId: planTier as PlanTier,
            userId,
            orgId: auth.orgId,
          });
          break;

        case "music":
          artifact = await MusicCreativeService.generateMusic({
            prompt: prompt || "Soothing acoustic melody",
            genre: options.genre || "Tamil Melody",
            mood: options.mood || "Romantic",
            lyricsSnippet: options.lyricsSnippet,
            fullExactLyrics: options.fullExactLyrics,
            isInstrumental: options.isInstrumental ?? true,
            tempoBpm: options.tempoBpm || 88,
            durationSeconds: options.durationSeconds || 24,
            provider: options.provider,
            userId,
            userPlanId: planTier as PlanTier,
            orgId: auth.orgId,
            useLiveLLM: process.env.NODE_ENV !== "test" || Boolean(options.useLiveLLM),
          });
          break;

        case "voice":
          artifact = await AudioCreativeService.generateVoice({
            text: prompt || options.text || "Hello from Nexora Creative Studio.",
            voiceName: options.voiceName || "nova",
            speed: options.speed || 1.0,
          });
          break;

        case "transcription":
          artifact = await AudioCreativeService.transcribeAudio({
            audioBase64: options.audioBase64,
            fileName: options.fileName || "audio-recording.wav",
          });
          break;

        case "video":
          artifact = await VideoCreativeService.generateVideo({
            prompt: prompt || options.prompt || "Scenic cinematic video",
            durationSeconds: options.durationSeconds || 5,
            aspectRatio: options.aspectRatio || "16:9",
            provider: options.provider,
            requestedModel: options.model,
            seed: options.seed,
            userId,
          });
          break;
      }

      if (artifact && (artifact.status === "unsupported" || artifact.status === "failed")) {
        await EntitlementEngine.releaseReservation(reservationId);
        return NextResponse.json(
          {
            success: false,
            code: artifact.status === "unsupported" ? "NOT_CONFIGURED" : "GENERATION_FAILED",
            error: artifact.errorMessage || "Creative operation could not be completed",
            artifact,
          },
          { status: artifact.status === "unsupported" ? 503 : 500 }
        );
      }

      await EntitlementEngine.reconcileReservation(reservationId);
      return NextResponse.json({ success: true, artifact });
    } catch (procErr: any) {
      await EntitlementEngine.releaseReservation(reservationId);
      const errMsg = procErr?.message || "Creative operation failed";
      const isNotConfigured = /not configured|missing.*key|api key|not_configured/i.test(errMsg);
      console.error("[Creative API] Processing error:", procErr);
      return NextResponse.json(
        {
          success: false,
          code: isNotConfigured ? "NOT_CONFIGURED" : "GENERATION_FAILED",
          error: errMsg,
        },
        { status: isNotConfigured ? 503 : 500 }
      );
    }
  } catch (err: any) {
    if (isAdminConfigStorageError(err)) {
      return NextResponse.json(
        { success: false, code: err.code, error: err.message },
        { status: 503 }
      );
    }
    return NextResponse.json({ error: err.message || "Internal server error" }, { status: 500 });
  }
}

