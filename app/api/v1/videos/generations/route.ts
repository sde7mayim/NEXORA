import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authenticateApiRequest, recordRequestUsage } from "@/lib/api-keys/auth-middleware";
import { VideoCreativeService } from "@/lib/ai/creative/video-service";
import { ModelRegistry } from "@/lib/ai/model-registry";
import { resolveServerAuth } from "@/lib/auth/server-auth";
import { EntitlementEngine } from "@/lib/entitlements/engine";
import { ensureFreshAdminConfig, isAdminConfigStorageError } from "@/lib/admin/model-admin";

const VideoGenerationSchema = z.object({
  prompt: z.string().min(1, "prompt is required"),
  model: z.string().optional(),
  duration_seconds: z.number().int().min(2).max(60).optional().default(5),
  aspect_ratio: z.enum(["16:9", "9:16", "1:1", "4:3"]).optional().default("16:9"),
  provider: z.string().optional().default("auto"),
  seed: z.number().int().optional(),
});

export async function POST(req: NextRequest) {
  // 1. Authenticate API Key with videos:generate scope
  const auth = await authenticateApiRequest(req, { requiredScope: "videos:generate" });
  if (!auth.success) {
    return auth.response;
  }

  const { context } = auth;
  const endpoint = "/api/v1/videos/generations";
  let reservationId: string | null = null;

  try {
    let rawBody: any;
    try {
      rawBody = await req.json();
    } catch {
      recordRequestUsage(context, endpoint, 400, 0);
      return NextResponse.json(
        { error: { message: "Invalid JSON request body.", type: "invalid_request_error", code: "bad_json" } },
        { status: 400, headers: auth.headers }
      );
    }

    // 2. Validate input schema
    const parseResult = VideoGenerationSchema.safeParse(rawBody);
    if (!parseResult.success) {
      recordRequestUsage(context, endpoint, 400, 0);
      return NextResponse.json(
        {
          error: {
            message: parseResult.error.errors.map((e) => `${e.path.join(".")}: ${e.message}`).join(", "),
            type: "invalid_request_error",
            code: "validation_error",
          },
        },
        { status: 400, headers: auth.headers }
      );
    }

    const { prompt, model, duration_seconds, aspect_ratio, provider, seed } = parseResult.data;

    // 3. Test mode isolation: explicit honest sandbox response without fabricated video files or fake URLs
    if (context.environment === "test") {
      recordRequestUsage(context, endpoint, 200, 0, {
        provider: "nexora-sandbox",
        model: model || "nexora-video",
      });

      return NextResponse.json(
        {
          object: "video.sandbox",
          sandbox: true,
          simulated: true,
          billing_units: 0,
          artifact_generated: false,
          message: "Sandbox execution completed. No AI inference was performed.",
          request_validation: {
            status: "valid",
            endpoint,
            parameters: {
              prompt,
              model: model || "nexora-video",
              duration_seconds,
              aspect_ratio,
              provider,
            },
          },
          nexora_execution: {
            environment: "test",
            sandbox: true,
            simulated: true,
            billing_units: 0,
            artifact_generated: false,
            correlation_id: context.correlationId,
            latency_ms: Date.now() - context.startTime,
            status: "simulated_success",
          },
        },
        {
          status: 200,
          headers: {
            ...auth.headers,
            "x-nexora-environment": "test",
          },
        }
      );
    }

    await ensureFreshAdminConfig();

    // 4. Resolve canonical plan & validate registry model selection
    const ownerAuth = await resolveServerAuth(req, { requireAuth: false });
    const resolvedPlan =
      ownerAuth.isAuthenticated && ownerAuth.userId === context.userId
        ? ownerAuth.planTier
        : "free";

    let selection: ReturnType<typeof ModelRegistry.resolveCreativeSelection>;
    try {
      selection = ModelRegistry.resolveCreativeSelection("video", model, resolvedPlan);
    } catch (modelErr: any) {
      const status = modelErr?.status || 400;
      const code = modelErr?.code || "UNSUPPORTED_MODEL";
      recordRequestUsage(context, endpoint, status, 0);
      return NextResponse.json(
        {
          error: {
            message: modelErr?.message || "Invalid or restricted video model selection.",
            type: status === 403 ? "permission_error" : "invalid_request_error",
            code,
          },
        },
        { status, headers: auth.headers }
      );
    }

    const effectiveProvider =
      provider !== "auto" ? provider : selection.providerOverride || "auto";
    const allowFallback = selection.allowModelFallback && provider === "auto";

    // 5. Enforce monthly video generation quota atomically
    try {
      reservationId = await EntitlementEngine.reserveQuota(context.userId, "creative", {
        planTier: resolvedPlan,
        creativeType: "video",
      });
    } catch (quotaErr: any) {
      recordRequestUsage(context, endpoint, 429, 0);
      return NextResponse.json(
        {
          error: {
            message: quotaErr?.message || "Monthly video generation quota exceeded.",
            type: "rate_limit_error",
            code: "quota_exceeded",
          },
        },
        { status: 429, headers: auth.headers }
      );
    }

    // 6. Live execution via VideoCreativeService
    const artifact = await VideoCreativeService.generateVideo({
      prompt,
      durationSeconds: duration_seconds,
      aspectRatio: aspect_ratio,
      provider: effectiveProvider,
      requestedModel: selection.externalModel?.providerModelId || selection.canonicalModelId,
      allowFallback,
      userId: context.userId,
      seed,
    });

    const durationMs = Date.now() - context.startTime;
    const isUnconfigured =
      artifact.status === "unsupported" ||
      (artifact.errorMessage && /not configured|missing.*token|hf_token|replicate.*not configured/i.test(artifact.errorMessage));

    // Return honest NOT_CONFIGURED without fabricating fake video assets
    if (isUnconfigured || !artifact.mediaUrl) {
      if (reservationId) {
        await EntitlementEngine.releaseReservation(reservationId);
        reservationId = null;
      }
      const code = isUnconfigured ? "NOT_CONFIGURED" : "PROVIDER_ERROR";
      const status = isUnconfigured ? 503 : 502;
      recordRequestUsage(context, endpoint, status, 0, {
        provider: artifact.videoMetadata?.provider || effectiveProvider,
        model: selection.canonicalModelId,
      });

      return NextResponse.json(
        {
          error: {
            message: artifact.errorMessage || "Video generation provider is not configured or unavailable.",
            type: "provider_error",
            code,
            provider: artifact.videoMetadata?.provider || effectiveProvider,
          },
        },
        { status, headers: auth.headers }
      );
    }

    await EntitlementEngine.reconcileReservation(reservationId);
    reservationId = null;

    const actualModel = artifact.videoMetadata?.model || selection.canonicalModelId;

    // 7. Successful generation
    recordRequestUsage(context, endpoint, 200, 1, {
      provider: artifact.videoMetadata?.provider || effectiveProvider,
      model: actualModel,
    });

    return NextResponse.json(
      {
        id: artifact.id,
        object: "video.generation",
        job_id: artifact.videoMetadata?.jobId,
        created: Math.floor(Date.now() / 1000),
        model: actualModel,
        provider: artifact.videoMetadata?.provider || effectiveProvider,
        title: artifact.title,
        subtitle: artifact.subtitle,
        prompt,
        media_url: artifact.mediaUrl,
        persistent_url: artifact.persistentUrl,
        duration_seconds: artifact.videoMetadata?.durationSeconds || duration_seconds,
        aspect_ratio: artifact.videoMetadata?.aspectRatio || aspect_ratio,
        nexora_execution: {
          environment: context.environment,
          correlation_id: context.correlationId,
          latency_ms: durationMs,
          status: "success",
        },
      },
      {
        status: 200,
        headers: {
          ...auth.headers,
          "x-nexora-environment": context.environment,
        },
      }
    );
  } catch (err) {
    if (reservationId) {
      await EntitlementEngine.releaseReservation(reservationId).catch(() => { });
    }
    if (isAdminConfigStorageError(err)) {
      recordRequestUsage(context, endpoint, 503, 0);
      return NextResponse.json(
        {
          error: {
            message: err.message,
            type: "server_error",
            code: err.code,
          },
        },
        { status: 503, headers: auth.headers }
      );
    }
    const errorMsg = (err as Error).message || "Internal server error during video generation.";
    recordRequestUsage(context, endpoint, 500, 0);
    return NextResponse.json(
      {
        error: {
          message: errorMsg,
          type: "api_error",
          code: "video_generation_failed",
        },
      },
      { status: 500, headers: auth.headers }
    );
  }
}
