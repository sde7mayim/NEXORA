import fs from "fs";
import path from "path";
import { AdminConfigStore, PersistedAdminConfig, ModelAdminOverride } from "./config-store";
import { EXTERNAL_MODELS, ModelRegistry } from "@/lib/ai/model-registry";
import { ExternalModel } from "@/lib/ai/types";
import { ProviderStatusService, AIProviderKey } from "@/lib/ai/provider-status";
import { CircuitBreaker } from "@/lib/ai/circuit-breaker";
import { createAdminClient, getSupabaseConfig } from "@/lib/supabase/admin";
import { PlanConfig, PlanTier } from "@/lib/entitlements/types";

export interface AdminModelDescriptor extends ExternalModel {
  providerConfigured: boolean;
  availableForRouting: boolean;
  healthStatus: "CLOSED" | "OPEN" | "HALF_OPEN";
  consecutiveFailures: number;
  lastModifiedAt?: string;
  lastModifiedBy?: string;
}

type AdminConfigStorageBackend = "supabase" | "local-file" | "test";
type AdminConfigRow = {
  config_type: "model" | "plan";
  config_key: string;
  config: Record<string, unknown>;
  updated_at: string;
  updated_by: string | null;
};

const CONFIG_PATH = path.join(process.cwd(), "data", "admin-config.json");
let diskLoaded = false;
let loadedBackend: AdminConfigStorageBackend | null = null;
let loadPromise: Promise<void> | null = null;

function isTestRuntime(): boolean {
  return process.env.NODE_ENV === "test" || process.env.VITEST === "true";
}

function hasDurableSupabaseConfig(): boolean {
  const config = getSupabaseConfig();
  return !config.isPlaceholderUrl && !config.isPlaceholderKey;
}

function writeLocalConfigFile(): void {
  const dir = path.dirname(CONFIG_PATH);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${CONFIG_PATH}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(AdminConfigStore.exportState(), null, 2), "utf8");
  fs.renameSync(tempPath, CONFIG_PATH);
  diskLoaded = true;
  loadedBackend = "local-file";
}

/** Synchronous local-file hydration retained for local development compatibility. */
export function ensureAdminConfigLoaded(): void {
  if (diskLoaded || isTestRuntime()) return;
  diskLoaded = true;
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const raw = fs.readFileSync(CONFIG_PATH, "utf8");
      const parsed = JSON.parse(raw) as PersistedAdminConfig;
      AdminConfigStore.hydrate(parsed);
      loadedBackend = "local-file";
    }
  } catch (err) {
    diskLoaded = false;
    console.error("[ModelAdminService] Failed to load local admin config.");
    throw err;
  }
}

/**
 * Loads shared configuration during server boot. If Supabase credentials exist,
 * database/schema errors are surfaced rather than silently using stale local state.
 */
export async function loadPersistedAdminConfig(options?: { force?: boolean }): Promise<void> {
  if (isTestRuntime()) {
    loadedBackend = "test";
    return;
  }
  if (loadPromise && !options?.force) return loadPromise;

  loadPromise = (async () => {
    if (hasDurableSupabaseConfig()) {
      const client = createAdminClient();
      const { data, error } = await client
        .from("nexora_admin_config")
        .select("config_type, config_key, config");

      if (error) {
        throw new Error(`Unable to load shared NEXORA admin configuration: ${error.message}`);
      }

      const next: PersistedAdminConfig = { models: {}, plans: {} };
      for (const row of data || []) {
        if (!row || typeof row.config_key !== "string" || !row.config || typeof row.config !== "object") {
          continue;
        }
        if (row.config_type === "model") {
          next.models[row.config_key] = row.config as ModelAdminOverride;
        } else if (row.config_type === "plan") {
          next.plans[row.config_key as PlanTier] = row.config as Partial<PlanConfig>;
        }
      }
      AdminConfigStore.hydrate(next);
      diskLoaded = true;
      loadedBackend = "supabase";
      return;
    }

    ensureAdminConfigLoaded();
    loadedBackend = "local-file";
  })();

  try {
    await loadPromise;
  } catch (error) {
    loadPromise = null;
    throw error;
  }
}

async function persistRows(rows: AdminConfigRow[]): Promise<AdminConfigStorageBackend> {
  if (isTestRuntime()) {
    loadedBackend = "test";
    return "test";
  }

  if (hasDurableSupabaseConfig()) {
    if (rows.length > 0) {
      const { error } = await createAdminClient()
        .from("nexora_admin_config")
        .upsert(rows, { onConflict: "config_type,config_key" });
      if (error) {
        throw new Error(`Unable to persist shared NEXORA admin configuration: ${error.message}`);
      }
    }
    loadedBackend = "supabase";
    return "supabase";
  }

  // Local fallback is intentionally atomic, but is not advertised as multi-instance durable.
  writeLocalConfigFile();
  return "local-file";
}

export async function saveModelOverride(modelId: string): Promise<AdminConfigStorageBackend> {
  const config = AdminConfigStore.getModelOverride(modelId);
  if (!config) throw new Error(`No admin override exists for model '${modelId}'.`);
  return persistRows([{
    config_type: "model",
    config_key: modelId,
    config: config as unknown as Record<string, unknown>,
    updated_at: new Date().toISOString(),
    updated_by: config.updatedBy || null,
  }]);
}

export async function savePlanOverride(planTier: PlanTier): Promise<AdminConfigStorageBackend> {
  const config = AdminConfigStore.getPlanOverride(planTier);
  if (!config) throw new Error(`No admin override exists for plan '${planTier}'.`);
  return persistRows([{
    config_type: "plan",
    config_key: planTier,
    config: config as Record<string, unknown>,
    updated_at: new Date().toISOString(),
    updated_by: null,
  }]);
}

/** Full snapshot writer retained for maintenance and deterministic tests. */
export async function savePersistedAdminConfig(): Promise<AdminConfigStorageBackend> {
  const state = AdminConfigStore.exportState();
  const now = new Date().toISOString();
  const rows: AdminConfigRow[] = [
    ...Object.entries(state.models).map(([config_key, config]) => ({
      config_type: "model" as const,
      config_key,
      config: config as unknown as Record<string, unknown>,
      updated_at: now,
      updated_by: config.updatedBy || null,
    })),
    ...Object.entries(state.plans).map(([config_key, config]) => ({
      config_type: "plan" as const,
      config_key,
      config: config as Record<string, unknown>,
      updated_at: now,
      updated_by: null,
    })),
  ];
  return persistRows(rows);
}

export function getAdminConfigStorageStatus(): {
  backend: AdminConfigStorageBackend;
  durable: boolean;
  ready: boolean;
  warning?: string;
} {
  if (isTestRuntime()) {
    return { backend: "test", durable: false, ready: true };
  }
  if (hasDurableSupabaseConfig()) {
    return {
      backend: "supabase",
      durable: true,
      ready: loadedBackend === "supabase",
      ...(loadedBackend === "supabase" ? {} : {
        warning: "Shared admin configuration has not been loaded from Supabase in this process.",
      }),
    };
  }
  return {
    backend: "local-file",
    durable: false,
    ready: true,
    warning: "Supabase server credentials are not configured. Admin settings are stored on this server instance only and may not survive ephemeral deployments or multi-instance scaling.",
  };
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
