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

export type AdminConfigStorageBackend = "supabase" | "local-file" | "test";

type AdminConfigRow = {
  config_type: "model" | "plan";
  config_key: string;
  config: Record<string, unknown>;
  updated_at: string;
  updated_by: string | null;
};

export interface AdminConfigTestOptions {
  enablePersistence?: boolean;
  configPath?: string;
  refreshTtlMs?: number;
}

export class AdminConfigStorageError extends Error {
  readonly code = "ADMIN_CONFIG_STORAGE_UNAVAILABLE";
  readonly status = 503;

  constructor(message: string) {
    super(message);
    this.name = "AdminConfigStorageError";
  }
}

export function isAdminConfigStorageError(error: unknown): error is AdminConfigStorageError {
  return (
    error instanceof AdminConfigStorageError ||
    (error instanceof Error &&
      "code" in error &&
      (error as { code?: unknown }).code === "ADMIN_CONFIG_STORAGE_UNAVAILABLE")
  );
}

const DEFAULT_CONFIG_PATH = path.join(process.cwd(), "data", "admin-config.json");
export const DEFAULT_ADMIN_CONFIG_REFRESH_TTL_MS = 5000;

let diskLoaded = false;
let loadedBackend: AdminConfigStorageBackend | null = null;
let loadPromise: Promise<void> | null = null;
let lastLoadedAt = 0;
let lastLoadError: string | null = null;
let mutationChain: Promise<unknown> = Promise.resolve();
let testOptions: AdminConfigTestOptions = {};

function isTestRuntime(): boolean {
  return process.env.NODE_ENV === "test" || process.env.VITEST === "true";
}

function shouldBypassPersistenceInTest(): boolean {
  return isTestRuntime() && !testOptions.enablePersistence;
}

function getLocalConfigPath(): string {
  return testOptions.configPath || DEFAULT_CONFIG_PATH;
}

export function setAdminConfigTestOptions(options: AdminConfigTestOptions): void {
  testOptions = { ...options };
}

export function resetAdminConfigLoaderForTesting(): void {
  diskLoaded = false;
  loadedBackend = null;
  loadPromise = null;
  lastLoadedAt = 0;
  lastLoadError = null;
  mutationChain = Promise.resolve();
}

export function hasDurableSupabaseConfig(): boolean {
  const config = getSupabaseConfig();
  return Boolean(
    config.hasUrl &&
      config.hasServiceKey &&
      !config.isPlaceholderUrl &&
      !config.isPlaceholderKey
  );
}

function writeLocalConfigFile(): void {
  const targetPath = getLocalConfigPath();
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(AdminConfigStore.exportState(), null, 2), "utf8");
  fs.renameSync(tempPath, targetPath);
  diskLoaded = true;
  loadedBackend = "local-file";
  lastLoadedAt = Date.now();
  lastLoadError = null;
}

function readLocalConfigFile(forceReload = false): void {
  if (diskLoaded && !forceReload) return;
  const targetPath = getLocalConfigPath();
  try {
    if (fs.existsSync(targetPath)) {
      const raw = fs.readFileSync(targetPath, "utf8");
      const parsed = JSON.parse(raw) as PersistedAdminConfig;
      AdminConfigStore.hydrate(parsed);
    } else if (forceReload) {
      AdminConfigStore.hydrate({ models: {}, plans: {} });
    }
    diskLoaded = true;
    loadedBackend = "local-file";
    lastLoadedAt = Date.now();
    lastLoadError = null;
  } catch (err) {
    diskLoaded = false;
    loadedBackend = null;
    lastLoadedAt = 0;
    lastLoadError = err instanceof Error ? err.message : "Failed to read local admin config";
    console.error("[ModelAdminService] Failed to load local admin config.");
    throw err;
  }
}

/** Synchronous local-file hydration retained only when Supabase credentials are absent. */
export function ensureAdminConfigLoaded(): void {
  if (shouldBypassPersistenceInTest()) {
    loadedBackend = "test";
    return;
  }
  if (hasDurableSupabaseConfig()) {
    if (loadedBackend !== "supabase" && !diskLoaded) {
      throw new AdminConfigStorageError(
        lastLoadError || "Shared NEXORA admin configuration has not been loaded from Supabase."
      );
    }
    return;
  }
  readLocalConfigFile(false);
}

/**
 * Loads shared configuration from Supabase (when credentials exist) or the local
 * fallback file (only when Supabase credentials are absent).
 * Never silently falls back to stale local files if Supabase credentials exist.
 */
