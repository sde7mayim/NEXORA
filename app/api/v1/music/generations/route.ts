import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authenticateApiRequest, recordRequestUsage } from "@/lib/api-keys/auth-middleware";
import { MusicCreativeService } from "@/lib/ai/creative/music-service";
import { MusicProviderType } from "@/lib/ai/creative/music-provider-adapter";
import { ModelRegistry } from "@/lib/ai/model-registry";
import { resolveServerAuth } from "@/lib/auth/server-auth";
import { EntitlementEngine } from "@/lib/entitlements/engine";
import { ensureFreshAdminConfig, isAdminConfigStorageError } from "@/lib/admin/model-admin";

const MusicGenerationSchema = z.object({
  prompt: z.string().min(1, "prompt is required"),
  model: z.string().optional(),
  genre: z.string().optional().default("Acoustic Melody"),
  mood: z.string().optional().default("Uplifting"),
  lyrics: z.string().optional(),
  is_instrumental: z.boolean().optional().default(false),
  tempo_bpm: z.number().int().min(40).max(220).optional().default(88),
  duration_seconds: z.number().int().min(5).max(180).optional().default(30),
  provider: z.enum(["auto", "huggingface", "synthesizer", "suno", "udio", "replicate", "elevenlabs", "none"]).optional().default("auto"),
});

export async function POST(req: NextRequest) {
  // 1. Authenticate API Key with music:generate scope
  const auth = await authenticateApiRequest(req, { requiredScope: "music:generate" });
  if (!auth.success) {
    return auth.response;
  }

  const { context } = auth;
  const endpoint = "/api/v1/music/generations";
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
    const parseResult = MusicGenerationSchema.safeParse(rawBody);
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

    const { prompt, model, genre, mood, lyrics, is_instrumental, tempo_bpm, duration_seconds, provider } = parseResult.data;

    // 3. Test mode isolation: explicit honest sandbox response without fabricated audio files or fake URLs
    if (context.environment === "test") {
      recordRequestUsage(context, endpoint, 200, 0, {
        provider: "nexora-sandbox",
        model: model || "music-v1-sandbox",
      });

      return NextResponse.json(
        {
          object: "music.sandbox",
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
              model: model || "nexora-music",
              genre,
              mood,
              lyrics,
              is_instrumental,
              tempo_bpm,
              duration_seconds,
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

    // 4. Resolve canonical plan & validate registry model selection (no silent model substitution)
    const ownerAuth = await resolveServerAuth(req, { requireAuth: false });
    const resolvedPlan =
      ownerAuth.isAuthenticated && ownerAuth.userId === context.userId
        ? ownerAuth.planTier
        : "free";

    let selection: ReturnType<typeof ModelRegistry.resolveCreativeSelection>;
    try {
      selection = ModelRegistry.resolveCreativeSelection("music", model, resolvedPlan);
    } catch (modelErr: any) {
      const status = modelErr?.status || 400;
      const code = modelErr?.code || "UNSUPPORTED_MODEL";
      recordRequestUsage(context, endpoint, status, 0);
      return NextResponse.json(
        {
          error: {
            message: modelErr?.message || "Invalid or restricted music model selection.",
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
    ) as MusicProviderType;

    // 5. Enforce monthly music quota atomically
    try {
      reservationId = await EntitlementEngine.reserveQuota(context.userId, "creative", {
        planTier: resolvedPlan,
        creativeType: "music",
      });
    } catch (quotaErr: any) {
      recordRequestUsage(context, endpoint, 429, 0);
      return NextResponse.json(
        {
          error: {
            message: quotaErr?.message || "Monthly music generation quota exceeded.",
            type: "rate_limit_error",
            code: "quota_exceeded",
          },
        },
        { status: 429, headers: auth.headers }
      );
    }

    // 6. Live execution via MusicCreativeService
    const artifact = await MusicCreativeService.generateMusic({
      prompt,
      genre,
      mood,
      fullExactLyrics: lyrics,
      isInstrumental: is_instrumental,
      tempoBpm: tempo_bpm,
      durationSeconds: duration_seconds,
      provider: effectiveProvider as any,
      userId: context.userId,
      userPlanId: resolvedPlan,
      orgId: ownerAuth.orgId,
      useLiveLLM: true,
    });

    const durationMs = Date.now() - context.startTime;
    const isUnconfigured =
      artifact.status === "unsupported" ||
      (artifact.errorMessage && /not configured|missing.*key|hf_token|suno.*not configured/i.test(artifact.errorMessage));

    // Handle unconfigured or failed states honestly & refund reservation
    if (isUnconfigured || !artifact.mediaUrl) {
      if (reservationId) {
        await EntitlementEngine.releaseReservation(reservationId);
        reservationId = null;
      }
      const code = isUnconfigured ? "NOT_CONFIGURED" : "PROVIDER_ERROR";
      const status = isUnconfigured ? 503 : 502;
      recordRequestUsage(context, endpoint, status, 0, {
        provider: artifact.musicMetadata?.provider || effectiveProvider,
        model: selection.canonicalModelId,
      });

      return NextResponse.json(
        {
          error: {
            message: artifact.errorMessage || "Music generation provider is not configured or unavailable.",
            type: "provider_error",
            code,
            provider: artifact.musicMetadata?.provider || effectiveProvider,
          },
        },
        { status, headers: auth.headers }
      );
    }

    await EntitlementEngine.reconcileReservation(reservationId);
    reservationId = null;

    const actualModel = artifact.musicMetadata?.model || selection.canonicalModelId;

    // 7. Successful generation
    recordRequestUsage(context, endpoint, 200, 1, {
      provider: artifact.musicMetadata?.provider || effectiveProvider,
      model: actualModel,
    });

    return NextResponse.json(
      {
        id: artifact.id,
        object: "music.generation",
        created: Math.floor(Date.now() / 1000),
        model: actualModel,
        provider: artifact.musicMetadata?.provider || effectiveProvider,
        format: artifact.musicMetadata?.format || "audio/wav",
        title: artifact.title,
        subtitle: artifact.subtitle,
        prompt,
        genre: artifact.musicMetadata?.genre || genre,
        mood: artifact.musicMetadata?.mood || mood,
        media_url: artifact.mediaUrl,
        persistent_url: artifact.persistentUrl,
        is_instrumental: artifact.musicMetadata?.isInstrumental ?? is_instrumental,
        musical_metadata: {
          tempo_bpm: artifact.musicMetadata?.tempoBpm || tempo_bpm,
          duration_seconds: artifact.musicMetadata?.durationSeconds || duration_seconds,
          instruments: artifact.musicMetadata?.instruments || [],
          key_signature: artifact.musicMetadata?.keySignature,
        },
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
    const errorMsg = (err as Error).message || "Internal server error during music generation.";
    recordRequestUsage(context, endpoint, 500, 0);
    return NextResponse.json(
      {
        error: {
          message: errorMsg,
          type: "api_error",
          code: "music_generation_failed",
        },
      },
      { status: 500, headers: auth.headers }
    );
  }
}
