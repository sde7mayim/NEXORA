import { NextRequest, NextResponse } from "next/server";
import { ApiKeyService, ApiKeyScope, ApiKeyEnvironment } from "@/lib/developer/api-keys";
import { resolveServerAuth } from "@/lib/auth/server-auth";

export async function GET(req: NextRequest) {
  try {
    const auth = await resolveServerAuth(req, { requireAuth: true });
    if (!auth.isAuthenticated || auth.errorResponse) {
      return (
        auth.errorResponse ||
        NextResponse.json(
          { error: "Authentication required to view API keys.", code: "UNAUTHORIZED" },
          { status: 401 }
        )
      );
    }

    const userId = auth.userId;
    const orgId = auth.orgId;
    const { searchParams } = new URL(req.url);

    const keys = await ApiKeyService.getKeysAsync(userId, orgId);
    const summary = await ApiKeyService.getUsageSummaryAsync(userId);
    const persistence = await ApiKeyService.getPersistenceStatusAsync({
      forceRefresh: searchParams.get("refresh") === "true",
    });
    const rateLimiting = ApiKeyService.getRateLimitingStatus();

    return NextResponse.json({
      keys,
      summary,
      persistence,
      rateLimiting,
      authenticated: auth.isAuthenticated,
      userId,
    });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const auth = await resolveServerAuth(req, { requireAuth: true });
    if (!auth.isAuthenticated || auth.errorResponse) {
      return (
        auth.errorResponse ||
        NextResponse.json(
          { error: "Authentication required to create API keys.", code: "UNAUTHORIZED" },
          { status: 401 }
        )
      );
    }

    let body: any;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON request body." }, { status: 400 });
    }

    const {
      name,
      environment = "live",
      scopes,
      rateLimit,
      expiresInDays,
    } = body;

    if (!name || typeof name !== "string" || !name.trim()) {
      return NextResponse.json({ error: "Key name is required." }, { status: 400 });
    }

    const userId = auth.userId;
    const orgId = auth.orgId;

    const persistence = ApiKeyService.getPersistenceStatus();
    const isProduction = process.env.NODE_ENV === "production";

    if (isProduction && !persistence.isConfigured) {
      return NextResponse.json(
        {
          error:
            "API key creation rejected: Persistent database storage is required in production environment. Supabase credentials are missing or unreachable.",
          code: "PERSISTENCE_REQUIRED",
        },
        { status: 503 }
      );
    }

    // Always use the resolved canonical userId (prevents user impersonation)
    const result = await ApiKeyService.createApiKeyAsync({
      name: name.trim(),
      environment: (environment === "test" ? "test" : "live") as ApiKeyEnvironment,
      scopes: scopes as ApiKeyScope[],
      rateLimit: rateLimit ? Number(rateLimit) : undefined,
      expiresInDays: expiresInDays ? Number(expiresInDays) : undefined,
      userId,
      orgId,
    });

    // Sanitized record: Never expose keyHash in API response
    const sanitizedRecord = ApiKeyService.sanitizeRecord(result.record);

    return NextResponse.json(
      {
        record: sanitizedRecord,
        rawSecret: result.rawSecret,
        warning: result.warning,
        persistence: ApiKeyService.getPersistenceStatus(),
        authenticated: auth.isAuthenticated,
      },
      { status: 201 }
    );
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const auth = await resolveServerAuth(req, { requireAuth: true });
    if (!auth.isAuthenticated || auth.errorResponse) {
      return (
        auth.errorResponse ||
        NextResponse.json(
          { error: "Authentication required to revoke API keys.", code: "UNAUTHORIZED" },
          { status: 401 }
        )
      );
    }

    const { searchParams } = new URL(req.url);
    const keyId = searchParams.get("id");

    if (!keyId) {
      return NextResponse.json({ error: "keyId is required." }, { status: 400 });
    }

    const userId = auth.userId;

    // Strictly enforce ownership check: only the owner can revoke their key
    const revoked = await ApiKeyService.revokeKeyAsync(keyId, userId);
    if (!revoked) {
      return NextResponse.json(
        { error: "Key not found or not authorized to revoke." },
        { status: 404 }
      );
    }

    return NextResponse.json({ success: true, revoked });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
