import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { resolveServerAuth } from "@/lib/auth/server-auth";
import { ModelRegistry } from "@/lib/ai/model-registry";
import {
  ModelAdminService,
  loadPersistedAdminConfig,
  saveModelOverride,
  savePlanOverride,
  getAdminConfigStorageStatus,
  runSerializedAdminMutation,
  isAdminConfigStorageError,
} from "@/lib/admin/model-admin";
import { EntitlementEngine } from "@/lib/entitlements/engine";
import { ProviderStatusService } from "@/lib/ai/provider-status";
import { AuditLogger } from "@/lib/audit/logger";
import { CircuitBreaker } from "@/lib/ai/circuit-breaker";

const UpdateModelSchema = z.object({
  action: z.literal("update_model"),
  modelId: z.string().min(1),
  patch: z.object({
    status: z.enum(["active", "disabled", "deprecated", "unavailable"]).optional(),
    displayName: z.string().min(1).max(120).optional(),
    providerModelId: z.string().min(1).max(160).optional(),
    version: z.string().min(1).max(40).optional(),
    contextWindow: z.number().int().min(256).max(5000000).optional(),
    maxOutputTokens: z.number().int().min(64).max(200000).optional(),
    planEligibility: z.array(z.enum(["free", "pro", "family", "enterprise"])).optional(),
    usageLimits: z
      .object({
        requestsPerMinute: z.number().int().min(1).max(10000).optional(),
        monthlyQuota: z.number().int().min(0).max(10000000).optional(),
      })
      .optional(),
    reliability: z
      .object({
        timeoutMs: z.number().int().min(1000).max(180000),
        maxRetries: z.number().int().min(0).max(5),
        backoffMs: z.number().int().min(100).max(10000).optional(),
      })
      .optional(),
    capabilities: z.record(z.any()).optional(),
  }),
});

const UpdatePlanSchema = z.object({
  action: z.literal("update_plan"),
  planTier: z.enum(["free", "pro", "family", "enterprise"]),
  patch: z.object({
    displayName: z.string().min(1).max(80).optional(),
    dailyMessageLimit: z.number().int().min(1).max(1000000).optional(),
    monthlyMessageLimit: z.number().int().min(1).max(10000000).optional(),
    monthlyResearchLimit: z.number().int().min(1).max(1000000).optional(),
    monthlyImageGenerations: z.number().int().min(0).max(1000000).optional(),
    monthlyImageEdits: z.number().int().min(0).max(1000000).optional(),
    monthlyLyricsGenerations: z.number().int().min(0).max(1000000).optional(),
    monthlyMusicGenerations: z.number().int().min(0).max(1000000).optional(),
    monthlyVideoGenerations: z.number().int().min(0).max(1000000).optional(),
    monthlyAudioMinutes: z.number().int().min(0).max(1000000).optional(),
    maxContextTokens: z.number().int().min(1024).max(4000000).optional(),
    maxFileSizeMB: z.number().int().min(1).max(500).optional(),
    maxStorageMB: z.number().int().min(10).max(1000000).optional(),
    retentionDays: z.number().int().min(1).max(3650).optional(),
    agentEnabled: z.boolean().optional(),
    maxWorkflowSteps: z.number().int().min(1).max(200).optional(),
    supportsTeams: z.boolean().optional(),
    prioritySupport: z.boolean().optional(),
    maxMembers: z.number().int().min(1).max(10000).optional(),
    allowedModels: z.array(z.string().min(1)).optional(),
  }),
});

const AdminPatchSchema = z.discriminatedUnion("action", [
  UpdateModelSchema,
  UpdatePlanSchema,
  z.object({
    action: z.literal("reset_circuit"),
    providerKey: z.string().min(1),
  }),
]);

function storageUnavailable(error: unknown) {
  return NextResponse.json(
    {
      error: "Admin configuration storage is unavailable. No success was reported.",
      code: "ADMIN_CONFIG_STORAGE_UNAVAILABLE",
      detail: error instanceof Error ? error.message : "Unknown storage error",
    },
    { status: 503 }
  );
}

