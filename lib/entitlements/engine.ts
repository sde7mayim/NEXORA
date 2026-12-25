import { PLAN_CONFIGS, PlanConfig, PlanTier, QuotaCheckResult } from "./types";
import { createAdminClient, getSupabaseConfig } from "@/lib/supabase/admin";
import { AdminConfigStore } from "@/lib/admin/config-store";

export interface QuotaRecord {
  dailyMessagesUsed: number;
  monthlyMessagesUsed: number;
  monthlyResearchUsed: number;
  reservedMessages: number;
  reservedResearch: number;
}

export interface OperationUsageRecord {
  requestId: string;
  userId: string;
  workspaceId?: string;
  plan: PlanTier;
  capability: string;
  selectedModel: string;
  actualProvider?: string;
  actualModel?: string;
  creditsReserved: number;
  creditsConsumed: number;
  status: "success" | "failed" | "rate_limited" | "unsupported";
  failureCategory?:
    | "quota_exceeded"
    | "rate_limit"
    | "credits_exhausted"
    | "missing_key"
    | "unsupported_model"
    | "invalid_request"
    | "timeout"
    | "file_parsing_failure"
    | "generation_failure";
  timestamp: string;
}

const operationUsageLog: OperationUsageRecord[] = [];

// In-memory ledger for fast local verification, concurrency-safe single-instance enforcement,
// mirrored with Supabase table `quota_reservations` and RPC `reserve_user_quota` when connected.
const activeReservations = new Map<
  string,
  {
    id: string;
    userId: string;
    quotaType: "message" | "research" | "creative";
    subType?: string;
    dayKey: string;
    monthKey: string;
    createdAt: number;
    expiresAt: number;
    status: "reserved" | "reconciled" | "released";
  }
>();

const dailyUsageCounts = new Map<string, number>();
const monthlyUsageCounts = new Map<string, number>();

function getUtcPeriodKeys(userId: string) {
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const month = now.toISOString().slice(0, 7);
  return {
    dayKey: `${userId}:${day}`,
    monthKey: `${userId}:${month}`,
  };
}

export class EntitlementEngine {
  /**
   * Resolves effective plan configuration including admin overrides,
   * while guaranteeing core features (chat history, file uploads, web research) across all plans.
   */
  static getPlanConfig(planTier: PlanTier): PlanConfig {
    const base = PLAN_CONFIGS[planTier] || PLAN_CONFIGS.free;
    const override = AdminConfigStore.getPlanOverride(base.id);
    if (!override) {
      return { ...base };
    }
    return {
      ...base,
      ...override,
      id: base.id,
      chatHistoryEnabled: true,
      fileUploadsEnabled: true,
      webResearchEnabled: true,
    };
  }

  /**
   * Lists all configurable plan tiers with active overrides applied.
   */
  static listPlanConfigs(): Record<PlanTier, PlanConfig> {
    return {
      free: this.getPlanConfig("free"),
      pro: this.getPlanConfig("pro"),
      family: this.getPlanConfig("family"),
      enterprise: this.getPlanConfig("enterprise"),
    };
  }

