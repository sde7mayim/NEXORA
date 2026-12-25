import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { NextRequest } from "next/server";
import { GET as adminConfigGet, PATCH as adminConfigPatch } from "@/app/api/admin/config/route";
import { GET as modelsPublicGet } from "@/app/api/models/route";
import { GET as v1ModelsGet } from "@/app/api/v1/models/route";
import { POST as v1ChatPost } from "@/app/api/v1/chat/completions/route";
import { POST as v1ImagesPost } from "@/app/api/v1/images/generations/route";
import { POST as chatPost } from "@/app/api/chat/route";
import { POST as creativePost } from "@/app/api/creative/generate/route";
import { POST as workflowsPost } from "@/app/api/workflows/route";
import { register as registerInstrumentation } from "@/instrumentation";
import { AdminConfigStore } from "@/lib/admin/config-store";
import {
  ensureFreshAdminConfig,
  getAdminConfigStorageStatus,
  loadPersistedAdminConfig,
  resetAdminConfigLoaderForTesting,
  setAdminConfigTestOptions,
} from "@/lib/admin/model-admin";
import { EntitlementEngine } from "@/lib/entitlements/engine";
import { normalizePlanTier, parsePlanTier } from "@/lib/entitlements/types";
import { UniversalFileParser } from "@/lib/files/universal-parser";
import { ApiKeyService } from "@/lib/developer/api-keys";
import { createClient } from "@supabase/supabase-js";

vi.mock("@supabase/supabase-js", async () => {
  const actual = await vi.importActual<typeof import("@supabase/supabase-js")>(
    "@supabase/supabase-js"
  );
  return {
    ...actual,
    createClient: vi.fn(),
  };
});

interface MockConfigRow {
  config_type: "model" | "plan";
  config_key: string;
  config: Record<string, unknown>;
  updated_at: string;
  updated_by: string | null;
}

function createInMemorySupabaseAdminMock(initialRows: MockConfigRow[] = []) {
  const table = new Map<string, MockConfigRow>();
  for (const row of initialRows) {
    table.set(`${row.config_type}:${row.config_key}`, row);
  }
  let forcedSelectError: string | null = null;
  let forcedUpsertError: string | null = null;

  const genericBuilder = {
    select: () => genericBuilder,
    insert: () => genericBuilder,
    update: () => genericBuilder,
    upsert: () => genericBuilder,
    delete: () => genericBuilder,
    eq: () => genericBuilder,
    in: () => genericBuilder,
    order: () => genericBuilder,
    limit: () => genericBuilder,
    single: async () => ({ data: null, error: null }),
    maybeSingle: async () => ({ data: null, error: null }),
    then: (resolve: (val: { data: unknown[]; error: null }) => void) =>
      resolve({ data: [], error: null }),
  };

  const client = {
    rpc: async (fnName: string) => ({
      data: fnName === "reserve_user_quota" ? true : null,
      error: null,
    }),
    from: (tableName: string) => {
      if (tableName === "subscriptions") {
        let userIdFilter: string | null = null;
        const subBuilder = {
          select: () => subBuilder,
          eq: (_col: string, val: string) => {
            userIdFilter = val;
            return subBuilder;
          },
          in: () => subBuilder,
          order: () => subBuilder,
          limit: () => subBuilder,
          maybeSingle: async () => ({
            data:
              userIdFilter === "usr_v1_chat_user"
                ? { plan_id: "pro", status: "active" }
                : null,
            error: null,
          }),
        };
        return subBuilder;
      }
      if (tableName !== "nexora_admin_config") {
        return genericBuilder;
      }
      return {
        select: async () => {
          if (forcedSelectError) {
            return { data: null, error: { message: forcedSelectError } };
          }
          return { data: Array.from(table.values()), error: null };
        },
        upsert: async (rows: MockConfigRow[]) => {
          if (forcedUpsertError) {
            return { data: null, error: { message: forcedUpsertError } };
          }
          for (const row of rows) {
            table.set(`${row.config_type}:${row.config_key}`, {
              ...row,
              updated_at: new Date().toISOString(),
            });
          }
          return { data: rows, error: null };
        },
      };
    },
  };

  return {
    table,
    client,
    setSelectError(msg: string | null) {
      forcedSelectError = msg;
    },
    setUpsertError(msg: string | null) {
      forcedUpsertError = msg;
    },
  };
}

