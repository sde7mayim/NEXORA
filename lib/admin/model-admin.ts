import fs from "fs";
import path from "path";
import { AdminConfigStore, PersistedAdminConfig } from "./config-store";
import { EXTERNAL_MODELS, ModelRegistry } from "@/lib/ai/model-registry";
import { ExternalModel } from "@/lib/ai/types";
import { ProviderStatusService, AIProviderKey } from "@/lib/ai/provider-status";
import { CircuitBreaker } from "@/lib/ai/circuit-breaker";

export interface AdminModelDescriptor extends ExternalModel {
  providerConfigured: boolean;
  availableForRouting: boolean;
  healthStatus: "CLOSED" | "OPEN" | "HALF_OPEN";
  consecutiveFailures: number;
  lastModifiedAt?: string;
  lastModifiedBy?: string;
}

const CONFIG_PATH = path.join(process.cwd(), "data", "admin-config.json");
let diskLoaded = false;

function isTestRuntime(): boolean {
  return process.env.NODE_ENV === "test" || process.env.VITEST === "true";
}

export function ensureAdminConfigLoaded(): void {
  if (diskLoaded || isTestRuntime()) return;
  diskLoaded = true;
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const raw = fs.readFileSync(CONFIG_PATH, "utf8");
      const parsed = JSON.parse(raw) as PersistedAdminConfig;
      AdminConfigStore.hydrate(parsed);
    }
  } catch (err) {
    console.warn("[ModelAdminService] Failed to load persisted admin config:", err);
  }
}

export function savePersistedAdminConfig(): void {
  if (isTestRuntime()) return;
  try {
    const dir = path.dirname(CONFIG_PATH);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(AdminConfigStore.exportState(), null, 2), "utf8");
  } catch (err) {
    console.warn("[ModelAdminService] Failed to persist admin config:", err);
  }
}

export class ModelAdminService {
  static listModelsForAdmin(): AdminModelDescriptor[] {
    ensureAdminConfigLoaded();
    return EXTERNAL_MODELS.map((base) => {
      const merged = ModelRegistry.getEffectiveModel(base.id, { includeDisabled: true }) || base;
      const override = AdminConfigStore.getModelOverride(base.id);
      const providerConfigured = ProviderStatusService.isConfigured(
        merged.providerKey as AIProviderKey
      );
      const circuit = CircuitBreaker.getStatus(merged.providerKey);
      return {
        ...merged,
        providerConfigured,
        availableForRouting:
          merged.status === "active" && providerConfigured && circuit.state !== "OPEN",
        healthStatus: circuit.state,
        consecutiveFailures: circuit.consecutiveFailures,
        lastModifiedAt: override?.updatedAt || merged.verifiedAt,
        lastModifiedBy: override?.updatedBy || "system",
      };
    });
  }
}