  /**
   * Updates configurable plan entitlements through administration.
   * Rejects negative limits and preserves core history/upload/research access across all plans.
   */
  static updatePlanConfig(
    planTier: PlanTier,
    patch: Partial<PlanConfig>
  ): PlanConfig {
    const base = this.getPlanConfig(planTier);
    const sanitized: Partial<PlanConfig> = {};

    const nonNegativeIntFields: Array<keyof PlanConfig> = [
      "dailyMessageLimit",
      "monthlyMessageLimit",
      "monthlyResearchLimit",
      "monthlyImageGenerations",
      "monthlyImageEdits",
      "monthlyLyricsGenerations",
      "monthlyMusicGenerations",
      "monthlyVideoGenerations",
      "monthlyAudioMinutes",
      "maxContextTokens",
      "maxFileSizeMB",
      "maxStorageMB",
      "retentionDays",
      "maxWorkflowSteps",
      "maxMembers",
      "priceINR",
      "priceUSD",
    ];

    for (const key of nonNegativeIntFields) {
      if (patch[key] !== undefined) {
        const num = Number(patch[key]);
        if (!Number.isFinite(num) || num < 0) {
          throw new Error(`Invalid negative or non-finite value for plan field '${String(key)}'.`);
        }
        (sanitized as Record<string, unknown>)[key] = Math.floor(num);
      }
    }

    if (typeof patch.displayName === "string" && patch.displayName.trim()) {
      sanitized.displayName = patch.displayName.trim();
    }
    if (typeof patch.agentEnabled === "boolean") {
      sanitized.agentEnabled = patch.agentEnabled;
    }
    if (typeof patch.supportsTeams === "boolean") {
      sanitized.supportsTeams = patch.supportsTeams;
    }
    if (typeof patch.prioritySupport === "boolean") {
      sanitized.prioritySupport = patch.prioritySupport;
    }
    if (typeof patch.purchaseEnabled === "boolean") {
      sanitized.purchaseEnabled = patch.purchaseEnabled;
    }
    if (Array.isArray(patch.allowedModels)) {
      sanitized.allowedModels = patch.allowedModels
        .filter((m): m is string => typeof m === "string" && m.trim().length > 0)
        .map((m) => m.trim());
    }

    // Core capability invariant: all plans retain chat history, file uploads, and web research
    sanitized.chatHistoryEnabled = true;
    sanitized.fileUploadsEnabled = true;
    sanitized.webResearchEnabled = true;

    AdminConfigStore.setPlanOverride(base.id, sanitized);
    return this.getPlanConfig(base.id);
  }

  /**
   * Returns current tracked daily/monthly usage counters for a user across categories.
   */
  static getTrackedUsage(userId: string): {
    dailyMessages: number;
    monthlyMessages: number;
    monthlyResearch: number;
    creativeMonthly: Record<string, number>;
  } {
    const { dayKey, monthKey } = getUtcPeriodKeys(userId);
    const creativeTypes = ["image", "image-edit", "lyrics", "music", "audio", "video"];
    const creativeMonthly: Record<string, number> = {};
    for (const ct of creativeTypes) {
      creativeMonthly[ct] = monthlyUsageCounts.get(`${monthKey}:creative:${ct}`) || 0;
    }

    return {
      dailyMessages: dailyUsageCounts.get(`${dayKey}:message`) || 0,
      monthlyMessages: monthlyUsageCounts.get(`${monthKey}:message`) || 0,
      monthlyResearch: monthlyUsageCounts.get(`${monthKey}:research`) || 0,
      creativeMonthly,
    };
  }

  /**
   * Resets tracked usage counters for testing isolation.
   */
  static resetUsageForTesting(userId?: string): void {
    if (!userId) {
      dailyUsageCounts.clear();
      monthlyUsageCounts.clear();
      activeReservations.clear();
      return;
    }
    const prefix = `${userId}:`;
    dailyUsageCounts.forEach((_, k) => {
      if (k.startsWith(prefix)) dailyUsageCounts.delete(k);
    });
    monthlyUsageCounts.forEach((_, k) => {
      if (k.startsWith(prefix)) monthlyUsageCounts.delete(k);
    });
    activeReservations.forEach((v, k) => {
      if (v.userId === userId) activeReservations.delete(k);
    });
  }
  /**
   * Evaluates if a user has sufficient quota for an AI message.
   */
  static checkMessageQuota(
    planTier: PlanTier,
    currentUsage: { dailyMessages: number; monthlyMessages: number }
  ): QuotaCheckResult {
    const plan = this.getPlanConfig(planTier);
    const dailyRemaining = plan.dailyMessageLimit - currentUsage.dailyMessages;
    const monthlyRemaining = plan.monthlyMessageLimit - currentUsage.monthlyMessages;

    if (dailyRemaining <= 0) {
      return {
        allowed: false,
        reason: `Daily message quota exceeded (${currentUsage.dailyMessages}/${plan.dailyMessageLimit}). Quota resets at 00:00 UTC.`,
        dailyUsed: currentUsage.dailyMessages,
        dailyLimit: plan.dailyMessageLimit,
        monthlyUsed: currentUsage.monthlyMessages,
        monthlyLimit: plan.monthlyMessageLimit,
      };
    }

    if (monthlyRemaining <= 0) {
      return {
        allowed: false,
        reason: `Monthly message quota exceeded (${currentUsage.monthlyMessages}/${plan.monthlyMessageLimit}). Upgrade plan or wait for billing cycle reset.`,
        dailyUsed: currentUsage.dailyMessages,
        dailyLimit: plan.dailyMessageLimit,
        monthlyUsed: currentUsage.monthlyMessages,
        monthlyLimit: plan.monthlyMessageLimit,
      };
    }

    return {
      allowed: true,
      dailyUsed: currentUsage.dailyMessages,
      dailyLimit: plan.dailyMessageLimit,
      monthlyUsed: currentUsage.monthlyMessages,
      monthlyLimit: plan.monthlyMessageLimit,
    };
  }

