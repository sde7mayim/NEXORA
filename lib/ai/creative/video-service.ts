/**
 * NEXORA UNIVERSAL AI VIDEO SERVICE
 *
 * Dedicated video generation service enforcing:
 * - Genuine provider validation (Replicate, Luma, Runway)
 * - True status lifecycle: pending, success, failed, rate_limited, unsupported
 * - Honest error reporting when no video provider is configured
 * - Never returns storyboards, scene lists, prompt dumps, or fake video URLs
 */

import { randomInt, randomUUID } from "crypto";
import { CreativeArtifact, CreativeArtifactStatus, CreativeVideoMetadata } from "./creative-types";
import { HuggingFaceVideoAdapter } from "./huggingface-video-adapter";
import { MediaStorageService } from "./media-storage";

export interface GenerateVideoOptions {
  prompt: string;
  durationSeconds?: number;
  aspectRatio?: string;
  provider?: string;
  requestedModel?: string;
  allowFallback?: boolean;
  userId?: string;
  seed?: number;
}

export class VideoCreativeService {
  /**
   * Generates video through a verified provider or returns a truthful error.
   */
  static async generateVideo(options: GenerateVideoOptions): Promise<CreativeArtifact> {
    const {
      prompt,
      durationSeconds = 5,
      aspectRatio = "16:9",
      provider = process.env.VIDEO_PROVIDER || "auto",
      allowFallback = true,
    } = options;

    const cleanPrompt = (prompt || "").trim();
    const effectiveSeed = options.seed ?? randomInt(1, 999999);
    const jobId = randomUUID();

    const isHfConfigured = HuggingFaceVideoAdapter.isConfigured();
    const replicateToken = process.env.REPLICATE_API_TOKEN;
    const isReplicateConfigured = Boolean(
      replicateToken &&
        !replicateToken.includes("your-replicate-token") &&
        !replicateToken.includes("placeholder") &&
        !replicateToken.includes("...your-")
    );
    const lumaKey = process.env.LUMA_API_KEY;
    const isLumaConfigured = Boolean(
      lumaKey && !lumaKey.includes("your-luma-key") && !lumaKey.includes("placeholder")
    );
    const runwayKey = process.env.RUNWAY_API_KEY;
    const isRunwayConfigured = Boolean(
      runwayKey && !runwayKey.includes("your-runway-key") && !runwayKey.includes("placeholder")
    );

    const hasConfiguredProvider =
      isHfConfigured || isReplicateConfigured || isLumaConfigured || isRunwayConfigured;

    if (!hasConfiguredProvider || provider === "none") {
      return {
        id: `art_vid_${Date.now()}_${randomUUID().slice(0, 8)}`,
        type: "video",
        title: this.truncateTitle(cleanPrompt),
        subtitle: `VIDEO • ${aspectRatio} • Provider Not Configured`,
        mediaUrl: undefined,
        status: "unsupported",
        errorMessage:
          "AI Video Generation provider is not configured. Please configure HF_TOKEN, REPLICATE_API_TOKEN, LUMA_API_KEY, or RUNWAY_API_KEY in .env.local to enable video generation.",
        createdAt: new Date().toISOString(),
        videoMetadata: {
          prompt: cleanPrompt,
          durationSeconds,
          aspectRatio,
          provider: "None",
          jobId,
          seed: effectiveSeed,
        },
      };
    }

    // Priority 1: Zero-Budget Hugging Face ZeroGPU Text-To-Video (Free)
    if (provider === "huggingface" || provider === "zerogpu" || (provider === "auto" && isHfConfigured)) {
      if (!isHfConfigured) {
        return {
          id: `art_vid_${Date.now()}_${randomUUID().slice(0, 8)}`,
          type: "video",
          title: this.truncateTitle(cleanPrompt),
          subtitle: `VIDEO • ${aspectRatio} • HF_TOKEN Required`,
          mediaUrl: undefined,
          status: "unsupported",
          errorMessage: "HF_TOKEN is not configured for Hugging Face ZeroGPU video generation.",
          createdAt: new Date().toISOString(),
          videoMetadata: {
            prompt: cleanPrompt,
            durationSeconds,
            aspectRatio,
            provider: "Hugging Face ZeroGPU",
            jobId,
            seed: effectiveSeed,
          },
        };
      }
      try {
        const hfResult = await HuggingFaceVideoAdapter.generate({
          prompt: cleanPrompt,
          durationSeconds,
          aspectRatio,
          seed: effectiveSeed,
        });

        const artifactId = `art_vid_${Date.now()}_${randomUUID().slice(0, 8)}`;
        let persistentMediaUrl = hfResult.mediaUrl;
        if (options.userId && hfResult.mediaUrl) {
          try {
            persistentMediaUrl =
              (await MediaStorageService.persistArtifactMedia({
                id: artifactId,
                userId: options.userId,
                mediaUrl: hfResult.mediaUrl,
                type: "video",
                mimeType: "video/mp4",
              })) || hfResult.mediaUrl;
          } catch (persistErr) {
            console.warn("[VideoCreativeService] Local persistent media storage warning:", persistErr);
          }
        }

        return {
          id: artifactId,
          type: "video",
          title: this.truncateTitle(cleanPrompt),
          subtitle: `VIDEO • ${aspectRatio} • Hugging Face ZeroGPU (${hfResult.model})`,
          mediaUrl: persistentMediaUrl,
          persistentUrl: persistentMediaUrl,
          status: "ready",
          createdAt: new Date().toISOString(),
          videoMetadata: {
            prompt: cleanPrompt,
            durationSeconds: hfResult.durationSeconds,
            aspectRatio,
            provider: "Hugging Face ZeroGPU",
            model: hfResult.model,
            format: "video/mp4",
            fps: 16,
            resolution: "512x512",
            jobId: hfResult.jobId,
            seed: hfResult.seed,
          },
        };
      } catch (hfErr: any) {
        console.warn("[VideoCreativeService] HuggingFace video generation failed:", hfErr?.message || hfErr);
        // Never silently switch to paid providers when huggingface explicitly chosen or allowFallback is false
        if (provider === "huggingface" || provider === "zerogpu" || !allowFallback) {
          return {
            id: `art_vid_${Date.now()}_${randomUUID().slice(0, 8)}`,
            type: "video",
            title: this.truncateTitle(cleanPrompt),
            subtitle: `VIDEO • ${aspectRatio} • Hugging Face Failed`,
            mediaUrl: undefined,
            status: "failed",
            errorMessage: hfErr?.message || "Hugging Face ZeroGPU video generation failed.",
            createdAt: new Date().toISOString(),
            videoMetadata: {
              prompt: cleanPrompt,
              provider: "Hugging Face ZeroGPU",
              model: "ModelScope Text-To-Video",
              aspectRatio,
              durationSeconds,
              jobId,
              seed: effectiveSeed,
            },
          };
        }
      }
    }

    // If Replicate is configured and selected/allowed, invoke video prediction
    if (isReplicateConfigured && (provider === "replicate" || provider === "auto")) {
      try {
        const startRes = await fetch(
          "https://api.replicate.com/v1/models/minimax/video-01/predictions",
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${replicateToken}`,
              "Content-Type": "application/json",
              Prefer: "wait=30",
            },
            body: JSON.stringify({
              input: {
                prompt,
                prompt_optimizer: true,
              },
            }),
            signal: AbortSignal.timeout(45000),
          }
        );

        if (!startRes.ok) {
          const errData = await startRes.json().catch(() => ({}));
          const status = startRes.status;
          const isRateLimit = status === 429;
          return {
            id: `art_vid_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
            type: "video",
            title: this.truncateTitle(prompt),
            subtitle: `VIDEO • ${aspectRatio} • ${isRateLimit ? "Rate Limited" : "Generation Failed"}`,
            mediaUrl: undefined,
            status: isRateLimit ? "rate_limited" : "failed",
            errorMessage: errData?.detail || `Replicate API error: HTTP ${status}`,
            createdAt: new Date().toISOString(),
            videoMetadata: {
              prompt,
              provider: "Replicate",
              model: "minimax/video-01",
              aspectRatio,
              durationSeconds,
            },
          };
        }

        let prediction = await startRes.json();
        const startTime = Date.now();

        while (
          prediction.status !== "succeeded" &&
          prediction.status !== "failed" &&
          prediction.status !== "canceled"
        ) {
          if (Date.now() - startTime > 90000) {
            throw new Error("Video generation timed out after 90 seconds.");
          }
          await new Promise((r) => setTimeout(r, 3000));
          const pollRes = await fetch(
            prediction.urls?.get || `https://api.replicate.com/v1/predictions/${prediction.id}`,
            {
              headers: { Authorization: `Bearer ${replicateToken}` },
            }
          );
          if (pollRes.ok) {
            prediction = await pollRes.json();
          }
        }

        if (prediction.status !== "succeeded") {
          return {
            id: `art_vid_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
            type: "video",
            title: this.truncateTitle(prompt),
            status: "failed",
            errorMessage: prediction.error || `Video generation failed with status: ${prediction.status}`,
            createdAt: new Date().toISOString(),
            videoMetadata: {
              prompt,
              provider: "Replicate",
              model: "minimax/video-01",
              aspectRatio,
              durationSeconds,
            },
          };
        }

        const outputUrl = Array.isArray(prediction.output)
          ? prediction.output[0]
          : prediction.output;

        if (!outputUrl || typeof outputUrl !== "string") {
          throw new Error("Replicate did not return a valid video output URL.");
        }

        return {
          id: `art_vid_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
          type: "video",
          title: this.truncateTitle(prompt),
          subtitle: `VIDEO • ${aspectRatio} • ${durationSeconds}s`,
          mediaUrl: outputUrl,
          thumbnailUrl: outputUrl,
          status: "success",
          createdAt: new Date().toISOString(),
          videoMetadata: {
            prompt,
            provider: "Replicate",
            model: "minimax/video-01",
            format: "mp4",
            aspectRatio,
            durationSeconds,
          },
        };
      } catch (err: any) {
        return {
          id: `art_vid_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
          type: "video",
          title: this.truncateTitle(prompt),
          status: "failed",
          errorMessage: err?.message || "Video generation failed.",
          createdAt: new Date().toISOString(),
          videoMetadata: {
            prompt,
            provider: "Replicate",
            aspectRatio,
            durationSeconds,
          },
        };
      }
    }

    return {
      id: `art_vid_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      type: "video",
      title: this.truncateTitle(prompt),
      status: "unsupported",
      errorMessage: "AI Video Generation provider is not configured. Please set REPLICATE_API_TOKEN in .env.local.",
      createdAt: new Date().toISOString(),
      videoMetadata: {
        prompt,
        provider: "None",
      },
    };
  }

  private static truncateTitle(str: string): string {
    const clean = str.replace(/[^\w\s-]/g, "").trim();
    if (clean.length <= 48) return clean || "Generated Video";
    return clean.slice(0, 45) + "...";
  }
}

