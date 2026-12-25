import { NextRequest, NextResponse } from "next/server";
import { ModelRegistry } from "@/lib/ai/model-registry";
import { ModelRouter } from "@/lib/ai/router";
import { ProviderStatusService, AIProviderKey } from "@/lib/ai/provider-status";
import { PlanTier, normalizePlanTier } from "@/lib/entitlements/types";
import { resolveServerAuth } from "@/lib/auth/server-auth";
import { EntitlementEngine } from "@/lib/entitlements/engine";
import { ensureFreshAdminConfig, isAdminConfigStorageError } from "@/lib/admin/model-admin";

export async function GET(req: NextRequest) {
  try {
    await ensureFreshAdminConfig();
  } catch (error) {
    if (isAdminConfigStorageError(error)) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 503 }
      );
    }
    throw error;
  }

  const auth = await resolveServerAuth(req, { requireAuth: false });
  const plan = normalizePlanTier(auth.isAuthenticated ? auth.planTier : "free") as PlanTier;

  const eligible = ModelRegistry.getEligibleModelsForPlan(plan);
  const providerStatuses = ProviderStatusService.getSafeStatusSummary();
  const defaultModelId = ModelRouter.getDefaultModelSelection(plan);
  const planConfig = EntitlementEngine.getPlanConfig(plan);

  const enhancedExternalModels = eligible.externalModels
    .filter((m) => {
      if (planConfig.allowedModels && planConfig.allowedModels.length > 0) {
        return planConfig.allowedModels.includes(m.id);
      }
      return true;
    })
    .map((m) => {
      const isConfigured = ProviderStatusService.isConfigured(m.providerKey as AIProviderKey);
      const status = isConfigured
        ? providerStatuses[m.providerKey as AIProviderKey]?.state || "available"
        : "not_configured";
      return {
        ...m,
        isConfigured,
        status,
        inferenceStatus: isConfigured ? "available" : "not_configured",
      };
    });

  const enhancedNexoraModels = eligible.nexoraModels.map((f) => {
    try {
      const candidateRoutes = ModelRouter.resolveRoutes(f.slug, plan);
      const hasConfiguredProvider = candidateRoutes.some((r) =>
        ProviderStatusService.isConfigured(r.externalModel.providerKey as AIProviderKey)
      );
      return {
        ...f,
        isAvailable: hasConfiguredProvider,
      };
    } catch {
      return {
        ...f,
        isAvailable: false,
      };
    }
  });

  return NextResponse.json({
    plan,
    planConfig,
    defaultModelId,
    providerStatuses,
    nexoraModels: enhancedNexoraModels,
    externalModels: enhancedExternalModels,
  });
}