export async function GET(req: NextRequest) {
  const auth = await resolveServerAuth(req, { requireAuth: true, requireAdmin: true });
  if (!auth.isAuthenticated || auth.errorResponse) {
    return auth.errorResponse || NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  try {
    await loadPersistedAdminConfig({ force: true });
    return NextResponse.json({
      models: ModelAdminService.listModelsForAdmin(),
      plans: EntitlementEngine.listPlanConfigs(),
      providerStatuses: ProviderStatusService.getSafeStatusSummary(),
      circuits: CircuitBreaker.getAllStatuses(),
      auditLogs: AuditLogger.search({ orgId: auth.orgId || "system", limit: 50 }),
      configStorage: getAdminConfigStorageStatus(),
    });
  } catch (error) {
    return storageUnavailable(error);
  }
}

export async function PATCH(req: NextRequest) {
  const auth = await resolveServerAuth(req, { requireAuth: true, requireAdmin: true });
  if (!auth.isAuthenticated || auth.errorResponse) {
    return auth.errorResponse || NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  const parsed = AdminPatchSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation failed", details: parsed.error.format() },
      { status: 400 }
    );
  }

  try {
    return await runSerializedAdminMutation(async () => {
      await loadPersistedAdminConfig({ force: true });

      if (parsed.data.action === "update_model") {
        const targetModelId = parsed.data.modelId;
        ModelRegistry.updateModelConfig(
          targetModelId,
          parsed.data.patch,
          auth.email || auth.userId
        );
        const persistenceBackend = await saveModelOverride(targetModelId);
        const updatedModel = ModelAdminService.listModelsForAdmin().find(
          (m) => m.id === targetModelId
        );

        if (!updatedModel) {
          return NextResponse.json({ error: "Unknown model ID." }, { status: 404 });
        }

        AuditLogger.log({
          orgId: auth.orgId || "system",
          actorId: auth.userId,
          actorEmail: auth.email || "admin",
          action: "model.updated",
          targetType: "model",
          targetId: updatedModel.id,
          details: {
            status: updatedModel.status,
            planEligibility: updatedModel.planEligibility,
            timeoutMs: updatedModel.reliability?.timeoutMs,
            maxRetries: updatedModel.reliability?.maxRetries,
            persistenceBackend,
          },
          ipAddress: "server",
        });

        return NextResponse.json({
          success: true,
          model: updatedModel,
          configStorage: getAdminConfigStorageStatus(),
        });
      }

      if (parsed.data.action === "update_plan") {
        const updatedPlan = EntitlementEngine.updatePlanConfig(
          parsed.data.planTier,
          parsed.data.patch
        );
        const persistenceBackend = await savePlanOverride(
          parsed.data.planTier,
          auth.email || auth.userId
        );

        AuditLogger.log({
          orgId: auth.orgId || "system",
          actorId: auth.userId,
          actorEmail: auth.email || "admin",
          action: "plan.updated",
          targetType: "plan",
          targetId: updatedPlan.id,
          details: {
            dailyMessageLimit: updatedPlan.dailyMessageLimit,
            monthlyMessageLimit: updatedPlan.monthlyMessageLimit,
            maxFileSizeMB: updatedPlan.maxFileSizeMB,
            maxContextTokens: updatedPlan.maxContextTokens,
            persistenceBackend,
          },
          ipAddress: "server",
        });

        return NextResponse.json({
          success: true,
          plan: updatedPlan,
          configStorage: getAdminConfigStorageStatus(),
        });
      }

      CircuitBreaker.reset(parsed.data.providerKey);
      AuditLogger.log({
        orgId: auth.orgId || "system",
        actorId: auth.userId,
        actorEmail: auth.email || "admin",
        action: "circuit.reset",
        targetType: "provider",
        targetId: parsed.data.providerKey,
        details: {},
        ipAddress: "server",
      });

      return NextResponse.json({
        success: true,
        circuits: CircuitBreaker.getAllStatuses(),
        configStorage: getAdminConfigStorageStatus(),
      });
    });
  } catch (error) {
    if (isAdminConfigStorageError(error)) {
      return storageUnavailable(error);
    }
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to update configuration." },
      { status: 400 }
    );
  }
}