export async function loadPersistedAdminConfig(options?: {
  force?: boolean;
  maxAgeMs?: number;
}): Promise<void> {
  if (shouldBypassPersistenceInTest()) {
    loadedBackend = "test";
    lastLoadError = null;
    return;
  }

  const force = Boolean(options?.force);
  const ttlMs = options?.maxAgeMs ?? testOptions.refreshTtlMs;
  if (
    !force &&
    loadedBackend !== null &&
    ttlMs !== undefined &&
    Date.now() - lastLoadedAt < ttlMs
  ) {
    return;
  }

  if (loadPromise) {
    if (!force) return loadPromise;
    await loadPromise.catch(() => {});
  }

  const expectedBackend: AdminConfigStorageBackend = hasDurableSupabaseConfig()
    ? "supabase"
    : "local-file";

  loadPromise = (async () => {
    if (expectedBackend === "supabase") {
      try {
        const client = createAdminClient();
        const { data, error } = await client
          .from("nexora_admin_config")
          .select("config_type, config_key, config");

        if (error) {
          throw new AdminConfigStorageError(
            `Unable to load shared NEXORA admin configuration: ${error.message}`
          );
        }

        const next: PersistedAdminConfig = { models: {}, plans: {} };
        for (const row of data || []) {
          if (
            !row ||
            typeof row.config_key !== "string" ||
            !row.config ||
            typeof row.config !== "object"
          ) {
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
        lastLoadedAt = Date.now();
        lastLoadError = null;
        return;
      } catch (error) {
        diskLoaded = false;
        loadedBackend = null;
        lastLoadedAt = 0;
        lastLoadError =
          error instanceof Error
            ? error.message
            : "Unable to load shared NEXORA admin configuration.";
        if (isAdminConfigStorageError(error)) {
          throw error;
        }
        throw new AdminConfigStorageError(lastLoadError);
      }
    }

    readLocalConfigFile(force || ttlMs !== undefined);
  })();

  try {
    await loadPromise;
  } finally {
    loadPromise = null;
  }
}

/**
 * Ensures this server instance has a recent view of shared admin configuration
 * (bounded 5-second convergence window across running server instances).
 */
export async function ensureFreshAdminConfig(
  maxAgeMs = testOptions.refreshTtlMs ?? DEFAULT_ADMIN_CONFIG_REFRESH_TTL_MS
): Promise<void> {
  return loadPersistedAdminConfig({ maxAgeMs });
}

/**
 * Serializes read-modify-write admin configuration mutations within an instance so
 * concurrent updates to different or identical keys cannot overwrite in-memory state.
 */
export async function runSerializedAdminMutation<T>(fn: () => Promise<T>): Promise<T> {
  const previous = mutationChain;
  let releaseLock!: () => void;
  mutationChain = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    releaseLock();
  }
}

async function persistRows(rows: AdminConfigRow[]): Promise<AdminConfigStorageBackend> {
  if (shouldBypassPersistenceInTest()) {
    loadedBackend = "test";
    return "test";
  }

  if (hasDurableSupabaseConfig()) {
    try {
      if (rows.length > 0) {
        const { error } = await createAdminClient()
          .from("nexora_admin_config")
          .upsert(rows, { onConflict: "config_type,config_key" });
        if (error) {
          throw new AdminConfigStorageError(
            `Unable to persist shared NEXORA admin configuration: ${error.message}`
          );
        }
      }
      loadedBackend = "supabase";
      lastLoadedAt = Date.now();
      lastLoadError = null;
      return "supabase";
    } catch (error) {
      lastLoadError =
        error instanceof Error
          ? error.message
          : "Unable to persist shared NEXORA admin configuration.";
      if (isAdminConfigStorageError(error)) {
        throw error;
      }
      throw new AdminConfigStorageError(lastLoadError);
    }
  }

  // Local fallback is intentionally atomic, but is not shared across instances.
  writeLocalConfigFile();
  return "local-file";
}

export async function saveModelOverride(modelId: string): Promise<AdminConfigStorageBackend> {
  const config = AdminConfigStore.getModelOverride(modelId);
  if (!config) throw new Error(`No admin override exists for model '${modelId}'.`);
  return persistRows([
    {
      config_type: "model",
      config_key: modelId,
      config: config as unknown as Record<string, unknown>,
      updated_at: new Date().toISOString(),
      updated_by: config.updatedBy || null,
    },
  ]);
}

export async function savePlanOverride(
  planTier: PlanTier,
  actor?: string
): Promise<AdminConfigStorageBackend> {
  const config = AdminConfigStore.getPlanOverride(planTier);
  if (!config) throw new Error(`No admin override exists for plan '${planTier}'.`);
  return persistRows([
    {
      config_type: "plan",
      config_key: planTier,
      config: config as Record<string, unknown>,
      updated_at: new Date().toISOString(),
      updated_by: actor || null,
    },
  ]);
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
  refreshTtlMs: number;
  lastLoadedAt: string | null;
  warning?: string;
} {
  const refreshTtlMs = testOptions.refreshTtlMs ?? DEFAULT_ADMIN_CONFIG_REFRESH_TTL_MS;
  const lastLoadedIso = lastLoadedAt > 0 ? new Date(lastLoadedAt).toISOString() : null;

  if (shouldBypassPersistenceInTest()) {
    return {
      backend: "test",
      durable: false,
      ready: true,
      refreshTtlMs,
      lastLoadedAt: lastLoadedIso,
    };
  }
  if (hasDurableSupabaseConfig()) {
    const isReady = loadedBackend === "supabase" && !lastLoadError;
    return {
      backend: "supabase",
      durable: true,
      ready: isReady,
      refreshTtlMs,
      lastLoadedAt: lastLoadedIso,
      ...(isReady
        ? {}
        : {
            warning:
              lastLoadError ||
              "Shared admin configuration is not currently available from Supabase.",
          }),
    };
  }
  return {
    backend: "local-file",
    durable: false,
    ready: true,
    refreshTtlMs,
    lastLoadedAt: lastLoadedIso,
    warning:
      "Supabase server credentials are not configured. Admin settings are stored on this server instance only and may not survive ephemeral deployments or multi-instance scaling.",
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
