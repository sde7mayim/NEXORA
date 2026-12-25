import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { WebResearchService } from "@/lib/research/search-adapter";
import { EntitlementEngine } from "@/lib/entitlements/engine";
import { PlanTier } from "@/lib/entitlements/types";
import { resolveServerAuth } from "@/lib/auth/server-auth";
import { ensureFreshAdminConfig, isAdminConfigStorageError } from "@/lib/admin/model-admin";

const ResearchSchema = z.object({
  query: z.string().min(2).max(500),
  page: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(30).default(10),
  sortBy: z.enum(["relevance", "date"]).default("relevance"),
  maxResults: z.number().min(1).max(50).optional(),
});

export async function POST(req: NextRequest) {
  try {
    // 0. Enforce server-side authentication
    const auth = await resolveServerAuth(req, { requireAuth: true });
    if (!auth.isAuthenticated || auth.errorResponse) {
      return auth.errorResponse || NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await ensureFreshAdminConfig();

    const json = await req.json();
    const parsed = ResearchSchema.safeParse(json);

    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid research query parameters", details: parsed.error.format() },
        { status: 400 }
      );
    }

    const { query, page, pageSize, sortBy, maxResults } = parsed.data;

    // Check plan research quota using server-resolved plan entitlement and atomic tracking
    const trackedUsage = EntitlementEngine.getTrackedUsage(auth.userId);
    const quota = EntitlementEngine.checkResearchQuota(
      auth.planTier as PlanTier,
      trackedUsage.monthlyResearch
    );
    if (!quota.allowed) {
      return NextResponse.json({ error: quota.reason }, { status: 429 });
    }

    let reservationId: string;
    try {
      reservationId = await EntitlementEngine.reserveQuota(auth.userId, "research", {
        planTier: auth.planTier as PlanTier,
      });
    } catch (quotaErr) {
      return NextResponse.json(
        { error: (quotaErr as Error).message || "Research quota exceeded" },
        { status: 429 }
      );
    }

    const effectivePageSize = maxResults || pageSize;

    let research;
    try {
      research = await WebResearchService.executeBroadResearch({
        query,
        page,
        pageSize: effectivePageSize,
        sortBy,
        maxCandidates: 45,
      });
      await EntitlementEngine.reconcileReservation(reservationId);
    } catch (researchErr) {
      await EntitlementEngine.releaseReservation(reservationId);
      throw researchErr;
    }

    return NextResponse.json({
      query: research.query,
      queryType: research.queryType,
      subqueries: research.subqueries,
      totalResults: research.totalResults,
      sourcesCount: research.sources.length,
      page: research.page,
      pageSize: research.pageSize,
      hasMore: research.hasMore,
      sources: research.sources,
      citations: research.citations,
      provider: research.provider,
    });
  } catch (err) {
    if (isAdminConfigStorageError(err)) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: 503 });
    }
    return NextResponse.json(
      { error: (err as Error).message || "Web research failed" },
      { status: 500 }
    );
  }
}
