import type { PlanConfig, PlanTier } from "@/lib/entitlements/types";
import type { ModelCapabilities } from "@/lib/ai/types";

export interface ModelAdminOverride {
  status?: "active" | "disabled" | "deprecated" | "unavailable";
  displayName?: string;
  providerModelId?: string;
  version?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  planEligibility?: PlanTier[];
  capabilities?: Partial<ModelCapabilities>;
  usageLimits?: {
    requestsPerMinute?: number;
    monthlyQuota?: number;
  };
  reliability?: {
    timeoutMs: number;
    maxRetries: number;
    backoffMs?: number;
  };
  updatedAt: string;
  updatedBy?: string;
}

export interface PersistedAdminConfig {
  models: Record<string, ModelAdminOverride>;
  plans: Partial<Record<PlanTier, Partial<PlanConfig>>>;
}

let state: PersistedAdminConfig = { models: {}, plans: {} };

export class AdminConfigStore {
  static hydrate(next: PersistedAdminConfig): void {
    state = {
      models: { ...(next?.models || {}) },
      plans: { ...(next?.plans || {}) },
    };
  }

  static exportState(): PersistedAdminConfig {
    return {
      models: { ...state.models },
      plans: { ...state.plans },
    };
  }

  static getModelOverride(modelId: string): ModelAdminOverride | undefined {
    return state.models[modelId];
  }

  static getAllModelOverrides(): Record<string, ModelAdminOverride> {
    return { ...state.models };
  }

  static setModelOverride(
    modelId: string,
    override: Partial<ModelAdminOverride>,
    actor?: string
  ): ModelAdminOverride {
    const prev = state.models[modelId] || {};
    const next: ModelAdminOverride = {
      ...prev,
      ...override,
      capabilities: override.capabilities
        ? { ...(prev.capabilities || {}), ...override.capabilities }
        : prev.capabilities,
      usageLimits: override.usageLimits
        ? { ...(prev.usageLimits || {}), ...override.usageLimits }
        : prev.usageLimits,
      reliability: override.reliability
        ? { ...(prev.reliability || { timeoutMs: 30000, maxRetries: 1 }), ...override.reliability }
        : prev.reliability,
      updatedAt: new Date().toISOString(),
      updatedBy: actor || prev.updatedBy,
    };
    state.models[modelId] = next;
    return next;
  }

  static getPlanOverride(planTier: PlanTier): Partial<PlanConfig> | undefined {
    return state.plans[planTier];
  }

  static setPlanOverride(planTier: PlanTier, patch: Partial<PlanConfig>): Partial<PlanConfig> {
    const prev = state.plans[planTier] || {};
    const next: Partial<PlanConfig> = {
      ...prev,
      ...patch,
      id: planTier,
      // Mandatory core feature invariant across Basic, Pro, and Enterprise
      chatHistoryEnabled: true,
      fileUploadsEnabled: true,
      webResearchEnabled: true,
    };
    state.plans[planTier] = next;
    return next;
  }

  static resetForTesting(): void {
    state = { models: {}, plans: {} };
  }
}
