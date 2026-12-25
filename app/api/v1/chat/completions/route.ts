import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, recordRequestUsage } from "@/lib/api-keys/auth-middleware";
import { resolveServerAuth } from "@/lib/auth/server-auth";
import { EntitlementEngine } from "@/lib/entitlements/engine";
import { ModelRouter } from "@/lib/ai/router";
import { TelemetryLogger } from "@/lib/telemetry/logger";
import { ensureFreshAdminConfig, isAdminConfigStorageError } from "@/lib/admin/model-admin";

export async function POST(req: NextRequest) {
  // 1. Authenticate API Key with chat:write scope
  const auth = await authenticateApiRequest(req, { requiredScope: "chat:write" });
  if (!auth.success) {
    return auth.response;
  }

  const { context } = auth;
  const endpoint = "/api/v1/chat/completions";
  const correlationId = context.correlationId;
  const startTime = context.startTime;

  try {
    await ensureFreshAdminConfig();

    let body: any;
    try {
      body = await req.json();
    } catch {
      recordRequestUsage(context, endpoint, 400, 0);
      return NextResponse.json(
        { error: { message: "Invalid JSON request body.", type: "invalid_request_error" } },
        { status: 400, headers: auth.headers }
      );
    }

    const { model = "nexora-core", messages, temperature, max_tokens } = body;

    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      recordRequestUsage(context, endpoint, 400, 0);
      return NextResponse.json(
        { error: { message: "messages array is required.", type: "invalid_request_error" } },
        { status: 400, headers: auth.headers }
      );
    }

    // 2. Resolve canonical owner plan tier (never blindly trust or hardcode enterprise)
    const ownerAuth = await resolveServerAuth(req, { requireAuth: false });
    const resolvedPlan =
      ownerAuth.isAuthenticated && ownerAuth.userId === context.userId
        ? ownerAuth.planTier
        : "free";

    const planConfig = EntitlementEngine.getPlanConfig(resolvedPlan);
    const maxContextChars = Math.max(4000, (planConfig.maxContextTokens || 32000) * 4);
    const totalChars = messages.reduce(
      (sum: number, m: { content?: unknown }) =>
        sum + (typeof m?.content === "string" ? m.content.length : 0),
      0
    );
    if (totalChars > maxContextChars) {
      recordRequestUsage(context, endpoint, 400, 0);
      return NextResponse.json(
        {
          error: {
            message: `Prompt exceeds your '${planConfig.displayName}' context limit (${planConfig.maxContextTokens} tokens).`,
            type: "invalid_request_error",
            code: "context_length_exceeded",
          },
        },
        { status: 400, headers: auth.headers }
      );
    }

    // 2.1 Enforce user message quota atomically on API key endpoints as well (no quota bypass via API keys)
    let reservationId: string;
    try {
      reservationId = await EntitlementEngine.reserveQuota(context.userId, "message", {
        planTier: resolvedPlan,
      });
    } catch (quotaErr) {
      recordRequestUsage(context, endpoint, 429, 0);
      return NextResponse.json(
        {
          error: {
            message: (quotaErr as Error).message || "Message quota exceeded.",
            type: "rate_limit_error",
            code: "quota_exceeded",
          },
        },
        { status: 429, headers: auth.headers }
      );
    }

    // 3. Generate response via Nexora's ModelRouter
    let result;
    try {
      result = await ModelRouter.generateWithFallback({
        modelSelectionId: model,
        messages,
        userId: context.userId,
        userPlanId: resolvedPlan,
        temperature,
        maxTokens: max_tokens,
      });
      await EntitlementEngine.reconcileReservation(reservationId);
    } catch (genErr) {
      await EntitlementEngine.releaseReservation(reservationId);
      throw genErr;
    }

    const duration = Date.now() - startTime;
    const totalTokens = (result.promptTokens || 0) + (result.completionTokens || 0);

    // 3. Record API Key Usage
    recordRequestUsage(context, endpoint, 200, totalTokens, {
      provider: result.providerKey,
      model: result.modelUsed,
    });

    // 4. Record Structured Telemetry
    const estimatedCost = (result.promptTokens * 0.15 + result.completionTokens * 0.6) / 1000000;
    TelemetryLogger.recordEvent({
      correlationId,
      actorHash: TelemetryLogger.hashActor(context.userId),
      modelSelected: model,
      providerKey: result.providerKey,
      actualModelId: result.modelUsed,
      latencyMs: duration,
      tokensIn: result.promptTokens,
      tokensOut: result.completionTokens,
      estimatedCostUSD: estimatedCost,
      fallbackTriggered: false,
      circuitBreakerState: "CLOSED",
      status: "success",
      timestamp: new Date().toISOString(),
    });

    // 5. OpenAI-compatible completion response
    const responsePayload = {
      id: `chatcmpl-${correlationId}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: `${model}@${result.modelUsed}`,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: result.content,
          },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: result.promptTokens,
        completion_tokens: result.completionTokens,
        total_tokens: totalTokens,
      },
      nexora_routing: {
        provider_used: result.providerKey,
        fallback_triggered: false,
        correlation_id: correlationId,
        latency_ms: duration,
      },
    };

    return NextResponse.json(responsePayload, {
      headers: {
        ...auth.headers,
        "x-correlation-id": correlationId,
        "x-nexora-provider": result.providerKey,
        "x-nexora-model": result.modelUsed,
      },
    });
  } catch (err) {
    if (isAdminConfigStorageError(err)) {
      recordRequestUsage(context, endpoint, 503, 0);
      return NextResponse.json(
        {
          error: {
            message: err.message,
            type: "server_error",
            code: err.code,
            correlation_id: correlationId,
          },
        },
        { status: 503, headers: { ...auth.headers, "x-correlation-id": correlationId } }
      );
    }

    const message = err instanceof Error ? err.message : "Completion request failed.";
    let status = 500;
    let errorType = "server_error";
    let errorCode: string | undefined;

    if (message.includes("[MODEL_DISABLED]")) {
      status = 403;
      errorType = "permission_error";
      errorCode = "MODEL_DISABLED";
    } else if (
      message.includes("[PLAN_POLICY_RESTRICTION]") ||
      message.includes("[WORKSPACE_POLICY_RESTRICTION]") ||
      message.includes("[SPEND_LIMIT_EXCEEDED]") ||
      message.includes("requires a Pro") ||
      message.includes("not available on your")
    ) {
      status = 403;
      errorType = "permission_error";
      errorCode = "PLAN_RESTRICTED";
    } else if (message.includes("[PROVIDER_NOT_CONFIGURED]")) {
      status = 503;
      errorType = "provider_error";
      errorCode = "NOT_CONFIGURED";
    } else if (message.includes("Unrecognized model selection")) {
      status = 400;
      errorType = "invalid_request_error";
      errorCode = "UNSUPPORTED_MODEL";
    }

    recordRequestUsage(context, endpoint, status, 0);
    return NextResponse.json(
      {
        error: {
          message,
          type: errorType,
          ...(errorCode ? { code: errorCode } : {}),
          correlation_id: correlationId,
        },
      },
      { status, headers: { ...auth.headers, "x-correlation-id": correlationId } }
    );
  }
}
