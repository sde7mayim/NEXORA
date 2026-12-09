import { NextRequest, NextResponse } from "next/server";
import { AuditLogger } from "@/lib/audit/logger";
import { resolveServerAuth } from "@/lib/auth/server-auth";

export async function GET(req: NextRequest) {
  try {
    const auth = await resolveServerAuth(req, { requireAuth: true, requireAdmin: true });
    if (!auth.isAuthenticated || auth.errorResponse) {
      return auth.errorResponse || NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const orgId = auth.orgId;
    if (!orgId || !orgId.trim()) {
      return NextResponse.json(
        { error: "Forbidden. Verified organization membership required.", code: "ORG_REQUIRED" },
        { status: 403 }
      );
    }
    const { searchParams } = new URL(req.url);
    const action = searchParams.get("action") || undefined;
    const actorEmail = searchParams.get("actor") || undefined;
    const format = searchParams.get("format") || "json";

    if (format === "csv") {
      const csv = AuditLogger.exportCsv(orgId);
      return new NextResponse(csv, {
        headers: {
          "Content-Type": "text/csv",
          "Content-Disposition": `attachment; filename="audit_log_${orgId}.csv"`,
        },
      });
    }

    const records = AuditLogger.search({ orgId, action, actorEmail, limit: 100 });
    return NextResponse.json({ records, total: records.length });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}