describe("NEXORA PR #1 — Durable Admin Config, Plan Consistency & Enforcement Verification", () => {
  const ORIGINAL_ENV = { ...process.env };
  const createdUsers = new Set<string>();
  let tempDir: string;
  let tempConfigPath: string;

  beforeEach(() => {
    vi.restoreAllMocks();
    AdminConfigStore.resetForTesting();
    resetAdminConfigLoaderForTesting();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexora-pr1-admin-"));
    tempConfigPath = path.join(tempDir, "admin-config.json");
    setAdminConfigTestOptions({
      enablePersistence: true,
      configPath: tempConfigPath,
      refreshTtlMs: 5000,
    });

    process.env = { ...ORIGINAL_ENV, NODE_ENV: "test", VITEST: "true" };
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.SUPABASE_SECRET_KEY;
    delete process.env.HF_TOKEN;
    delete process.env.HUGGINGFACE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.REPLICATE_API_TOKEN;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    AdminConfigStore.resetForTesting();
    resetAdminConfigLoaderForTesting();
    setAdminConfigTestOptions({ enablePersistence: false });
    process.env = { ...ORIGINAL_ENV };

    for (const userId of Array.from(createdUsers)) {
      EntitlementEngine.resetUsageForTesting(userId);
    }
    createdUsers.clear();

    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("Test A/C/H: persists model changes in Supabase and refreshes across instances within TTL without affecting unrelated models", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://mock-staging.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_mock_service_key_1234567890";
    process.env.OPENAI_API_KEY = "sk-test-valid-mock-key-0001";
    process.env.GEMINI_API_KEY = "AIzaSyTestValidMockKey0001";
    process.env.HF_TOKEN = "hf_test_valid_mock_token_0001";

    const mockDb = createInMemorySupabaseAdminMock();
    vi.mocked(createClient).mockReturnValue(mockDb.client as never);

    // Instance 1 disables openai:gpt-4o-mini via admin PATCH
    const patchRes = await adminConfigPatch(
      new NextRequest("http://localhost:3000/api/admin/config", {
        method: "PATCH",
        headers: {
          "x-test-user-id": "usr_admin_inst1",
          "x-test-role": "admin",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          action: "update_model",
          modelId: "openai:gpt-4o-mini",
          patch: {
            status: "disabled",
            usageLimits: { monthlyQuota: 42 },
          },
        }),
      })
    );
    expect(patchRes.status).toBe(200);
    const patchJson = await patchRes.json();
    expect(patchJson.configStorage.backend).toBe("supabase");
    expect(patchJson.configStorage.durable).toBe(true);
    expect(mockDb.table.has("model:openai:gpt-4o-mini")).toBe(true);

    // Simulate another server instance (wipe memory & loader cache), then trigger TTL refresh
    AdminConfigStore.resetForTesting();
    resetAdminConfigLoaderForTesting();
    setAdminConfigTestOptions({
      enablePersistence: true,
      configPath: tempConfigPath,
      refreshTtlMs: 0,
    });

    await ensureFreshAdminConfig(0);

    // Verify /api/models on Instance 2 excludes disabled model while keeping unrelated model active
    const pubRes = await modelsPublicGet(
      new NextRequest("http://localhost:3000/api/models", {
        headers: { "x-test-user-id": "usr_pro_reader", "x-test-plan": "pro" },
      })
    );
    expect(pubRes.status).toBe(200);
    const pubJson = await pubRes.json();
    expect(pubJson.externalModels.some((m: any) => m.id === "openai:gpt-4o-mini")).toBe(false);
    expect(pubJson.externalModels.some((m: any) => m.id === "gemini:gemini-1.5-flash")).toBe(true);

    // Verify /api/v1/chat/completions rejects the disabled model with 403 MODEL_DISABLED
    const { rawSecret } = ApiKeyService.createApiKey({
      name: "PR1 Chat Verification",
      userId: "usr_v1_chat_user",
      scopes: ["chat:write", "models:read", "images:generate"],
    });
    createdUsers.add("usr_v1_chat_user");

    const disabledChatRes = await v1ChatPost(
      new NextRequest("http://localhost:3000/api/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rawSecret}`,
          "x-test-user-id": "usr_v1_chat_user",
          "x-test-plan": "pro",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "openai:gpt-4o-mini",
          messages: [{ role: "user", content: "Hello" }],
        }),
      })
    );
    expect(disabledChatRes.status).toBe(403);
    const disabledChatJson = await disabledChatRes.json();
    expect(disabledChatJson.error.code).toBe("MODEL_DISABLED");

    // Verify /api/chat also returns 403 for disabled model
    createdUsers.add("usr_web_chat_disabled");
    const webChatRes = await chatPost(
      new NextRequest("http://localhost:3000/api/chat", {
        method: "POST",
        headers: {
          "x-test-user-id": "usr_web_chat_disabled",
          "x-test-plan": "pro",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          modelSelectionId: "openai:gpt-4o-mini",
          messages: [{ role: "user", content: "Hello" }],
        }),
      })
    );
    expect(webChatRes.status).toBe(403);

    // Disable FLUX.1-schnell independently & confirm /api/v1/models + /api/v1/images/generations + /api/creative/generate reject it cleanly
    const disableFluxRes = await adminConfigPatch(
      new NextRequest("http://localhost:3000/api/admin/config", {
        method: "PATCH",
        headers: {
          "x-test-user-id": "usr_admin_inst1",
          "x-test-role": "owner",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          action: "update_model",
          modelId: "huggingface:flux-schnell",
          patch: { status: "disabled" },
        }),
      })
    );
    expect(disableFluxRes.status).toBe(200);

    const v1ModelsRes = await v1ModelsGet(
      new NextRequest("http://localhost:3000/api/v1/models", {
        headers: { Authorization: `Bearer ${rawSecret}` },
      })
    );
    const v1ModelsJson = await v1ModelsRes.json();
    const fluxEntry = v1ModelsJson.data.find((m: any) => m.id === "nexora-image-flux");
    expect(fluxEntry?.inference_status).toBe("not_configured");

    const imgDisabledRes = await v1ImagesPost(
      new NextRequest("http://localhost:3000/api/v1/images/generations", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rawSecret}`,
          "x-test-user-id": "usr_v1_chat_user",
          "x-test-plan": "pro",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "huggingface:flux-schnell",
          prompt: "Red bicycle at sunrise",
        }),
      })
    );
    expect(imgDisabledRes.status).toBe(403);
    const imgDisabledJson = await imgDisabledRes.json();
    expect(imgDisabledJson.error.code).toBe("MODEL_DISABLED");

    createdUsers.add("usr_creative_disabled");
    const creativeDisabledRes = await creativePost(
      new NextRequest("http://localhost:3000/api/creative/generate", {
        method: "POST",
        headers: {
          "x-test-user-id": "usr_creative_disabled",
          "x-test-plan": "pro",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          type: "image",
          prompt: "Red bicycle at sunrise",
          options: { model: "huggingface:flux-schnell" },
        }),
      })
    );
    expect(creativeDisabledRes.status).toBe(403);
    const creativeDisabledJson = await creativeDisabledRes.json();
    expect(creativeDisabledJson.code).toBe("MODEL_DISABLED");
  });

  it("Test B/I: persists plan overrides across simulated server restart via instrumentation and enforces limits + plan normalization", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://mock-staging.supabase.co";
    process.env.SUPABASE_SECRET_KEY = "sb_secret_mock_service_key_1234567890";

    const mockDb = createInMemorySupabaseAdminMock();
    vi.mocked(createClient).mockReturnValue(mockDb.client as never);

    // Update Free/Basic plan limits and Enterprise plan limits
    const planPatchRes = await adminConfigPatch(
      new NextRequest("http://localhost:3000/api/admin/config", {
        method: "PATCH",
        headers: {
          "x-test-user-id": "usr_owner_plan",
          "x-test-role": "owner",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          action: "update_plan",
          planTier: "free",
          patch: {
            maxFileSizeMB: 3,
            maxWorkflowSteps: 2,
            supportsTeams: false,
            dailyMessageLimit: 25,
          },
        }),
      })
    );
    expect(planPatchRes.status).toBe(200);
    expect(mockDb.table.get("plan:free")?.updated_by).toBe("test@nexora.internal");

    // Simulate full process restart: clear memory cache and call Next.js instrumentation register()
    AdminConfigStore.resetForTesting();
    resetAdminConfigLoaderForTesting();
    process.env.NEXT_RUNTIME = "nodejs";

    await registerInstrumentation();

    const restoredFree = EntitlementEngine.getPlanConfig("free");
    expect(restoredFree.maxFileSizeMB).toBe(3);
    expect(restoredFree.maxWorkflowSteps).toBe(2);
    expect(restoredFree.dailyMessageLimit).toBe(25);
    expect(restoredFree.chatHistoryEnabled).toBe(true);
    expect(restoredFree.fileUploadsEnabled).toBe(true);
    expect(restoredFree.webResearchEnabled).toBe(true);

    // UniversalFileParser honors dynamic persisted plan limit (4 MB > 3 MB)
    const sizeRes = UniversalFileParser.validateFileSize(4 * 1024 * 1024, "free");
    expect(sizeRes.valid).toBe(false);

    // Plan normalization maps legacy "basic" and "starter" cleanly to "free" and rejects unknown
    expect(normalizePlanTier("basic")).toBe("free");
    expect(normalizePlanTier("STARTER")).toBe("free");
    expect(parsePlanTier("pro")).toBe("pro");
    expect(parsePlanTier("enterprise")).toBe("enterprise");
    expect(parsePlanTier("unknown_tier")).toBeNull();

    // Workflow route enforces persisted maxWorkflowSteps = 2 even if client passes x-test-plan="basic"
    const wfRes = await workflowsPost(
      new NextRequest("http://localhost:3000/api/workflows", {
        method: "POST",
        headers: {
          "x-test-user-id": "usr_basic_wf",
          "x-test-plan": "basic",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "Oversized Agent Workflow",
          steps: [
            { id: "s1", name: "S1", type: "research" },
            { id: "s2", name: "S2", type: "code" },
            { id: "s3", name: "S3", type: "summary" },
          ],
        }),
      })
    );
    expect(wfRes.status).toBe(403);
  });

  it("Test D: concurrent admin updates to different models preserve both overrides without overwriting each other", async () => {
    const [resA, resB, resPlan] = await Promise.all([
      adminConfigPatch(
        new NextRequest("http://localhost:3000/api/admin/config", {
          method: "PATCH",
          headers: {
            "x-test-user-id": "usr_owner_conc",
            "x-test-role": "owner",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            action: "update_model",
            modelId: "openai:gpt-4o-mini",
            patch: { status: "disabled" },
          }),
        })
      ),
      adminConfigPatch(
        new NextRequest("http://localhost:3000/api/admin/config", {
          method: "PATCH",
          headers: {
            "x-test-user-id": "usr_owner_conc",
            "x-test-role": "owner",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            action: "update_model",
            modelId: "anthropic:claude-3-5-sonnet",
            patch: { contextWindow: 150000 },
          }),
        })
      ),
      adminConfigPatch(
        new NextRequest("http://localhost:3000/api/admin/config", {
          method: "PATCH",
          headers: {
            "x-test-user-id": "usr_owner_conc",
            "x-test-role": "owner",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            action: "update_plan",
            planTier: "pro",
            patch: { monthlyMessageLimit: 3333 },
          }),
        })
      ),
    ]);

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    expect(resPlan.status).toBe(200);

    // Reload cleanly from local persistence file as a fresh process
    AdminConfigStore.resetForTesting();
    resetAdminConfigLoaderForTesting();
    await loadPersistedAdminConfig({ force: true });

    const persisted = JSON.parse(fs.readFileSync(tempConfigPath, "utf8"));
    expect(persisted.models["openai:gpt-4o-mini"]?.status).toBe("disabled");
    expect(persisted.models["anthropic:claude-3-5-sonnet"]?.contextWindow).toBe(150000);
    expect(persisted.plans.pro?.monthlyMessageLimit).toBe(3333);
  });

  it("Test E: non-admin and unauthenticated users cannot read or mutate /api/admin/config", async () => {
    const unauth = await adminConfigGet(
      new NextRequest("http://localhost:3000/api/admin/config", {
        headers: { "x-test-unauthorized": "true" },
      })
    );
    expect(unauth.status).toBe(401);

    const memberPatch = await adminConfigPatch(
      new NextRequest("http://localhost:3000/api/admin/config", {
        method: "PATCH",
        headers: {
          "x-test-user-id": "usr_member_99",
          "x-test-role": "member",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          action: "update_plan",
          planTier: "free",
          patch: { monthlyMessageLimit: 99999 },
        }),
      })
    );
    expect(memberPatch.status).toBe(403);
  });

  it("Test F: fails closed with 503 when Supabase credentials exist but table/DB is unavailable, never falling back to stale local JSON", async () => {
    // Seed a local file that MUST be ignored once Supabase credentials exist
    fs.mkdirSync(path.dirname(tempConfigPath), { recursive: true });
    fs.writeFileSync(
      tempConfigPath,
      JSON.stringify({
        models: {
          "gemini:gemini-1.5-flash": {
            status: "disabled",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        },
        plans: {},
      }),
      "utf8"
    );

    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://mock-staging.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_mock_service_key_1234567890";

    const mockDb = createInMemorySupabaseAdminMock();
    mockDb.setSelectError('relation "public.nexora_admin_config" does not exist');
    vi.mocked(createClient).mockReturnValue(mockDb.client as never);

    // Instrumentation startup warm-up must not crash process boot and must NOT load stale local file
    process.env.NEXT_RUNTIME = "nodejs";
    await expect(registerInstrumentation()).resolves.toBeUndefined();
    expect(AdminConfigStore.getModelOverride("gemini:gemini-1.5-flash")).toBeUndefined();

    const status = getAdminConfigStorageStatus();
    expect(status.backend).toBe("supabase");
    expect(status.durable).toBe(true);
    expect(status.ready).toBe(false);

    // Admin API & runtime APIs fail closed with 503 ADMIN_CONFIG_STORAGE_UNAVAILABLE
    const adminRes = await adminConfigGet(
      new NextRequest("http://localhost:3000/api/admin/config", {
        headers: { "x-test-user-id": "usr_owner_503", "x-test-role": "owner" },
      })
    );
    expect(adminRes.status).toBe(503);
    const adminJson = await adminRes.json();
    expect(adminJson.code).toBe("ADMIN_CONFIG_STORAGE_UNAVAILABLE");

    const modelsRes = await modelsPublicGet(
      new NextRequest("http://localhost:3000/api/models", {
        headers: { "x-test-user-id": "usr_free_503", "x-test-plan": "free" },
      })
    );
    expect(modelsRes.status).toBe(503);
    expect(AdminConfigStore.getModelOverride("gemini:gemini-1.5-flash")).toBeUndefined();
  });

  it("Test G: uses explicit local JSON fallback across restarts when Supabase credentials are absent", async () => {
    const patchRes = await adminConfigPatch(
      new NextRequest("http://localhost:3000/api/admin/config", {
        method: "PATCH",
        headers: {
          "x-test-user-id": "usr_local_owner",
          "x-test-role": "owner",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          action: "update_model",
          modelId: "gemini:gemini-1.5-pro",
          patch: { maxOutputTokens: 4096 },
        }),
      })
    );
    expect(patchRes.status).toBe(200);
    const patchJson = await patchRes.json();
    expect(patchJson.configStorage.backend).toBe("local-file");
    expect(patchJson.configStorage.durable).toBe(false);
    expect(patchJson.configStorage.warning).toContain("Supabase server credentials are not configured");

    AdminConfigStore.resetForTesting();
    resetAdminConfigLoaderForTesting();
    await loadPersistedAdminConfig({ force: true });

    const persisted = fs.readFileSync(tempConfigPath, "utf8");
    expect(persisted).toContain("gemini:gemini-1.5-pro");
    expect(persisted).toContain("4096");
  });

  it("Test J: unconfigured creative provider fails honestly with 503 NOT_CONFIGURED and refunds reserved quota", async () => {
    const { rawSecret } = ApiKeyService.createApiKey({
      name: "Unconfigured Provider Check",
      userId: "usr_creative_refund",
      scopes: ["images:generate", "music:generate", "lyrics:generate"],
    });
    createdUsers.add("usr_creative_refund");

    const beforeUsage = EntitlementEngine.getTrackedUsage("usr_creative_refund");
    expect(beforeUsage.creativeMonthly.image || 0).toBe(0);

    const res = await v1ImagesPost(
      new NextRequest("http://localhost:3000/api/v1/images/generations", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rawSecret}`,
          "x-test-user-id": "usr_creative_refund",
          "x-test-plan": "pro",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          prompt: "Mountain lake at dawn",
          provider: "huggingface",
        }),
      })
    );
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error.code).toBe("NOT_CONFIGURED");

    // Reserved quota must be refunded cleanly on provider unavailability
    const afterUsage = EntitlementEngine.getTrackedUsage("usr_creative_refund");
    expect(afterUsage.creativeMonthly.image || 0).toBe(0);
  });

  it("Test K: verifies migration SQL RLS, trigger hardening, grants, and Next.js instrumentationHook", () => {
    const migrationPath = path.join(
      process.cwd(),
      "supabase",
      "migrations",
      "20261225000001_durable_admin_config_store.sql"
    );
    const sql = fs.readFileSync(migrationPath, "utf8");

    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.nexora_admin_config");
    expect(sql).toContain("CHECK (config_type IN ('model', 'plan'))");
    expect(sql).toContain("CHECK (jsonb_typeof(config) = 'object')");
    expect(sql).toContain("config_key = btrim(config_key)");
    expect(sql).toContain("CONSTRAINT nexora_admin_config_pkey PRIMARY KEY (config_type, config_key)");
    expect(sql).toContain("ALTER TABLE public.nexora_admin_config ENABLE ROW LEVEL SECURITY");
    expect(sql).toContain("ALTER TABLE public.nexora_admin_config FORCE ROW LEVEL SECURITY");
    expect(sql).toContain("TO service_role");
    expect(sql).toContain("REVOKE ALL ON TABLE public.nexora_admin_config FROM PUBLIC, anon, authenticated");
    expect(sql).toContain("GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.nexora_admin_config TO service_role");
    expect(sql).toContain("SET search_path = ''");
    expect(sql).toContain("trg_nexora_admin_config_updated_at");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.nexora_admin_config_set_updated_at() FROM PUBLIC, anon, authenticated");

    const nextConfigPath = path.join(process.cwd(), "next.config.mjs");
    const nextConfigContent = fs.readFileSync(nextConfigPath, "utf8");
    expect(nextConfigContent).toContain("instrumentationHook: true");
  });
});