  /**
   * Evaluates if a user has sufficient quota for a web research search.
   */
  static checkResearchQuota(
    planTier: PlanTier,
    monthlyResearchUsed: number
  ): { allowed: boolean; reason?: string; used: number; limit: number } {
    const plan = this.getPlanConfig(planTier);
    const remaining = plan.monthlyResearchLimit - monthlyResearchUsed;

    if (remaining <= 0) {
      return {
        allowed: false,
        reason: `Monthly web research search quota reached (${monthlyResearchUsed}/${plan.monthlyResearchLimit}).`,
        used: monthlyResearchUsed,
        limit: plan.monthlyResearchLimit,
      };
    }

    return {
      allowed: true,
      used: monthlyResearchUsed,
      limit: plan.monthlyResearchLimit,
    };
  }

  /**
   * Evaluates if a user has sufficient quota for a Creative Studio operation.
   */
  static checkCreativeQuota(
    planTier: PlanTier,
    creativeType: "image" | "image-edit" | "lyrics" | "music" | "audio" | "video",
    monthlyUsed: number
  ): { allowed: boolean; reason?: string; used: number; limit: number } {
    const plan = this.getPlanConfig(planTier);
    let limit = 0;
    let label = "Creative generation";

    switch (creativeType) {
      case "image":
        limit = plan.monthlyImageGenerations;
        label = "Image generation";
        break;
      case "image-edit":
        limit = plan.monthlyImageEdits;
        label = "Image editing";
        break;
      case "lyrics":
        limit = plan.monthlyLyricsGenerations;
        label = "Lyrics generation";
        break;
      case "music":
        limit = plan.monthlyMusicGenerations;
        label = "Music generation";
        break;
      case "audio":
        limit = plan.monthlyAudioMinutes;
        label = "Voice & audio minutes";
        break;
      case "video":
        limit = plan.monthlyVideoGenerations;
        label = "Video generation";
        break;
    }

    const remaining = limit - monthlyUsed;
    if (remaining <= 0) {
      return {
        allowed: false,
        reason: `${label} monthly quota reached (${monthlyUsed}/${limit}). Upgrade to Pro or Enterprise for higher creative limits.`,
        used: monthlyUsed,
        limit,
      };
    }

    return {
      allowed: true,
      used: monthlyUsed,
      limit,
    };
  }

