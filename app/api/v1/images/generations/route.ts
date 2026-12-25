import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authenticateApiRequest, recordRequestUsage } from "@/lib/api-keys/auth-middleware";
import { ImageCreativeService } from "@/lib/ai/creative/image-service";
import { ImageAspectRatio, ImageStylePreset } from "@/lib/ai/creative/creative-types";
import { ImageProviderType } from "@/lib/ai/creative/image-provider-adapter";
import { ModelRegistry } from "@/lib/ai/model-registry";
import { resolveServerAuth } from "@/lib/auth/server-auth";
import { EntitlementEngine } from "@/lib/entitlements/engine";
import { ensureFreshAdminConfig, isAdminConfigStorageError } from "@/lib/admin/model-admin";

const ImageGenerationSchema = z.object({
  prompt: z.string().min(1, "prompt is required"),
  model: z.string().optional(),
  aspect_ratio: z.enum(["1:1", "16:9", "9:16", "4:3", "3:4", "21:9"]).optional().default("1:1"),
  style: z
    .enum([
      "photorealistic",
      "realistic",
      "cinematic",
      "anime",
      "digital-art",
      "fantasy",
      "neon-cyberpunk",
      "minimalist",
      "oil-painting",
      "3d-render",
    ])
    .optional()
    .default("photorealistic"),
  quality: z.enum(["standard", "hd"]).optional().default("standard"),
  provider: z.enum(["auto", "huggingface", "nexora", "gemini", "openai", "replicate"]).optional().default("auto"),
  seed: z.number().int().optional(),
});

export async function POST(req: NextRequest) {
  // 1. Authenticate API Key with images:generate scope
  const auth = await authenticateApiRequest(req, { requiredScope: "images:generate" });
  if (!auth.success) {
    return auth.response;
  }

  const { context } = auth;
  const endpoint = "/api/v1/images/generations";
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
    const parseResult = ImageGenerationSchema.safeParse(rawBody);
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

    const { prompt, model, aspect_ratio, style, quality, provider, seed } = parseResult.data;

    // 3. Test mode isolation: explicit honest sandbox response without fabricated image files or fake URLs
    if (context.environment === "test") {
      recordRequestUsage(context, endpoint, 200, 0, {
        provider: "nexora-sandbox",
        model: model || "flux-schnell-sandbox",
      });

      return NextResponse.json(
        {
          object: "image.sandbox",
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
              model: model || "nexora-image",
              aspect_ratio,
              style,
              quality,
              provider,
              seed,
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

    // 4. Resolve canonical plan & validate registry model selection (no silent model substitution)
    const ownerAuth = await resolveServerAuth(req, { requireAuth: false });
    const resolvedPlan =
      ownerAuth.isAuthenticated && ownerAuth.userId === context.userId
        ? ownerAuth.planTier
        : "free";

    let selection: ReturnType<typeof ModelRegistry.resolveCreativeSelection>;
    try {
      selection = ModelRegistry.resolveCreativeSelection("image", model, resolvedPlan);
    } catch (modelErr: any) {
      const status = modelErr?.status || 400;
      const code = modelErr?.code || "UNSUPPORTED_MODEL";
      recordRequestUsage(context, endpoint, status, 0);
      return NextResponse.json(
        {
          error: {
            message: modelErr?.message || "Invalid or restricted image model selection.",
            type: status === 403 ? "permission_error" : "invalid_request_error",
            code,
          },
        },
        { status, headers: auth.headers }
      );
    }

    const effectiveProvider = (
      provider !== "auto"
        ? provider
        : selection.providerOverride || "auto"
    ) as ImageProviderType;
    const allowFallback = selection.allowModelFallback && provider === "auto";

    // 5. Enforce monthly image generation quota atomically
    try {
      reservationId = await EntitlementEngine.reserveQuota(context.userId, "creative", {
        planTier: resolvedPlan,
        creativeType: "image",
      });
    } catch (quotaErr: any) {
      recordRequestUsage(context, endpoint, 429, 0);
      return NextResponse.json(
        {
          error: {
            message: quotaErr?.message || "Monthly image generation quota exceeded.",
            type: "rate_limit_error",
            code: "quota_exceeded",
          },
        },
        { status: 429, headers: auth.headers }
      );
    }

    // 6. Live execution via ImageCreativeService
    const artifact = await ImageCreativeService.generateImage({
      prompt,
      aspectRatio: aspect_ratio as ImageAspectRatio,
      style: style as ImageStylePreset,
      quality,
      provider: effectiveProvider,
      requestedModel: selection.externalModel?.providerModelId || selection.canonicalModelId,
      allowFallback,
      seed,
      userId: context.userId,
    });

    const durationMs = Date.now() - context.startTime;
    const isUnconfigured =
      artifact.status === "unsupported" ||
      (artifact.errorMessage && /not configured|missing.*key|hf_token/i.test(artifact.errorMessage));

    // If engine is unconfigured, release quota and return honest NOT_CONFIGURED error
    if (isUnconfigured || !artifact.mediaUrl) {
      if (reservationId) {
        await EntitlementEngine.releaseReservation(reservationId);
        reservationId = null;
      }
      const code = isUnconfigured ? "NOT_CONFIGURED" : "PROVIDER_ERROR";
      const status = isUnconfigured ? 503 : 502;
      recordRequestUsage(context, endpoint, status, 0, {
        provider: artifact.imageMetadata?.provider || effectiveProvider,
        model: selection.canonicalModelId,
      });

      return NextResponse.json(
        {
          error: {
            message: artifact.errorMessage || "Image generation engine is currently unavailable.",
            type: "provider_error",
            code,
            provider: artifact.imageMetadata?.provider || effectiveProvider,
            status_reason: artifact.errorCategory || "missing_api_key",
          },
        },
        { status, headers: auth.headers }
      );
    }

    await EntitlementEngine.reconcileReservation(reservationId);
    reservationId = null;

    const detectedMime = artifact.mediaUrl.startsWith("data:image/webp")
      ? "image/webp"
      : artifact.mediaUrl.startsWith("data:image/png")
      ? "image/png"
      : artifact.mediaUrl.startsWith("data:image/jpeg")
      ? "image/jpeg"
      : artifact.imageMetadata?.format || "image/png";

    const actualModel = artifact.imageMetadata?.model || selection.canonicalModelId;

    // 7. Successful real image generation
    recordRequestUsage(context, endpoint, 200, 1, {
      provider: artifact.imageMetadata?.provider || effectiveProvider,
      model: actualModel,
    });

    return NextResponse.json(
      {
        id: artifact.id,
        object: "image.generation",
        created: Math.floor(Date.now() / 1000),
        model: actualModel,
        prompt,
        data: [
          {
            url: artifact.mediaUrl,
            persistent_url: artifact.persistentUrl,
            revised_prompt: artifact.imageMetadata?.revisedPrompt || prompt,
            mime_type: detectedMime,
          },
        ],
        aspect_ratio,
        resolution: artifact.imageMetadata?.resolution,
        provider: artifact.imageMetadata?.provider,
        style,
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
      await EntitlementEngine.releaseReservation(reservationId).catch(() => {});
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
    const errorMsg = (err as Error).message || "Internal server error during image generation.";
    recordRequestUsage(context, endpoint, 500, 0);
    return NextResponse.json(
      {
        error: {
          message: errorMsg,
          type: "api_error",
          code: "image_generation_failed",
        },
      },
      { status: 500, headers: auth.headers }
    );
  }
}
