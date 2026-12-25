"use client";

import { useState, useEffect, useCallback } from "react";
import {
  ShieldCheck,
  Cpu,
  Layers,
  Activity,
  Lock,
  RotateCcw,
  CheckCircle2,
  AlertTriangle,
  Server,
  Save,
  Power,
  RefreshCw,
} from "lucide-react";
import { ModelReleasePackageManager, ModelReleasePackageManifest } from "@/lib/ai/model-packages";
import { OwnerBootstrapService } from "@/lib/auth/bootstrap";
import { PLAN_CONFIGS, PlanConfig, PlanTier } from "@/lib/entitlements/types";
import type { AdminModelDescriptor } from "@/lib/admin/model-admin";
import type { SafeProviderStatusSummary } from "@/lib/ai/provider-status";

export default function AdminConsolePage() {
  const [activeTab, setActiveTab] = useState<
    "overview" | "models" | "packages" | "plans" | "audit"
  >("overview");
  const [authorized, setAuthorized] = useState<boolean | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [models, setModels] = useState<AdminModelDescriptor[]>([]);
  const [plans, setPlans] = useState<Record<PlanTier, PlanConfig>>(PLAN_CONFIGS);
  const [providerStatuses, setProviderStatuses] = useState<Record<string, SafeProviderStatusSummary>>({});
  const [packages, setPackages] = useState<ModelReleasePackageManifest[]>([]);
  const [serverAuditLogs, setServerAuditLogs] = useState<any[]>([]);
  const [configStorage, setConfigStorage] = useState<{
    backend: string;
    durable: boolean;
    ready: boolean;
    warning?: string;
  } | null>(null);
  const [statusBanner, setStatusBanner] = useState<{ type: "ok" | "err"; message: string } | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);

  const loadAdminState = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/config", { cache: "no-store" });
      if (res.status === 401 || res.status === 403) {
        setAuthorized(false);
        const body = await res.json().catch(() => ({}));
        setAuthError(body?.error || "Administrator privileges are required to modify platform models and plans.");
        return;
      }
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setConfigStorage({ backend: "supabase", durable: true, ready: false, warning: body?.error || `HTTP ${res.status}` });
        setStatusBanner({
          type: "err",
          message: body?.detail ? `${body.error} (${body.detail})` : body?.error || `Failed to load admin configuration (HTTP ${res.status}).`,
        });
        return;
      }
      const data = await res.json();
      setAuthorized(true);
      setAuthError(null);
      if (Array.isArray(data.models)) setModels(data.models);
      if (data.plans) setPlans(data.plans);
      if (data.providerStatuses) setProviderStatuses(data.providerStatuses);
      if (Array.isArray(data.auditLogs)) setServerAuditLogs(data.auditLogs);
      if (data.configStorage) setConfigStorage(data.configStorage);
    } catch (err: any) {
      setAuthError(err?.message || "Could not load server admin configuration.");
    }
  }, []);

  useEffect(() => {
    loadAdminState();
    setPackages(ModelReleasePackageManager.listPackages());
  }, [loadAdminState]);

  const handleToggleModel = async (model: AdminModelDescriptor) => {
    setSavingId(model.id);
    setStatusBanner(null);
    const nextStatus = model.status === "active" ? "disabled" : "active";
    try {
      const res = await fetch("/api/admin/config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_model",
          modelId: model.id,
          patch: { status: nextStatus },
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json?.detail ? `${json.error} (${json.detail})` : json?.error || "Failed to update model status");
      setModels((prev) => prev.map((m) => (m.id === model.id ? json.model : m)));
      if (json.configStorage) setConfigStorage(json.configStorage);
      setStatusBanner({
        type: "ok",
        message: `Model '${model.displayName}' is now ${nextStatus}. Unrelated models unchanged.`,
      });
    } catch (err: any) {
      setStatusBanner({ type: "err", message: err?.message || "Update failed" });
    } finally {
      setSavingId(null);
    }
  };

  const handleSaveModelSettings = async (model: AdminModelDescriptor) => {
    setSavingId(model.id);
    setStatusBanner(null);
    try {
      const res = await fetch("/api/admin/config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_model",
          modelId: model.id,
          patch: {
            planEligibility: model.planEligibility,
            contextWindow: model.contextWindow,
            maxOutputTokens: model.maxOutputTokens,
            usageLimits: model.usageLimits,
            reliability: model.reliability,
          },
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json?.detail ? `${json.error} (${json.detail})` : json?.error || "Failed to save model configuration");
      setModels((prev) => prev.map((m) => (m.id === model.id ? json.model : m)));
      if (json.configStorage) setConfigStorage(json.configStorage);
      setStatusBanner({ type: "ok", message: `Saved independent config for '${model.displayName}'.` });
    } catch (err: any) {
      setStatusBanner({ type: "err", message: err?.message || "Save failed" });
    } finally {
      setSavingId(null);
    }
  };

  const handleSavePlan = async (plan: PlanConfig) => {
    setSavingId(`plan_${plan.id}`);
    setStatusBanner(null);
    try {
      const res = await fetch("/api/admin/config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_plan",
          planTier: plan.id,
          patch: {
            dailyMessageLimit: plan.dailyMessageLimit,
            monthlyMessageLimit: plan.monthlyMessageLimit,
            monthlyResearchLimit: plan.monthlyResearchLimit,
            monthlyImageGenerations: plan.monthlyImageGenerations,
            monthlyImageEdits: plan.monthlyImageEdits,
            monthlyLyricsGenerations: plan.monthlyLyricsGenerations,
            monthlyMusicGenerations: plan.monthlyMusicGenerations,
            monthlyVideoGenerations: plan.monthlyVideoGenerations,
            maxContextTokens: plan.maxContextTokens,
            maxFileSizeMB: plan.maxFileSizeMB,
            agentEnabled: plan.agentEnabled,
            maxWorkflowSteps: plan.maxWorkflowSteps,
            supportsTeams: plan.supportsTeams,
            maxMembers: plan.maxMembers,
          },
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json?.detail ? `${json.error} (${json.detail})` : json?.error || "Failed to update plan configuration");
      setPlans((prev) => ({ ...prev, [plan.id]: json.plan }));
      if (json.configStorage) setConfigStorage(json.configStorage);
      setStatusBanner({ type: "ok", message: `Updated '${plan.displayName}' entitlements server-side.` });
    } catch (err: any) {
      setStatusBanner({ type: "err", message: err?.message || "Plan update failed" });
    } finally {
      setSavingId(null);
    }
  };

  const handleRollback = (familySlug: string, targetVersion: string) => {
    setStatusBanner(null);
    const res = ModelReleasePackageManager.rollback(
      familySlug,
      targetVersion,
      "Admin Console",
      "Admin Console rollback action"
    );
    if (res.success) {
      setStatusBanner({ type: "ok", message: `Rolled back '${familySlug}' to ${targetVersion}.` });
      setPackages(ModelReleasePackageManager.listPackages());
    } else {
      setStatusBanner({ type: "err", message: res.error || "Rollback failed." });
    }
  };

  const configuredProviderList = Object.values(providerStatuses).filter((p) => p.isConfigured);
  const availableModelCount = models.filter((m) => m.availableForRouting).length;

  const combinedAuditLogs = [
    ...serverAuditLogs.map((l) => ({
      id: l.id,
      timestamp: l.timestamp,
      action: l.action,
      details: typeof l.details === "string" ? l.details : JSON.stringify(l.details),
      actor: l.actorEmail || l.actorUserId,
    })),
    ...ModelReleasePackageManager.getAuditLogs().map((l) => ({
      id: l.id,
      timestamp: l.timestamp,
      action: l.action,
      details: l.details,
      actor: l.actor,
    })),
    ...OwnerBootstrapService.getAuditTrail().map((a) => ({
      id: a.id,
      timestamp: a.timestamp,
      action: a.action,
      details: a.details,
      actor: a.targetEmail,
    })),
  ];

  return (
    <div className="flex-1 overflow-y-auto bg-slate-950 p-6 md:p-8 space-y-6">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-6 border-b border-white/5">
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-xl bg-indigo-500/10 border border-indigo-500/20 flex items-center justify-center text-indigo-400">
            <ShieldCheck className="w-5 h-5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-xl font-bold text-white tracking-tight">Nexora Admin Console</h1>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-indigo-500/10 text-indigo-300 border border-indigo-500/20">
                Server-Enforced
              </span>
            </div>
            <p className="text-xs text-zinc-400">
              Independent model management, provider health, configurable plans, and governance audit logs.
            </p>
          </div>
        </div>

        <button
          onClick={loadAdminState}
          className="px-3 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs text-zinc-200 flex items-center gap-1.5 self-start"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          <span>Refresh Live State</span>
        </button>
      </div>

      {authorized === false && (
        <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs flex items-center gap-2.5">
          <Lock className="w-4 h-4 text-amber-400 shrink-0" />
          <span>{authError} Sign in as an organization owner/admin to view and modify server configuration.</span>
        </div>
      )}

      {configStorage && (
        <div
          className={`p-3 rounded-xl text-xs flex items-center justify-between gap-3 border ${
            configStorage.durable && configStorage.ready
              ? "bg-emerald-500/10 border-emerald-500/20 text-emerald-200"
              : configStorage.durable && !configStorage.ready
                ? "bg-rose-500/10 border-rose-500/20 text-rose-200"
                : "bg-amber-500/10 border-amber-500/20 text-amber-200"
          }`}
        >
          <div className="flex items-center gap-2">
            <Server className="w-4 h-4 shrink-0" />
            <span>
              <strong>Config Storage ({configStorage.backend}):</strong>{" "}
              {configStorage.warning || "Shared Supabase persistence is active and synced across instances."}
            </span>
          </div>
        </div>
      )}

      {statusBanner && (
        <div
          className={`p-3 rounded-xl text-xs flex items-center gap-2 border ${
            statusBanner.type === "ok"
              ? "bg-emerald-500/10 border-emerald-500/20 text-emerald-300"
              : "bg-rose-500/10 border-rose-500/20 text-rose-300"
          }`}
        >
          {statusBanner.type === "ok" ? (
            <CheckCircle2 className="w-4 h-4 shrink-0" />
          ) : (
            <AlertTriangle className="w-4 h-4 shrink-0" />
          )}
          <span>{statusBanner.message}</span>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 border-b border-white/5 pb-2 text-xs font-medium">
        {[
          { id: "overview", label: "Overview & Health" },
          { id: "models", label: `Model Registry (${models.length})` },
          { id: "plans", label: "Configurable Plans" },
          { id: "packages", label: "Release Packages" },
          { id: "audit", label: "Security & Audit Logs" },
        ].map((tab) => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id as any)}
            className={`px-3 py-1.5 rounded-lg transition-colors ${
              activeTab === tab.id
                ? "bg-indigo-600 text-white font-semibold shadow-md shadow-indigo-600/20"
                : "text-zinc-400 hover:text-white hover:bg-white/5"
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {activeTab === "overview" && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="p-4 rounded-2xl glass-card border border-white/5 space-y-1.5">
              <div className="flex items-center justify-between text-zinc-400 text-xs">
                <span>Configured Providers</span>
                <Server className="w-4 h-4 text-indigo-400" />
              </div>
              <div className="text-xl font-bold text-white">{configuredProviderList.length}</div>
              <div className="text-[11px] text-zinc-400">
                {configuredProviderList.map((p) => p.displayName).join(", ") || "None configured"}
              </div>
            </div>

            <div className="p-4 rounded-2xl glass-card border border-white/5 space-y-1.5">
              <div className="flex items-center justify-between text-zinc-400 text-xs">
                <span>Routable Models</span>
                <Cpu className="w-4 h-4 text-purple-400" />
              </div>
              <div className="text-xl font-bold text-white">
                {availableModelCount} / {models.length}
              </div>
              <div className="text-[11px] text-zinc-400">Enabled &amp; provider-backed</div>
            </div>

            <div className="p-4 rounded-2xl glass-card border border-white/5 space-y-1.5">
              <div className="flex items-center justify-between text-zinc-400 text-xs">
                <span>Circuit Breakers</span>
                <Activity className="w-4 h-4 text-emerald-400" />
              </div>
              <div className="text-xl font-bold text-white">
                {models.some((m) => m.healthStatus === "OPEN") ? "Degraded" : "Healthy"}
              </div>
              <div className="text-[11px] text-zinc-400">Live runtime telemetry</div>
            </div>

            <div className="p-4 rounded-2xl glass-card border border-white/5 space-y-1.5">
              <div className="flex items-center justify-between text-zinc-400 text-xs">
                <span>Secret Boundary</span>
                <Lock className="w-4 h-4 text-amber-400" />
              </div>
              <div className="text-xl font-bold text-white">Server-Only</div>
              <div className="text-[11px] text-zinc-400">Credentials never sent to UI</div>
            </div>
          </div>

          <div className="p-5 rounded-2xl glass-panel border border-white/5 space-y-4">
            <h3 className="text-sm font-bold text-white">Live Provider Infrastructure Status</h3>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {Object.values(providerStatuses).map((p) => (
                <div key={p.providerKey} className="p-4 rounded-xl bg-slate-900/60 border border-white/5 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-white">{p.displayName}</span>
                    <span
                      className={`text-[10px] px-2 py-0.5 rounded border ${
                        p.isConfigured
                          ? "bg-emerald-500/10 text-emerald-400 border-emerald-500/20"
                          : "bg-zinc-500/10 text-zinc-400 border-zinc-500/20"
                      }`}
                    >
                      {p.isConfigured ? p.state : "not_configured"}
                    </span>
                  </div>
                  <p className="text-[11px] text-zinc-400">{p.statusMessage}</p>
                  <div className="text-[10px] text-zinc-500 font-mono">Secret: [PROTECTED / SERVER-ONLY]</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {activeTab === "models" && (
        <div className="space-y-4">
          <div className="text-xs text-zinc-400">
            Configure each model independently. Disabled or unconfigured models are never advertised as available or silently substituted.
          </div>

          {models.map((m) => (
            <div key={m.id} className="p-4 rounded-2xl glass-card border border-white/10 space-y-3">
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-bold text-white">{m.displayName}</span>
                    <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-white/5 text-zinc-300">
                      {m.id}
                    </span>
                    <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-indigo-500/10 text-indigo-300">
                      v{m.version || "1.0"} • {m.providerModelId}
                    </span>
                    <span
                      className={`text-[10px] px-2 py-0.5 rounded border ${
                        m.providerConfigured
                          ? "bg-emerald-500/10 text-emerald-300 border-emerald-500/20"
                          : "bg-amber-500/10 text-amber-300 border-amber-500/20"
                      }`}
                    >
                      {m.providerConfigured ? "Provider Configured" : "Provider Missing"}
                    </span>
                    <span className="text-[10px] px-2 py-0.5 rounded bg-slate-800 text-zinc-300">
                      Circuit: {m.healthStatus}
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    disabled={savingId === m.id}
                    onClick={() => handleToggleModel(m)}
                    className={`px-3 py-1.5 rounded-xl text-xs font-semibold flex items-center gap-1.5 border transition-colors ${
                      m.status === "active"
                        ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30 hover:bg-emerald-500/25"
                        : "bg-rose-500/15 text-rose-300 border-rose-500/30 hover:bg-rose-500/25"
                    }`}
                  >
                    <Power className="w-3.5 h-3.5" />
                    <span>{m.status === "active" ? "Enabled" : "Disabled"}</span>
                  </button>
                  <button
                    disabled={savingId === m.id}
                    onClick={() => handleSaveModelSettings(m)}
                    className="px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold flex items-center gap-1.5"
                  >
                    <Save className="w-3.5 h-3.5" />
                    <span>Save</span>
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                <label className="space-y-1">
                  <span className="text-[10px] text-zinc-400 uppercase">Timeout (ms)</span>
                  <input
                    type="number"
                    value={m.reliability?.timeoutMs ?? 30000}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      setModels((prev) =>
                        prev.map((x) =>
                          x.id === m.id
                            ? { ...x, reliability: { ...(x.reliability || { maxRetries: 1, timeoutMs: 30000 }), timeoutMs: val } }
                            : x
                        )
                      );
                    }}
                    className="w-full bg-slate-900 border border-white/10 rounded-lg px-2 py-1 text-white"
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-[10px] text-zinc-400 uppercase">Max Retries</span>
                  <input
                    type="number"
                    value={m.reliability?.maxRetries ?? 1}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      setModels((prev) =>
                        prev.map((x) =>
                          x.id === m.id
                            ? { ...x, reliability: { ...(x.reliability || { maxRetries: 1, timeoutMs: 30000 }), maxRetries: val } }
                            : x
                        )
                      );
                    }}
                    className="w-full bg-slate-900 border border-white/10 rounded-lg px-2 py-1 text-white"
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-[10px] text-zinc-400 uppercase">RPM Limit</span>
                  <input
                    type="number"
                    value={m.usageLimits?.requestsPerMinute ?? 60}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      setModels((prev) =>
                        prev.map((x) =>
                          x.id === m.id
                            ? { ...x, usageLimits: { ...(x.usageLimits || {}), requestsPerMinute: val } }
                            : x
                        )
                      );
                    }}
                    className="w-full bg-slate-900 border border-white/10 rounded-lg px-2 py-1 text-white"
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-[10px] text-zinc-400 uppercase">Context Window</span>
                  <input
                    type="number"
                    value={m.contextWindow}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      setModels((prev) => prev.map((x) => (x.id === m.id ? { ...x, contextWindow: val } : x)));
                    }}
                    className="w-full bg-slate-900 border border-white/10 rounded-lg px-2 py-1 text-white"
                  />
                </label>
              </div>

              <div className="flex flex-wrap items-center gap-3 text-[11px] pt-1 border-t border-white/5">
                <span className="text-zinc-400">Plan Eligibility:</span>
                {(["free", "pro", "family", "enterprise"] as PlanTier[]).map((tier) => {
                  const checked = Boolean(m.planEligibility?.includes(tier));
                  return (
                    <label key={tier} className="inline-flex items-center gap-1.5 text-zinc-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => {
                          const current = new Set(m.planEligibility || []);
                          if (e.target.checked) current.add(tier);
                          else current.delete(tier);
                          setModels((prev) =>
                            prev.map((x) => (x.id === m.id ? { ...x, planEligibility: Array.from(current) } : x))
                          );
                        }}
                      />
                      <span className="capitalize">{tier === "free" ? "Basic (Free)" : tier}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      {activeTab === "plans" && (
        <div className="space-y-6">
          <div className="text-xs text-zinc-400">
            Configure Basic, Pro, Family, and Enterprise quotas server-side. Chat history, file uploads, and web research remain guaranteed across all plans.
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {Object.values(plans).map((plan) => (
              <div key={plan.id} className="p-5 rounded-2xl glass-card border border-white/10 space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <span className="text-sm font-bold text-white">{plan.displayName}</span>
                    <span className="ml-2 text-[10px] uppercase font-mono px-2 py-0.5 rounded bg-white/10 text-zinc-300">
                      {plan.id}
                    </span>
                  </div>
                  <button
                    disabled={savingId === `plan_${plan.id}`}
                    onClick={() => handleSavePlan(plan)}
                    className="px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold flex items-center gap-1.5"
                  >
                    <Save className="w-3.5 h-3.5" />
                    <span>Save Plan</span>
                  </button>
                </div>

                <div className="flex flex-wrap gap-2 text-[10px]">
                  <span className="px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-300 border border-emerald-500/20">
                    Chat History: Guaranteed
                  </span>
                  <span className="px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-300 border border-emerald-500/20">
                    File Uploads: Guaranteed
                  </span>
                  <span className="px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-300 border border-emerald-500/20">
                    Web Research: Guaranteed
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-3 text-[11px] pt-1 border-t border-white/5">
                  <label className="inline-flex items-center gap-1.5 text-zinc-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={Boolean(plan.agentEnabled)}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setPlans((prev) => ({
                          ...prev,
                          [plan.id]: { ...prev[plan.id], agentEnabled: checked },
                        }));
                      }}
                    />
                    <span>Agent Workflows Enabled</span>
                  </label>
                  <label className="inline-flex items-center gap-1.5 text-zinc-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={Boolean(plan.supportsTeams)}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setPlans((prev) => ({
                          ...prev,
                          [plan.id]: { ...prev[plan.id], supportsTeams: checked },
                        }));
                      }}
                    />
                    <span>Teams &amp; Organization Support</span>
                  </label>
                </div>

                <div className="grid grid-cols-2 gap-2.5 text-xs pt-2 border-t border-white/5">
                  {(
                    [
                      ["dailyMessageLimit", "Daily Messages"],
                      ["monthlyMessageLimit", "Monthly Messages"],
                      ["monthlyResearchLimit", "Web Research / mo"],
                      ["monthlyImageGenerations", "Images / mo"],
                      ["monthlyImageEdits", "Image Edits / mo"],
                      ["monthlyLyricsGenerations", "Lyrics / mo"],
                      ["monthlyMusicGenerations", "Music / mo"],
                      ["monthlyVideoGenerations", "Videos / mo"],
                      ["maxFileSizeMB", "Max File (MB)"],
                      ["maxContextTokens", "Max Context Tokens"],
                      ["maxWorkflowSteps", "Max Agent Steps"],
                      ["maxMembers", "Max Team Members"],
                    ] as Array<[keyof PlanConfig, string]>
                  ).map(([field, label]) => (
                    <label key={String(field)} className="space-y-1">
                      <span className="text-[10px] text-zinc-400">{label}</span>
                      <input
                        type="number"
                        value={Number(plan[field] ?? 0)}
                        onChange={(e) => {
                          const val = Number(e.target.value);
                          setPlans((prev) => ({
                            ...prev,
                            [plan.id]: { ...prev[plan.id], [field]: val },
                          }));
                        }}
                        className="w-full bg-slate-900 border border-white/10 rounded-lg px-2 py-1 text-white"
                      />
                    </label>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {activeTab === "packages" && (
        <div className="space-y-3">
          <h3 className="text-sm font-bold text-white flex items-center gap-2">
            <Layers className="w-4 h-4 text-indigo-400" />
            <span>Published Model Release Packages</span>
          </h3>
          {packages.map((pkg) => (
            <div key={pkg.packageId} className="p-5 rounded-2xl glass-card border border-white/5 space-y-2">
              <div className="flex items-center justify-between">
                <div className="text-sm font-bold text-white">
                  {pkg.displayName} ({pkg.version})
                </div>
                <button
                  onClick={() => handleRollback(pkg.modelFamily, pkg.version)}
                  className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-zinc-300 border border-white/10 text-xs flex items-center gap-1.5"
                >
                  <RotateCcw className="w-3 h-3 text-amber-400" />
                  <span>Re-activate</span>
                </button>
              </div>
              <p className="text-xs text-zinc-400">{pkg.description}</p>
            </div>
          ))}
        </div>
      )}

      {activeTab === "audit" && (
        <div className="space-y-3">
          <h3 className="text-sm font-bold text-white">Security, Model &amp; Plan Audit Logs</h3>
          {combinedAuditLogs.map((log) => (
            <div key={log.id} className="p-3.5 rounded-xl bg-slate-900/60 border border-white/5 text-xs space-y-1">
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-mono text-indigo-400 uppercase font-semibold">[{log.action}]</span>
                <span className="text-zinc-500 font-mono text-[10px]">
                  {new Date(log.timestamp).toLocaleTimeString()}
                </span>
              </div>
              <div className="text-zinc-300">{log.details}</div>
              <div className="text-[10px] text-zinc-500 font-mono">Actor: {log.actor}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