  /**
   * Reserves 1 unit of quota atomically before sending request to provider.
   * Increments synchronous counters before any async I/O to eliminate same-process concurrency races,
   * and invokes Supabase atomic RPC `reserve_user_quota` when service credentials are configured.
   */
  static async reserveQuota(
    userId: string,
    quotaType: "message" | "research" | "creative",
    options?: {
      planTier?: PlanTier;
      creativeType?: "image" | "image-edit" | "lyrics" | "music" | "audio" | "video";
    }
  ): Promise<string> {
    const { dayKey, monthKey } = getUtcPeriodKeys(userId);
    const subType = options?.creativeType;

    // Synchronous atomic pre-check + increment BEFORE any await
    if (options?.planTier) {
      const usage = this.getTrackedUsage(userId);
      if (quotaType === "message") {
        const check = this.checkMessageQuota(options.planTier, {
          dailyMessages: usage.dailyMessages,
          monthlyMessages: usage.monthlyMessages,
        });
        if (!check.allowed) throw new Error(check.reason || "Message quota exceeded.");
      } else if (quotaType === "research") {
        const check = this.checkResearchQuota(options.planTier, usage.monthlyResearch);
        if (!check.allowed) throw new Error(check.reason || "Research quota exceeded.");
      } else if (quotaType === "creative" && subType) {
        const check = this.checkCreativeQuota(
          options.planTier,
          subType,
          usage.creativeMonthly[subType] || 0
        );
        if (!check.allowed) throw new Error(check.reason || "Creative quota exceeded.");
      }
    }

    const dMetricKey = subType ? `${dayKey}:${quotaType}:${subType}` : `${dayKey}:${quotaType}`;
    const mMetricKey = subType ? `${monthKey}:${quotaType}:${subType}` : `${monthKey}:${quotaType}`;
    dailyUsageCounts.set(dMetricKey, (dailyUsageCounts.get(dMetricKey) || 0) + 1);
    monthlyUsageCounts.set(mMetricKey, (monthlyUsageCounts.get(mMetricKey) || 0) + 1);

    const reservationId = `res_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const now = Date.now();
    const ttlMs = 120 * 1000; // 2 minutes timeout for streaming

    activeReservations.set(reservationId, {
      id: reservationId,
      userId,
      quotaType,
      subType,
      dayKey,
      monthKey,
      createdAt: now,
      expiresAt: now + ttlMs,
      status: "reserved",
    });

    const isProduction = process.env.NODE_ENV === "production";
    const cfg = getSupabaseConfig();
    const canUseDb =
      cfg.hasUrl &&
      !cfg.isPlaceholderUrl &&
      cfg.hasServiceKey &&
      cfg.keyFormatValid &&
      !cfg.isPlaceholderKey;

    if (isProduction && !canUseDb) {
      dailyUsageCounts.set(dMetricKey, Math.max(0, (dailyUsageCounts.get(dMetricKey) || 0) - 1));
      monthlyUsageCounts.set(mMetricKey, Math.max(0, (monthlyUsageCounts.get(mMetricKey) || 0) - 1));
      throw new Error("Persistent quota database is required in production environment.");
    }

    if (canUseDb) {
      let rpcAllowed: boolean | null = null;
      let rpcErrorMsg: string | null = null;
      try {
        const supabase = createAdminClient();
        const { data, error } = await supabase.rpc("reserve_user_quota", {
          p_user_id: userId,
          p_quota_type: quotaType,
          p_sub_type: subType || null,
          p_plan_tier: options?.planTier || "free",
          p_reservation_id: reservationId,
        });
        if (error) {
          rpcErrorMsg = error.message;
        } else {
          rpcAllowed = data === true;
        }
      } catch (err: any) {
        rpcErrorMsg = err?.message || "Supabase RPC failed";
      }

      if (rpcAllowed === false) {
        activeReservations.delete(reservationId);
        dailyUsageCounts.set(dMetricKey, Math.max(0, (dailyUsageCounts.get(dMetricKey) || 0) - 1));
        monthlyUsageCounts.set(mMetricKey, Math.max(0, (monthlyUsageCounts.get(mMetricKey) || 0) - 1));
        throw new Error("Persistent quota limit exceeded.");
      }

      if (rpcErrorMsg && isProduction) {
        activeReservations.delete(reservationId);
        dailyUsageCounts.set(dMetricKey, Math.max(0, (dailyUsageCounts.get(dMetricKey) || 0) - 1));
        monthlyUsageCounts.set(mMetricKey, Math.max(0, (monthlyUsageCounts.get(mMetricKey) || 0) - 1));
        throw new Error(`Persistent quota reservation failed in production: ${rpcErrorMsg}`);
      }
    }

    return reservationId;
  }

  /**
   * Reads persisted quota counters from Supabase when configured, surviving application restarts.
   */
  static async getTrackedUsageAsync(userId: string) {
    const local = this.getTrackedUsage(userId);
    const cfg = getSupabaseConfig();
    const canUseDb =
      cfg.hasUrl &&
      !cfg.isPlaceholderUrl &&
      cfg.hasServiceKey &&
      cfg.keyFormatValid &&
      !cfg.isPlaceholderKey;

    if (!canUseDb) {
      return local;
    }

    try {
      const now = new Date();
      const dayPeriod = `day:${now.toISOString().slice(0, 10)}`;
      const monthPeriod = `month:${now.toISOString().slice(0, 7)}`;
      const supabase = createAdminClient();
      const { data, error } = await supabase
        .from("usage_quota_counters")
        .select("period_key, metric_key, used_count")
        .eq("user_id", userId)
        .in("period_key", [dayPeriod, monthPeriod]);

      if (error || !Array.isArray(data)) {
        return local;
      }

      const creativeMonthly = { ...local.creativeMonthly };
      let dailyMessages = local.dailyMessages;
      let monthlyMessages = local.monthlyMessages;
      let monthlyResearch = local.monthlyResearch;

      for (const row of data) {
        if (row.period_key === dayPeriod && row.metric_key === "message") {
          dailyMessages = Math.max(dailyMessages, Number(row.used_count || 0));
        } else if (row.period_key === monthPeriod && row.metric_key === "message") {
          monthlyMessages = Math.max(monthlyMessages, Number(row.used_count || 0));
        } else if (row.period_key === monthPeriod && row.metric_key === "research") {
          monthlyResearch = Math.max(monthlyResearch, Number(row.used_count || 0));
        } else if (row.period_key === monthPeriod && String(row.metric_key || "").startsWith("creative:")) {
          const ct = String(row.metric_key).slice("creative:".length);
          creativeMonthly[ct] = Math.max(creativeMonthly[ct] || 0, Number(row.used_count || 0));
        }
      }

      return { dailyMessages, monthlyMessages, monthlyResearch, creativeMonthly };
    } catch {
      return local;
    }
  }

  /**
   * Reconciles reservation upon successful stream/response completion.
   */
  static async reconcileReservation(reservationId: string): Promise<boolean> {
    const res = activeReservations.get(reservationId);
    if (!res) return false;
    res.status = "reconciled";

    const cfg = getSupabaseConfig();
    if (
      cfg.hasUrl &&
      !cfg.isPlaceholderUrl &&
      cfg.hasServiceKey &&
      cfg.keyFormatValid &&
      !cfg.isPlaceholderKey
    ) {
      try {
        const supabase = createAdminClient();
        await supabase.rpc("reconcile_user_quota", { p_reservation_id: reservationId });
      } catch {
        // Non-fatal in offline/pre-migration environments
      }
    }
    return true;
  }

  /**
   * Releases reservation if the request failed or was aborted by client.
   */
  static async releaseReservation(reservationId: string): Promise<boolean> {
    const res = activeReservations.get(reservationId);
    if (!res || res.status !== "reserved") return false;
    res.status = "released";

    const dMetricKey = res.subType
      ? `${res.dayKey}:${res.quotaType}:${res.subType}`
      : `${res.dayKey}:${res.quotaType}`;
    const mMetricKey = res.subType
      ? `${res.monthKey}:${res.quotaType}:${res.subType}`
      : `${res.monthKey}:${res.quotaType}`;

    dailyUsageCounts.set(dMetricKey, Math.max(0, (dailyUsageCounts.get(dMetricKey) || 0) - 1));
    monthlyUsageCounts.set(mMetricKey, Math.max(0, (monthlyUsageCounts.get(mMetricKey) || 0) - 1));

    const cfg = getSupabaseConfig();
    if (
      cfg.hasUrl &&
      !cfg.isPlaceholderUrl &&
      cfg.hasServiceKey &&
      cfg.keyFormatValid &&
      !cfg.isPlaceholderKey
    ) {
      try {
        const supabase = createAdminClient();
        await supabase.rpc("release_user_quota", { p_reservation_id: reservationId });
      } catch {
        // Non-fatal in offline/pre-migration environments
      }
    }
    return true;
  }

  /**
   * Records a transparent usage audit entry for an operation.
   */
  static recordOperationUsage(record: Omit<OperationUsageRecord, "timestamp">): OperationUsageRecord {
    const entry: OperationUsageRecord = {
      ...record,
      timestamp: new Date().toISOString(),
    };
    operationUsageLog.push(entry);
    // Keep bounded history in memory
    if (operationUsageLog.length > 500) {
      operationUsageLog.shift();
    }
    return entry;
  }

  /**
   * Retrieves operation usage logs for audit or billing inspection.
   */
  static getOperationUsageLogs(userId?: string): OperationUsageRecord[] {
    if (userId) {
      return operationUsageLog.filter((l) => l.userId === userId);
    }
    return [...operationUsageLog];
  }
}
